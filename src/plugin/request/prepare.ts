import { randomUUID } from "node:crypto";

import { GEMINI_CODE_ASSIST_ENDPOINT } from "../../constants";
import { createGeminiActivityRequestId } from "../activity-request-id";
import { normalizeThinkingConfig } from "../request-helpers";
import { buildGeminiCliUserAgent } from "../user-agent";
import { normalizeRequestPayloadIdentifiers, normalizeWrappedIdentifiers } from "./identifiers";
import { convertInteractionsBodyToGenerateContentBody, isInteractionsPayload } from "./interactions";
import { addThoughtSignaturesToFunctionCalls, transformOpenAIToolCalls } from "./openai";
import { isGenerativeLanguageRequest, parseGenerativeLanguageRequest, toRequestUrlString } from "./shared";

const STREAM_ACTION = "streamGenerateContent";

export interface ThinkingConfigDefaults {
  provider?: unknown;
  models?: Record<string, unknown>;
}

/**
 * Rewrites OpenAI-style requests into Gemini Code Assist request shape.
 */
export function prepareGeminiRequest(
  input: RequestInfo,
  init: RequestInit | undefined,
  accessToken: string,
  projectId: string,
  thinkingConfigDefaults?: ThinkingConfigDefaults,
  fallbackModel?: string,
): {
  request: RequestInfo;
  init: RequestInit;
  streaming: boolean;
  requestedModel?: string;
  isInteractions?: boolean;
} {
  const baseInit: RequestInit = { ...init };
  const headers = new Headers(init?.headers ?? {});

  if (!isGenerativeLanguageRequest(input)) {
    return {
      request: input,
      init: { ...baseInit, headers },
      streaming: false,
    };
  }

  headers.set("Authorization", `Bearer ${accessToken}`);
  headers.delete("x-api-key");
  headers.delete("x-goog-api-key");

  const requestTarget = parseGenerativeLanguageRequest(input, baseInit.body, fallbackModel);
  if (!requestTarget) {
    return {
      request: input,
      init: { ...baseInit, headers },
      streaming: false,
    };
  }

  const { requestedModel: rawModel, effectiveModel, action: rawAction, isInteractions } = requestTarget;
  const streaming = rawAction === STREAM_ACTION;
  const transformedUrl = `${GEMINI_CODE_ASSIST_ENDPOINT}/v1internal:${rawAction}${
    streaming ? "?alt=sse" : ""
  }`;

  let body = baseInit.body;
  let activityRequestId = createGeminiActivityRequestId();

  if (typeof baseInit.body === "string" && baseInit.body) {
    const transformed = transformRequestBody(
      baseInit.body,
      projectId,
      effectiveModel,
      rawModel,
      thinkingConfigDefaults,
    );
    if (transformed.body) {
      body = transformed.body;
    }
  }

  if (streaming) {
    headers.set("Accept", "text/event-stream");
  }

  headers.set("User-Agent", buildGeminiCliUserAgent(effectiveModel));
  /**
   * Gemini CLI injects a short request-scoped id through its activity logger.
   * We set the same wire-visible header directly so backend/debug traces match.
   */
  headers.set("x-activity-request-id", activityRequestId);

  return {
    request: transformedUrl,
    init: {
      ...baseInit,
      headers,
      body,
    },
    streaming,
    requestedModel: rawModel,
    isInteractions,
  };
}

function transformRequestBody(
  body: string,
  projectId: string,
  effectiveModel: string,
  requestedModel: string,
  thinkingConfigDefaults?: ThinkingConfigDefaults,
): { body?: string; userPromptId: string } {
  const fallbackId = randomUUID();
  try {
    const parsedBody = JSON.parse(body) as Record<string, unknown>;
    const isWrapped = typeof parsedBody.project === "string" && "request" in parsedBody;

    if (isWrapped) {
      const wrappedBody = {
        ...parsedBody,
        model: effectiveModel,
      } as Record<string, unknown>;
      const { userPromptId } = normalizeWrappedIdentifiers(wrappedBody);
      return { body: JSON.stringify(wrappedBody), userPromptId };
    }

    const requestPayload = isInteractionsPayload(parsedBody)
      ? convertInteractionsBodyToGenerateContentBody(parsedBody)
      : { ...parsedBody };

    transformOpenAIToolCalls(requestPayload);
    addThoughtSignaturesToFunctionCalls(requestPayload);
    normalizeGenerationConfigAndThinking(
      requestPayload,
      resolveDefaultThinkingConfig(thinkingConfigDefaults, requestedModel, effectiveModel),
      thinkingConfigDefaults?.provider,
    );
    normalizeSystemInstruction(requestPayload);
    normalizeCachedContent(requestPayload);
    stripThoughtPartsFromHistory(requestPayload);

    if ("model" in requestPayload) {
      delete requestPayload.model;
    }

    const { userPromptId } = normalizeRequestPayloadIdentifiers(requestPayload);
    const wrappedBody = {
      project: projectId,
      model: effectiveModel,
      user_prompt_id: userPromptId,
      request: requestPayload,
    };

    return { body: JSON.stringify(wrappedBody), userPromptId };
  } catch (error) {
    console.error("Failed to transform Gemini request body:", error);
    return { userPromptId: fallbackId };
  }
}

