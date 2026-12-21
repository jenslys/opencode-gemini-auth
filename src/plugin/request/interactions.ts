import { randomUUID } from "node:crypto";
import { isRecord } from "./shared";

export interface InteractionsUsage {
  total_input_tokens?: number;
  total_output_tokens?: number;
  total_tokens?: number;
  total_cached_tokens?: number;
  total_thought_tokens?: number;
  raw_prompt_token?: number;
}

export function isInteractionsPayload(body: Record<string, unknown>): boolean {
  return Array.isArray(body.input) && !Array.isArray(body.contents);
}

/**
 * Converts an OpenCode Interactions API request body into the classic
 * Gemini streamGenerateContent request body accepted by Cloud Code Assist.
 */
export function convertInteractionsBodyToGenerateContentBody(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const input = Array.isArray(body.input) ? body.input : [];
  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];

  for (const rawStep of input) {
    if (!isRecord(rawStep)) continue;

    const stepType = typeof rawStep.type === "string" ? rawStep.type : "";

    if (stepType === "user_input" || stepType === "model_output") {
      const role = stepType === "user_input" ? "user" : "model";
      const parts: Array<Record<string, unknown>> = [];
      const contentList = Array.isArray(rawStep.content) ? rawStep.content : [];

      for (const item of contentList) {
        if (!isRecord(item)) continue;
        const itemType = item.type;
        if (itemType === "text" && typeof item.text === "string") {
          parts.push({ text: item.text });
        } else if (
          (itemType === "image" || itemType === "audio" || itemType === "video" || itemType === "document") &&
          typeof item.mime_type === "string"
        ) {
          if (typeof item.data === "string") {
            parts.push({
              inlineData: {
                mimeType: item.mime_type,
                data: item.data,
              },
            });
          } else if (typeof item.uri === "string") {
            parts.push({
              fileData: {
                mimeType: item.mime_type,
                fileUri: item.uri,
              },
            });
          }
        }
      }

      if (parts.length > 0) {
        appendTurn(contents, role, parts);
      }
    } else if (stepType === "thought") {
      const parts: Array<Record<string, unknown>> = [];
      const summaries = Array.isArray(rawStep.summary) ? rawStep.summary : [];
      for (const summary of summaries) {
        if (isRecord(summary) && typeof summary.text === "string") {
          parts.push({ text: summary.text, thought: true });
        }
      }
      if (parts.length > 0) {
        appendTurn(contents, "model", parts);
      }
    } else if (stepType === "function_call") {
      const name = typeof rawStep.name === "string" ? rawStep.name : "";
      const args = isRecord(rawStep.arguments) ? rawStep.arguments : {};
      appendTurn(contents, "model", [{ functionCall: { name, args } }]);
    } else if (stepType === "function_result") {
      const name = typeof rawStep.name === "string" ? rawStep.name : "";
      const resultVal = rawStep.result;
      const response = isRecord(resultVal) ? resultVal : { output: resultVal ?? null };
      appendTurn(contents, "user", [{ functionResponse: { name, response } }]);
    } else if (stepType === "system_input") {
      const parts: Array<Record<string, unknown>> = [];
      const contentList = Array.isArray(rawStep.content) ? rawStep.content : [];
      for (const item of contentList) {
        if (isRecord(item) && typeof item.text === "string") {
          parts.push({ text: item.text });
        }
      }
      if (parts.length > 0) {
        appendTurn(contents, "user", parts);
      }
    }
  }

  // System instruction
  let systemInstruction: Record<string, unknown> | undefined;
  if (typeof body.system_instruction === "string" && body.system_instruction.trim()) {
    systemInstruction = {
      parts: [{ text: body.system_instruction }],
    };
  } else if (Array.isArray(body.system_instruction)) {
    const parts = body.system_instruction
      .map((item) => (typeof item === "string" ? { text: item } : isRecord(item) ? item : null))
      .filter((p): p is Record<string, unknown> => p !== null);
    if (parts.length > 0) {
      systemInstruction = { parts };
    }
  }

  // Tools
  let tools: Array<Record<string, unknown>> | undefined;
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const functionDeclarations: Array<Record<string, unknown>> = [];
    for (const tool of body.tools) {
      if (!isRecord(tool)) continue;
      if (tool.type === "function" || typeof tool.name === "string") {
        functionDeclarations.push({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        });
      } else if (Array.isArray(tool.functionDeclarations)) {
        functionDeclarations.push(...(tool.functionDeclarations as Array<Record<string, unknown>>));
      }
    }
    if (functionDeclarations.length > 0) {
      tools = [{ functionDeclarations }];
    }
  }

  // Generation config & Tool choice
  const rawGenConfig = isRecord(body.generation_config)
    ? body.generation_config
    : isRecord(body.generationConfig)
    ? body.generationConfig
    : {};
  const genConfig = rawGenConfig as Record<string, unknown>;
  const generationConfig: Record<string, unknown> = {};

  if (genConfig.max_output_tokens !== undefined || genConfig.maxOutputTokens !== undefined) {
    generationConfig.maxOutputTokens = genConfig.max_output_tokens ?? genConfig.maxOutputTokens;
  }
  if (genConfig.temperature !== undefined) {
    generationConfig.temperature = genConfig.temperature;
  }
  if (genConfig.top_p !== undefined || genConfig.topP !== undefined) {
    generationConfig.topP = genConfig.top_p ?? genConfig.topP;
  }
  if (genConfig.top_k !== undefined || genConfig.topK !== undefined) {
    generationConfig.topK = genConfig.top_k ?? genConfig.topK;
  }
  if (genConfig.presence_penalty !== undefined || genConfig.presencePenalty !== undefined) {
    generationConfig.presencePenalty = genConfig.presence_penalty ?? genConfig.presencePenalty;
  }
  if (genConfig.frequency_penalty !== undefined || genConfig.frequencyPenalty !== undefined) {
    generationConfig.frequencyPenalty = genConfig.frequency_penalty ?? genConfig.frequencyPenalty;
  }
  if (genConfig.response_mime_type !== undefined || genConfig.responseMimeType !== undefined) {
    generationConfig.responseMimeType = genConfig.response_mime_type ?? genConfig.responseMimeType;
  }
  if (genConfig.response_schema !== undefined || genConfig.responseSchema !== undefined) {
    generationConfig.responseSchema = genConfig.response_schema ?? genConfig.responseSchema;
  }
  if (genConfig.seed !== undefined) {
    generationConfig.seed = genConfig.seed;
  }
  if (genConfig.stop_sequences !== undefined || genConfig.stopSequences !== undefined) {
    generationConfig.stopSequences = genConfig.stop_sequences ?? genConfig.stopSequences;
  }
  const rawThinkingLevel = genConfig.thinking_level ?? genConfig.thinkingLevel;
  if (typeof rawThinkingLevel === "string" && rawThinkingLevel.trim()) {
    generationConfig.thinkingConfig = {
      thinkingLevel: rawThinkingLevel.trim().toLowerCase(),
      includeThoughts: true,
    };
  }
  const rawThinkingBudget = genConfig.thinking_budget ?? genConfig.thinkingBudget;
  if (typeof rawThinkingBudget === "number" && Number.isFinite(rawThinkingBudget)) {
    generationConfig.thinkingConfig = {
      ...(isRecord(generationConfig.thinkingConfig) ? (generationConfig.thinkingConfig as Record<string, unknown>) : {}),
      thinkingBudget: rawThinkingBudget,
      includeThoughts: true,
    };
  }

  let toolConfig: Record<string, unknown> | undefined;
  if (genConfig.tool_choice) {
    const choice = genConfig.tool_choice;
    if (choice === "auto") {
      toolConfig = { functionCallingConfig: { mode: "AUTO" } };
    } else if (choice === "none") {
      toolConfig = { functionCallingConfig: { mode: "NONE" } };
    } else if (choice === "any") {
      toolConfig = { functionCallingConfig: { mode: "ANY" } };
    } else if (isRecord(choice) && isRecord(choice.allowed_tools)) {
      const allowed = choice.allowed_tools;
      toolConfig = {
        functionCallingConfig: {
          mode: typeof allowed.mode === "string" ? allowed.mode.toUpperCase() : "ANY",
          allowedFunctionNames: allowed.tools,
        },
      };
    }
  }

  // Safety settings
  let safetySettings: Array<Record<string, unknown>> | undefined;
  if (Array.isArray(body.safety_settings) && body.safety_settings.length > 0) {
    safetySettings = body.safety_settings.map((s) => {
      if (!isRecord(s)) return s;
      const typeStr = typeof s.type === "string" ? s.type : "";
      const threshStr = typeof s.threshold === "string" ? s.threshold : "";
      return {
        category: typeStr.startsWith("HARM_CATEGORY_") ? typeStr : `HARM_CATEGORY_${typeStr.toUpperCase()}`,
        threshold: threshStr.toUpperCase(),
      };
    });
  }

  return {
    contents,
    ...(systemInstruction ? { systemInstruction } : {}),
    ...(tools ? { tools } : {}),
    ...(toolConfig ? { toolConfig } : {}),
    ...(safetySettings ? { safetySettings } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  };
}

