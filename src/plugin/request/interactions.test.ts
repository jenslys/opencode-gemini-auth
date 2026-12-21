import { describe, expect, it } from "bun:test";

import { GEMINI_CODE_ASSIST_ENDPOINT } from "../../constants";
import {
  convertChunkToInteractionEvents,
  convertGenerateContentResponseToInteraction,
  convertInteractionsBodyToGenerateContentBody,
  createInteractionsStreamState,
  finishInteractionStream,
  isInteractionsPayload,
  prepareGeminiRequest,
  transformGeminiResponse,
} from "./index";

describe("interactions protocol adapter", () => {
  describe("isInteractionsPayload", () => {
    it("identifies interaction payloads by input array without contents", () => {
      expect(
        isInteractionsPayload({
          model: "gemini-3.8-flash",
          input: [{ type: "user_input", content: [{ type: "text", text: "hello" }] }],
        }),
      ).toBe(true);

      expect(
        isInteractionsPayload({
          contents: [{ role: "user", parts: [{ text: "hello" }] }],
        }),
      ).toBe(false);
    });
  });

  describe("convertInteractionsBodyToGenerateContentBody", () => {
    it("converts user_input, model_output, and system_instruction", () => {
      const interactionBody = {
        model: "gemini-3.8-flash",
        system_instruction: "You are a helpful assistant.",
        input: [
          {
            type: "user_input",
            content: [{ type: "text", text: "Hello!" }],
          },
          {
            type: "model_output",
            content: [{ type: "text", text: "Hi there!" }],
          },
          {
            type: "user_input",
            content: [{ type: "text", text: "What is 2+2?" }],
          },
        ],
        generation_config: {
          max_output_tokens: 1024,
          temperature: 0.5,
          thinking_level: "low",
        },
      };

      const converted = convertInteractionsBodyToGenerateContentBody(interactionBody);

      expect(converted.systemInstruction).toEqual({
        parts: [{ text: "You are a helpful assistant." }],
      });

      const contents = converted.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
      expect(contents.length).toBe(3);
      expect(contents[0]).toEqual({ role: "user", parts: [{ text: "Hello!" }] });
      expect(contents[1]).toEqual({ role: "model", parts: [{ text: "Hi there!" }] });
      expect(contents[2]).toEqual({ role: "user", parts: [{ text: "What is 2+2?" }] });

      const genConfig = converted.generationConfig as Record<string, unknown>;
      expect(genConfig.maxOutputTokens).toBe(1024);
      expect(genConfig.temperature).toBe(0.5);
      expect(genConfig.thinkingConfig).toEqual({
        thinkingLevel: "low",
        includeThoughts: true,
      });
    });

    it("converts tool calls and function results", () => {
      const interactionBody = {
        model: "gemini-3.8-flash",
        input: [
          {
            type: "user_input",
            content: [{ type: "text", text: "Read file" }],
          },
          {
            type: "function_call",
            id: "call_123",
            name: "read_file",
            arguments: { path: "hello.txt" },
          },
          {
            type: "function_result",
            call_id: "call_123",
            name: "read_file",
            result: { content: "file contents here" },
          },
        ],
        tools: [
          {
            type: "function",
            name: "read_file",
            description: "Reads a file",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        ],
        generation_config: {
          tool_choice: "auto",
        },
      };

      const converted = convertInteractionsBodyToGenerateContentBody(interactionBody);
      const contents = converted.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;

      expect(contents.length).toBe(3);
      expect(contents[1]?.role).toBe("model");
      expect(contents[1]?.parts[0]?.functionCall).toEqual({
        name: "read_file",
        args: { path: "hello.txt" },
      });

      expect(contents[2]?.role).toBe("user");
      expect(contents[2]?.parts[0]?.functionResponse).toEqual({
        name: "read_file",
        response: { content: "file contents here" },
      });

      const tools = converted.tools as Array<{ functionDeclarations: unknown[] }>;
      expect(tools[0]?.functionDeclarations.length).toBe(1);

      const toolConfig = converted.toolConfig as { functionCallingConfig: { mode: string } };
      expect(toolConfig.functionCallingConfig.mode).toBe("AUTO");
    });
  });

  describe("prepareGeminiRequest with /interactions", () => {
    it("intercepts /interactions and rewrites to streamGenerateContent on Cloud Code", () => {
      const input = "https://generativelanguage.googleapis.com/v1beta/interactions";
      const init: RequestInit = {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": "api-key-to-strip",
        },
        body: JSON.stringify({
          model: "gemini-3.8-flash",
          input: [{ type: "user_input", content: [{ type: "text", text: "Hello" }] }],
          stream: true,
        }),
      };

      const prepared = prepareGeminiRequest(input, init, "token-abc", "project-xyz");

      expect(prepared.isInteractions).toBe(true);
      expect(prepared.streaming).toBe(true);
      expect(prepared.requestedModel).toBe("gemini-3.8-flash");
      expect(prepared.request).toBe(
        `${GEMINI_CODE_ASSIST_ENDPOINT}/v1internal:streamGenerateContent?alt=sse`,
      );

      const headers = new Headers(prepared.init.headers);
      expect(headers.get("Authorization")).toBe("Bearer token-abc");
      expect(headers.get("x-goog-api-key")).toBeNull();
      expect(headers.get("User-Agent")).toContain("gemini-3.8-flash");

      const body = JSON.parse(prepared.init.body as string) as Record<string, unknown>;
      expect(body.project).toBe("project-xyz");
      expect(body.model).toBe("gemini-3.8-flash");
      expect(body.request).toBeDefined();

      const inner = body.request as Record<string, unknown>;
      expect(Array.isArray(inner.contents)).toBe(true);
    });
  });

  describe("transformGeminiResponse streaming SSE to Interactions", () => {
    it("converts classic Gemini SSE chunks into Interactions events", async () => {
      const classicSse = [
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"Hello"}]}}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":1,"totalTokenCount":6}}}\n\n',
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":" world!"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":3,"totalTokenCount":8}}}\n\n',
      ].join("");

      const response = new Response(classicSse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

      const transformed = await transformGeminiResponse(
        response,
        true,
        null,
        "gemini-3.8-flash",
        true,
      );

      const text = await transformed.text();

      expect(text).toContain("event: interaction.created");
      expect(text).toContain('"model":"gemini-3.8-flash"');
      expect(text).toContain("event: interaction.status_update");
      expect(text).toContain("event: step.start");
      expect(text).toContain('"type":"model_output"');
      expect(text).toContain("event: step.delta");
      expect(text).toContain('"text":"Hello"');
      expect(text).toContain('"text":" world!"');
      expect(text).toContain("event: step.stop");
      expect(text).toContain("event: interaction.completed");
      expect(text).toContain('"status":"completed"');
      expect(text).toContain("event: done");
    });

    it("handles thought and function_call in streaming events", () => {
      const state = createInteractionsStreamState();

      // Thought chunk
      const thoughtChunk = {
        candidates: [
          {
            content: {
              parts: [{ text: "Thinking about query...", thought: true }],
            },
          },
        ],
      };
      const thoughtEvents = convertChunkToInteractionEvents(thoughtChunk, state, "gemini-3.8-flash");
      expect(thoughtEvents).toContain("interaction.created");
      expect(thoughtEvents).toContain('"type":"thought"');
      expect(thoughtEvents).toContain('"type":"thought_summary"');
      expect(thoughtEvents).toContain("Thinking about query...");

      // Function call chunk
      const toolChunk = {
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: {
                    name: "execute_command",
                    args: { command: "ls" },
                  },
                },
              ],
            },
            finishReason: "STOP",
          },
        ],
      };
      const toolEvents = convertChunkToInteractionEvents(toolChunk, state, "gemini-3.8-flash");
      expect(toolEvents).toContain('"type":"function_call"');
      expect(toolEvents).toContain('"name":"execute_command"');
      expect(toolEvents).toContain('"arguments_delta"');
      expect(toolEvents).toContain("step.stop");

      const finishEvents = finishInteractionStream(state);
      expect(finishEvents).toContain("interaction.completed");
      expect(finishEvents).toContain('"status":"completed"');
      expect(finishEvents).toContain("event: done");
    });
  });

  describe("transformGeminiResponse non-streaming JSON to Interactions", () => {
    it("converts classic non-streaming JSON response to Interactions JSON", async () => {
      const classicBody = {
        response: {
          candidates: [
            {
              content: {
                parts: [{ text: "Hello there" }],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 5,
            totalTokenCount: 15,
          },
        },
      };

      const response = new Response(JSON.stringify(classicBody), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

      const transformed = await transformGeminiResponse(
        response,
        false,
        null,
        "gemini-3.8-flash",
        true,
      );

      const json = (await transformed.json()) as Record<string, unknown>;
      expect(json.object).toBe("interaction");
      expect(json.model).toBe("gemini-3.8-flash");
      expect(json.status).toBe("completed");
      expect(Array.isArray(json.steps)).toBe(true);

      const steps = json.steps as Array<Record<string, unknown>>;
      expect(steps[0]?.type).toBe("model_output");
      expect(steps[0]?.content).toEqual([{ type: "text", text: "Hello there" }]);

      expect(json.usage).toEqual({
        total_input_tokens: 10,
        total_output_tokens: 5,
        total_tokens: 15,
        total_cached_tokens: 0,
      });
    });
  });
});