function resolveDefaultThinkingConfig(
  thinkingConfigDefaults: ThinkingConfigDefaults | undefined,
  requestedModel: string,
  effectiveModel: string,
): unknown {
  if (!thinkingConfigDefaults?.models) {
    return undefined;
  }

  return thinkingConfigDefaults.models[requestedModel] ?? thinkingConfigDefaults.models[effectiveModel];
}

function normalizeGenerationConfigAndThinking(
  requestPayload: Record<string, unknown>,
  modelThinkingConfig: unknown,
  providerThinkingConfig: unknown,
): void {
  // 1. Merge generation_config (snake_case) into generationConfig if present
  let genConfig: Record<string, unknown> | undefined;
  if (requestPayload.generationConfig && typeof requestPayload.generationConfig === "object") {
    genConfig = { ...(requestPayload.generationConfig as Record<string, unknown>) };
  }
  if (requestPayload.generation_config && typeof requestPayload.generation_config === "object") {
    genConfig = {
      ...(genConfig ?? {}),
      ...(requestPayload.generation_config as Record<string, unknown>),
    };
    delete requestPayload.generation_config;
  }

  // 2. Map snake_case fields inside genConfig to camelCase
  if (genConfig) {
    const fieldMapping: Record<string, string> = {
      max_output_tokens: "maxOutputTokens",
      top_p: "topP",
      top_k: "topK",
      candidate_count: "candidateCount",
      stop_sequences: "stopSequences",
      presence_penalty: "presencePenalty",
      frequency_penalty: "frequencyPenalty",
      response_mime_type: "responseMimeType",
      response_schema: "responseSchema",
      thinking_config: "thinkingConfig",
    };

    for (const [snakeKey, camelKey] of Object.entries(fieldMapping)) {
      if (genConfig[snakeKey] !== undefined) {
        if (genConfig[camelKey] === undefined) {
          genConfig[camelKey] = genConfig[snakeKey];
        }
        delete genConfig[snakeKey];
      }
    }

    delete genConfig.projectId;
    delete genConfig.project_id;
    delete genConfig.project;
  }

  // 3. Extract thinking configuration
  const inferredIncludeThoughts =
    (requestPayload.thinkingSummaries ??
      requestPayload.thinking_summaries ??
      genConfig?.thinkingSummaries ??
      genConfig?.thinking_summaries) === "auto"
      ? true
      : (requestPayload.thinkingSummaries ??
          requestPayload.thinking_summaries ??
          genConfig?.thinkingSummaries ??
          genConfig?.thinking_summaries) === "none"
      ? false
      : undefined;

  const rootThinking =
    requestPayload.thinkingConfig ??
    requestPayload.thinking_config ??
    (requestPayload.thinkingLevel !== undefined ||
    requestPayload.thinking_level !== undefined ||
    requestPayload.thinkingBudget !== undefined ||
    requestPayload.thinking_budget !== undefined ||
    requestPayload.includeThoughts !== undefined ||
    requestPayload.include_thoughts !== undefined
      ? {
          thinkingLevel: requestPayload.thinkingLevel ?? requestPayload.thinking_level,
          thinkingBudget: requestPayload.thinkingBudget ?? requestPayload.thinking_budget,
          includeThoughts:
            requestPayload.includeThoughts ?? requestPayload.include_thoughts ?? inferredIncludeThoughts,
        }
      : undefined);

  const genConfigThinking = genConfig
    ? genConfig.thinkingConfig ??
      (genConfig.thinkingLevel !== undefined ||
      genConfig.thinking_level !== undefined ||
      genConfig.thinkingBudget !== undefined ||
      genConfig.thinking_budget !== undefined ||
      genConfig.includeThoughts !== undefined ||
      genConfig.include_thoughts !== undefined
        ? {
            thinkingLevel: genConfig.thinkingLevel ?? genConfig.thinking_level,
            thinkingBudget: genConfig.thinkingBudget ?? genConfig.thinking_budget,
            includeThoughts:
              genConfig.includeThoughts ?? genConfig.include_thoughts ?? inferredIncludeThoughts,
          }
        : undefined)
    : undefined;

  const sourceThinking = rootThinking ?? genConfigThinking ?? modelThinkingConfig ?? providerThinkingConfig;
  const normalizedThinking = normalizeThinkingConfig(sourceThinking);

  // Clean up all thinking-related and invalid fields from genConfig
  if (genConfig) {
    delete genConfig.thinkingLevel;
    delete genConfig.thinking_level;
    delete genConfig.thinkingBudget;
    delete genConfig.thinking_budget;
    delete genConfig.includeThoughts;
    delete genConfig.include_thoughts;
    delete genConfig.thinkingSummaries;
    delete genConfig.thinking_summaries;
  }

  // Clean up all thinking-related fields from requestPayload root
  delete requestPayload.thinkingConfig;
  delete requestPayload.thinking_config;
  delete requestPayload.thinkingLevel;
  delete requestPayload.thinking_level;
  delete requestPayload.thinkingBudget;
  delete requestPayload.thinking_budget;
  delete requestPayload.includeThoughts;
  delete requestPayload.include_thoughts;
  delete requestPayload.thinkingSummaries;
  delete requestPayload.thinking_summaries;

  if (normalizedThinking) {
    genConfig = genConfig ?? {};
    genConfig.thinkingConfig = normalizedThinking;
  } else if (genConfig) {
    delete genConfig.thinkingConfig;
  }

  if (genConfig && Object.keys(genConfig).length > 0) {
    requestPayload.generationConfig = genConfig;
  } else {
    delete requestPayload.generationConfig;
  }
}