function appendTurn(
  contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>,
  role: string,
  parts: Array<Record<string, unknown>>,
): void {
  const lastTurn = contents[contents.length - 1];
  if (lastTurn && lastTurn.role === role) {
    lastTurn.parts.push(...parts);
  } else {
    contents.push({ role, parts });
  }
}

export interface InteractionsStreamState {
  hasSentCreated: boolean;
  currentStepIndex: number;
  currentStepType: "thought" | "model_output" | null;
  currentStepOpen: boolean;
  interactionId: string;
  totalUsage?: InteractionsUsage;
  finishReason?: string;
  toolCallsMade: boolean;
}

export function createInteractionsStreamState(): InteractionsStreamState {
  return {
    hasSentCreated: false,
    currentStepIndex: 0,
    currentStepType: null,
    currentStepOpen: false,
    interactionId: `v1_${randomUUID().replace(/-/g, "")}`,
    toolCallsMade: false,
  };
}

function formatSseEvent(eventType: string, data: Record<string, unknown>): string {
  return `event: ${eventType}\ndata: ${JSON.stringify({ ...data, event_type: eventType })}\n\n`;
}

/**
 * Transforms a single classic Gemini GenerateContent chunk into one or more
 * Interactions SSE events.
 */
export function convertChunkToInteractionEvents(
  chunkJson: Record<string, unknown>,
  state: InteractionsStreamState,
  requestedModel?: string,
): string {
  let output = "";

  if (!state.hasSentCreated) {
    state.hasSentCreated = true;
    output += formatSseEvent("interaction.created", {
      interaction: {
        id: state.interactionId,
        object: "interaction",
        model: requestedModel ?? "gemini-3.8-flash",
      },
    });
    output += formatSseEvent("interaction.status_update", {
      status: "in_progress",
      interaction_id: state.interactionId,
    });
  }

  // Handle usage metadata
  const usageMetadata = isRecord(chunkJson.usageMetadata) ? chunkJson.usageMetadata : undefined;
  if (usageMetadata) {
    state.totalUsage = {
      total_input_tokens: typeof usageMetadata.promptTokenCount === "number" ? usageMetadata.promptTokenCount : 0,
      total_output_tokens:
        typeof usageMetadata.candidatesTokenCount === "number" ? usageMetadata.candidatesTokenCount : 0,
      total_tokens: typeof usageMetadata.totalTokenCount === "number" ? usageMetadata.totalTokenCount : 0,
      total_cached_tokens:
        typeof usageMetadata.cachedContentTokenCount === "number" ? usageMetadata.cachedContentTokenCount : 0,
    };
    output += formatSseEvent("interaction.status_update", {
      status: "in_progress",
      interaction_id: state.interactionId,
      usage: state.totalUsage,
    });
  }

  const candidates = Array.isArray(chunkJson.candidates) ? chunkJson.candidates : [];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;

    if (typeof candidate.finishReason === "string") {
      state.finishReason = candidate.finishReason;
    }

    const content = isRecord(candidate.content) ? candidate.content : undefined;
    const parts = content && Array.isArray(content.parts) ? content.parts : [];

    for (const part of parts) {
      if (!isRecord(part)) continue;

      const isThought = part.thought === true;
      const text = typeof part.text === "string" ? part.text : undefined;
      const functionCall = isRecord(part.functionCall) ? part.functionCall : undefined;

      if (isThought && text !== undefined) {
        if (state.currentStepType !== "thought" || !state.currentStepOpen) {
          if (state.currentStepOpen) {
            output += formatSseEvent("step.stop", { index: state.currentStepIndex });
            state.currentStepIndex++;
          }
          state.currentStepType = "thought";
          state.currentStepOpen = true;
          output += formatSseEvent("step.start", {
            index: state.currentStepIndex,
            step: { type: "thought" },
          });
        }
        output += formatSseEvent("step.delta", {
          index: state.currentStepIndex,
          delta: {
            type: "thought_summary",
            content: { type: "text", text },
          },
        });
      } else if (text !== undefined) {
        if (state.currentStepType !== "model_output" || !state.currentStepOpen) {
          if (state.currentStepOpen) {
            output += formatSseEvent("step.stop", { index: state.currentStepIndex });
            state.currentStepIndex++;
          }
          state.currentStepType = "model_output";
          state.currentStepOpen = true;
          output += formatSseEvent("step.start", {
            index: state.currentStepIndex,
            step: { type: "model_output" },
          });
        }
        output += formatSseEvent("step.delta", {
          index: state.currentStepIndex,
          delta: { type: "text", text },
        });
      } else if (functionCall) {
        state.toolCallsMade = true;
        if (state.currentStepOpen) {
          output += formatSseEvent("step.stop", { index: state.currentStepIndex });
          state.currentStepIndex++;
        }
        const callIndex = state.currentStepIndex;
        const callId =
          typeof functionCall.id === "string" && functionCall.id
            ? functionCall.id
            : `call_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
        const name = typeof functionCall.name === "string" ? functionCall.name : "unnamed_tool";
        const argsObj = isRecord(functionCall.args) ? functionCall.args : {};
        const argsStr = JSON.stringify(argsObj);

        output += formatSseEvent("step.start", {
          index: callIndex,
          step: {
            type: "function_call",
            id: callId,
            name,
            arguments: argsObj,
          },
        });
        output += formatSseEvent("step.delta", {
          index: callIndex,
          delta: {
            type: "arguments_delta",
            arguments: argsStr,
          },
        });
        output += formatSseEvent("step.stop", { index: callIndex });
        state.currentStepIndex = callIndex + 1;
        state.currentStepType = null;
        state.currentStepOpen = false;
      }
    }
  }

  return output;
}

/**
 * Emits the terminal events to close the Interactions stream.
 */
export function finishInteractionStream(
  state: InteractionsStreamState,
): string {
  let output = "";

  if (state.currentStepOpen) {
    output += formatSseEvent("step.stop", { index: state.currentStepIndex });
    state.currentStepOpen = false;
  }

  let status = "completed";
  if (state.finishReason === "MAX_TOKENS") {
    status = "incomplete";
  } else if (state.toolCallsMade) {
    status = "completed";
  }

  output += formatSseEvent("interaction.completed", {
    interaction: {
      id: state.interactionId,
      status,
      ...(state.totalUsage ? { usage: state.totalUsage } : {}),
    },
  });
  output += "event: done\ndata: [DONE]\n\n";

  return output;
}

/**
 * Converts a non-streaming classic Gemini response into an Interactions response JSON.
 */
export function convertGenerateContentResponseToInteraction(
  responseBody: Record<string, unknown>,
  requestedModel?: string,
): Record<string, unknown> {
  const interactionId = `v1_${randomUUID().replace(/-/g, "")}`;
  const steps: Array<Record<string, unknown>> = [];

  const candidates = Array.isArray(responseBody.candidates) ? responseBody.candidates : [];
  let finishReason: string | undefined;

  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    if (typeof candidate.finishReason === "string") {
      finishReason = candidate.finishReason;
    }
    const content = isRecord(candidate.content) ? candidate.content : undefined;
    const parts = content && Array.isArray(content.parts) ? content.parts : [];

    for (const part of parts) {
      if (!isRecord(part)) continue;
      if (part.thought === true && typeof part.text === "string") {
        steps.push({
          type: "thought",
          summary: [{ type: "text", text: part.text }],
        });
      } else if (typeof part.text === "string") {
        steps.push({
          type: "model_output",
          content: [{ type: "text", text: part.text }],
        });
      } else if (isRecord(part.functionCall)) {
        const callId =
          typeof part.functionCall.id === "string" && part.functionCall.id
            ? part.functionCall.id
            : `call_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
        steps.push({
          type: "function_call",
          id: callId,
          name: part.functionCall.name,
          arguments: isRecord(part.functionCall.args) ? part.functionCall.args : {},
        });
      }
    }
  }

  const usageMetadata = isRecord(responseBody.usageMetadata) ? responseBody.usageMetadata : undefined;
  const usage: InteractionsUsage | undefined = usageMetadata
    ? {
        total_input_tokens: typeof usageMetadata.promptTokenCount === "number" ? usageMetadata.promptTokenCount : 0,
        total_output_tokens:
          typeof usageMetadata.candidatesTokenCount === "number" ? usageMetadata.candidatesTokenCount : 0,
        total_tokens: typeof usageMetadata.totalTokenCount === "number" ? usageMetadata.totalTokenCount : 0,
        total_cached_tokens:
          typeof usageMetadata.cachedContentTokenCount === "number" ? usageMetadata.cachedContentTokenCount : 0,
      }
    : undefined;

  let status = "completed";
  if (finishReason === "MAX_TOKENS") {
    status = "incomplete";
  }

  return {
    id: interactionId,
    object: "interaction",
    model: requestedModel ?? "gemini-3.8-flash",
    status,
    steps,
    ...(usage ? { usage } : {}),
  };
}