function normalizeSystemInstruction(requestPayload: Record<string, unknown>): void {
  if ("system_instruction" in requestPayload) {
    requestPayload.systemInstruction = requestPayload.system_instruction;
    delete requestPayload.system_instruction;
  }
}

function normalizeCachedContent(requestPayload: Record<string, unknown>): void {
  const extraBody =
    requestPayload.extra_body && typeof requestPayload.extra_body === "object"
      ? (requestPayload.extra_body as Record<string, unknown>)
      : undefined;
  const cachedContentFromExtra = extraBody?.cached_content ?? extraBody?.cachedContent;
  const cachedContent =
    (requestPayload.cached_content as string | undefined) ??
    (requestPayload.cachedContent as string | undefined) ??
    (cachedContentFromExtra as string | undefined);

  if (cachedContent) {
    requestPayload.cachedContent = cachedContent;
  }

  delete requestPayload.cached_content;
  if (!extraBody) {
    return;
  }

  delete extraBody.cached_content;
  delete extraBody.cachedContent;
  if (Object.keys(extraBody).length === 0) {
    delete requestPayload.extra_body;
  }
}

function stripThoughtPartsFromHistory(requestPayload: Record<string, unknown>): void {
  const contents = requestPayload.contents;
  if (!Array.isArray(contents)) {
    return;
  }

  const sanitizedContents: unknown[] = [];
  for (const content of contents) {
    if (!content || typeof content !== "object") {
      sanitizedContents.push(content);
      continue;
    }

    const record = content as Record<string, unknown>;
    const parts = Array.isArray(record.parts) ? record.parts : undefined;
    if (!parts) {
      sanitizedContents.push(content);
      continue;
    }

    const filteredParts = parts.filter((part) => {
      if (!part || typeof part !== "object") {
        return true;
      }
      return (part as Record<string, unknown>).thought !== true;
    });

    // Drop empty model turns produced by interrupted thought streaming.
    if (filteredParts.length === 0 && record.role === "model") {
      continue;
    }

    sanitizedContents.push({
      ...record,
      parts: filteredParts,
    });
  }

  requestPayload.contents = sanitizedContents;
}
