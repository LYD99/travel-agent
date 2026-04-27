import { serverConfig } from "@/server/config";
import { z } from "zod";

type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

type LlmProviderName =
  | "anthropic"
  | "deepseek"
  | "openai"
  | "openai-compatible";

type ResolvedProvider = {
  name: LlmProviderName;
  apiKey: string;
  baseUrl: string;
  model: string;
};

type ChatCompletionResponse = {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }>;
    };
  }>;
};

const ANTHROPIC_VERSION = "2023-06-01";
const ANTHROPIC_MAX_TOKENS_STREAM = 1024;
const ANTHROPIC_MAX_TOKENS_STRUCTURED = 4096;
// Tool-calling 轮里给更宽的 token 预算，既要出 tool_use input，也要出最终总结
const ANTHROPIC_MAX_TOKENS_TOOL = 2048;

function resolveProvider(): ResolvedProvider | null {
  const provider = serverConfig.llm.provider as LlmProviderName;

  if (provider === "anthropic") {
    const config = serverConfig.llm.anthropic;
    return config.apiKey && config.baseUrl && config.model
      ? { name: provider, apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model }
      : null;
  }

  if (provider === "openai") {
    const config = serverConfig.llm.openai;
    return config.apiKey ? { name: provider, apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model } : null;
  }

  if (provider === "openai-compatible") {
    const config = serverConfig.llm.openaiCompatible;
    return config.apiKey && config.baseUrl && config.model
      ? { name: provider, apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model }
      : null;
  }

  const config = serverConfig.llm.deepseek;
  return config.apiKey ? { name: "deepseek", apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model } : null;
}

/**
 * 兼容两种 base url 写法：
 *   - 规范写法：`https://.../v1` → 自动拼 `/chat/completions`
 *   - 误填全路径：`https://.../v1/chat/completions` → 直接使用
 */
function buildChatUrl(baseUrl: string) {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

/**
 * Anthropic Messages API 端点拼接。兼容三种 baseUrl 写法：
 *   - `https://api.anthropic.com`         → `…/v1/messages`
 *   - `https://api.anthropic.com/v1`      → `…/v1/messages`
 *   - `https://api.anthropic.com/v1/messages` → 直接使用
 */
function buildAnthropicUrl(baseUrl: string) {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (/\/messages$/i.test(trimmed)) return trimmed;
  if (/\/v1$/i.test(trimmed)) return `${trimmed}/messages`;
  return `${trimmed}/v1/messages`;
}

function splitSystemAndMessages(messages: ChatMessage[]) {
  const systemParts: string[] = [];
  const conversational: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const m of messages) {
    if (m.role === "system") {
      systemParts.push(m.content);
    } else {
      conversational.push({ role: m.role, content: m.content });
    }
  }
  return {
    system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    messages: conversational,
  };
}

async function* streamOpenAiCompatible(messages: ChatMessage[], provider: ResolvedProvider) {
  const response = await fetch(buildChatUrl(provider.baseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${provider.apiKey}`,
    },
    body: JSON.stringify({
      model: provider.model,
      messages,
      stream: true,
      temperature: 0.3,
    }),
  });

  if (!response.ok || !response.body) {
    throw new Error(`LLM request failed: ${response.status} ${response.statusText}`);
  }

  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";

    for (const frame of frames) {
      const dataLine = frame
        .split("\n")
        .find((line) => line.startsWith("data: "));

      if (!dataLine) {
        continue;
      }

      const payload = dataLine.slice(6).trim();
      if (!payload || payload === "[DONE]") {
        continue;
      }

      const json = JSON.parse(payload) as {
        choices?: Array<{
          delta?: {
            content?: string;
          };
        }>;
      };

      const content = json.choices?.[0]?.delta?.content;
      if (content) {
        yield content;
      }
    }
  }
}

async function* streamAnthropic(messages: ChatMessage[], provider: ResolvedProvider) {
  const { system, messages: convo } = splitSystemAndMessages(messages);

  const response = await fetch(buildAnthropicUrl(provider.baseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": provider.apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    },
    body: JSON.stringify({
      model: provider.model,
      max_tokens: ANTHROPIC_MAX_TOKENS_STREAM,
      stream: true,
      temperature: 0.3,
      ...(system ? { system } : {}),
      messages: convo,
    }),
  });

  if (!response.ok || !response.body) {
    const detail = response.body ? await response.text().catch(() => "") : "";
    throw new Error(
      `Anthropic request failed: ${response.status} ${response.statusText}${detail ? ` - ${detail}` : ""}`,
    );
  }

  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";

    for (const frame of frames) {
      const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
      if (!dataLine) continue;
      const payload = dataLine.slice(6).trim();
      if (!payload) continue;

      try {
        const json = JSON.parse(payload) as {
          type?: string;
          delta?: { type?: string; text?: string };
        };
        if (json.type === "content_block_delta" && json.delta?.type === "text_delta") {
          const chunk = json.delta.text ?? "";
          if (chunk) yield chunk;
        }
      } catch {
        // 忽略无法解析的帧（例如 ping 事件）
      }
    }
  }
}

function extractContentText(response: ChatCompletionResponse) {
  const content = response.choices?.[0]?.message?.content;

  if (typeof content === "string") {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((item) => (item && typeof item.text === "string" ? item.text : ""))
      .join("");
  }

  return "";
}

async function completeOpenAiCompatible(messages: ChatMessage[], provider: ResolvedProvider) {
  const response = await fetch(buildChatUrl(provider.baseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${provider.apiKey}`,
    },
    body: JSON.stringify({
      model: provider.model,
      messages,
      stream: false,
      temperature: 0.2,
    }),
  });

  if (!response.ok) {
    throw new Error(`LLM request failed: ${response.status} ${response.statusText}`);
  }

  return (await response.json()) as ChatCompletionResponse;
}

async function completeAnthropic(
  messages: ChatMessage[],
  provider: ResolvedProvider,
): Promise<string> {
  const { system, messages: convo } = splitSystemAndMessages(messages);

  const response = await fetch(buildAnthropicUrl(provider.baseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": provider.apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    },
    body: JSON.stringify({
      model: provider.model,
      max_tokens: ANTHROPIC_MAX_TOKENS_STRUCTURED,
      temperature: 0.2,
      ...(system ? { system } : {}),
      messages: convo,
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `Anthropic request failed: ${response.status} ${response.statusText}${detail ? ` - ${detail}` : ""}`,
    );
  }

  const data = (await response.json()) as {
    content?: Array<{ type?: string; text?: string }>;
  };
  return (data.content ?? [])
    .map((item) => (item?.type === "text" && typeof item.text === "string" ? item.text : ""))
    .join("");
}

function extractJsonBlock(raw: string) {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? raw.trim();
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");

  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return candidate;
  }

  return candidate.slice(firstBrace, lastBrace + 1);
}

export function isRealLlmEnabled() {
  return Boolean(resolveProvider());
}

export function getCurrentLlmProviderName() {
  return resolveProvider()?.name ?? "mock";
}

export async function* streamTravelAssistantReply(userMessage: string) {
  const provider = resolveProvider();
  if (!provider) {
    return;
  }

  const systemPrompt =
    "你是一个旅游规划 AI Agent。请先根据用户需求给出简短、直接、结构清晰的中文分析，不要输出 Markdown 标题，不要编造实时数据。回答控制在 120 字以内，为后续工具生成行程草案做铺垫。";

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userMessage },
  ];

  if (provider.name === "anthropic") {
    yield* streamAnthropic(messages, provider);
  } else {
    yield* streamOpenAiCompatible(messages, provider);
  }
}

export async function generateStructuredObject<T>(params: {
  systemPrompt: string;
  userPrompt: string;
  schema: z.ZodType<T>;
}) {
  const provider = resolveProvider();
  if (!provider) {
    return null;
  }

  const messages: ChatMessage[] = [
    {
      role: "system",
      content: `${params.systemPrompt}\n请只输出合法 JSON，不要输出 Markdown、解释或额外文本。`,
    },
    { role: "user", content: params.userPrompt },
  ];

  const rawText =
    provider.name === "anthropic"
      ? await completeAnthropic(messages, provider)
      : extractContentText(await completeOpenAiCompatible(messages, provider));

  if (!rawText) {
    throw new Error("LLM returned empty structured response");
  }

  const parsed = JSON.parse(extractJsonBlock(rawText)) as unknown;
  return params.schema.parse(parsed);
}

/* ============================================================
 *                LLM 原生 Tool-Calling Runner
 * ============================================================
 *
 * 同时支持两种协议：
 *   - Anthropic `/v1/messages` 的 `tool_use` / `tool_result` 块
 *   - OpenAI Chat Completions 的 `tools` / `tool_calls`（DeepSeek、OpenAI、
 *     OpenAI-compatible 共用）
 *
 * 对外暴露统一的事件流 `ToolRunEvent`，让 route handler 无需关心 provider 差异。
 */

export type ToolDefinition = {
  name: string;
  description: string;
  /** JSON Schema；Anthropic 直接作为 `input_schema`，OpenAI 作为 `function.parameters`。 */
  inputSchema: Record<string, unknown>;
};

export type ToolRunEvent =
  | { type: "text_delta"; text: string }
  | {
      type: "tool_call_started";
      callId: string;
      toolName: string;
      input: Record<string, unknown>;
    }
  | {
      type: "tool_call_completed";
      callId: string;
      toolName: string;
      resultText: string;
      resultPayload?: Record<string, unknown>;
    }
  | {
      type: "tool_call_failed";
      callId: string;
      toolName: string;
      error: string;
    };

export type ToolExecutor = (invocation: {
  callId: string;
  toolName: string;
  input: Record<string, unknown>;
}) => Promise<{ resultText: string; resultPayload?: Record<string, unknown> }>;

export type StreamAgentTurnParams = {
  systemPrompt: string;
  userMessage: string;
  tools: ToolDefinition[];
  executor: ToolExecutor;
  /** 防止死循环；默认 2 轮（够做一次 tool call + 最终总结）。 */
  maxIterations?: number;
};

export async function* streamAgentTurn(
  params: StreamAgentTurnParams,
): AsyncGenerator<ToolRunEvent> {
  const provider = resolveProvider();
  if (!provider) {
    throw new Error("LLM_NOT_CONFIGURED");
  }

  if (provider.name === "anthropic") {
    yield* streamAnthropicAgentTurn(provider, params);
  } else {
    yield* streamOpenAiAgentTurn(provider, params);
  }
}

/* ---------- Anthropic native tool calling ---------- */

type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

type AnthropicMessage = {
  role: "user" | "assistant";
  content:
    | string
    | Array<
        | { type: "text"; text: string }
        | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
        | {
            type: "tool_result";
            tool_use_id: string;
            content: string;
            is_error?: boolean;
          }
      >;
};

/**
 * 向 Anthropic 发起一轮带 tools 的流式请求，增量产出 text_delta / tool_use 结构。
 * 返回本轮收集到的：
 *   - blocks：按顺序拼装的 assistant 内容块（回写进下一轮的 messages）
 *   - stopReason：tool_use / end_turn / max_tokens …
 */
async function* consumeAnthropicStream(
  provider: ResolvedProvider,
  system: string,
  messages: AnthropicMessage[],
  tools: ToolDefinition[],
): AsyncGenerator<ToolRunEvent, { blocks: AnthropicBlock[]; stopReason: string | null }> {
  const response = await fetch(buildAnthropicUrl(provider.baseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": provider.apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    },
    body: JSON.stringify({
      model: provider.model,
      max_tokens: ANTHROPIC_MAX_TOKENS_TOOL,
      stream: true,
      temperature: 0.3,
      ...(system ? { system } : {}),
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      })),
      messages,
    }),
  });

  if (!response.ok || !response.body) {
    const detail = response.body ? await response.text().catch(() => "") : "";
    throw new Error(
      `Anthropic tool request failed: ${response.status} ${response.statusText}${
        detail ? ` - ${detail}` : ""
      }`,
    );
  }

  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let buffer = "";

  type OpenBlock =
    | { kind: "text"; text: string }
    | { kind: "tool_use"; id: string; name: string; partialJson: string };

  const openBlocks = new Map<number, OpenBlock>();
  const finalBlocks: AnthropicBlock[] = [];
  let stopReason: string | null = null;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";

    for (const frame of frames) {
      const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
      if (!dataLine) continue;
      const payload = dataLine.slice(6).trim();
      if (!payload) continue;

      let json: {
        type?: string;
        index?: number;
        content_block?: { type?: string; id?: string; name?: string; text?: string };
        delta?: {
          type?: string;
          text?: string;
          partial_json?: string;
          stop_reason?: string;
        };
      };
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }

      if (
        json.type === "content_block_start" &&
        typeof json.index === "number" &&
        json.content_block
      ) {
        const cb = json.content_block;
        if (cb.type === "text") {
          openBlocks.set(json.index, { kind: "text", text: cb.text ?? "" });
          if (cb.text) {
            yield { type: "text_delta", text: cb.text };
          }
        } else if (cb.type === "tool_use" && cb.id && cb.name) {
          openBlocks.set(json.index, {
            kind: "tool_use",
            id: cb.id,
            name: cb.name,
            partialJson: "",
          });
        }
      } else if (
        json.type === "content_block_delta" &&
        typeof json.index === "number" &&
        json.delta
      ) {
        const block = openBlocks.get(json.index);
        if (!block) continue;
        if (block.kind === "text" && json.delta.type === "text_delta") {
          const chunk = json.delta.text ?? "";
          block.text += chunk;
          if (chunk) {
            yield { type: "text_delta", text: chunk };
          }
        } else if (block.kind === "tool_use" && json.delta.type === "input_json_delta") {
          block.partialJson += json.delta.partial_json ?? "";
        }
      } else if (json.type === "content_block_stop" && typeof json.index === "number") {
        const block = openBlocks.get(json.index);
        if (!block) continue;
        if (block.kind === "text") {
          finalBlocks.push({ type: "text", text: block.text });
        } else {
          let parsed: Record<string, unknown> = {};
          if (block.partialJson.trim()) {
            try {
              parsed = JSON.parse(block.partialJson) as Record<string, unknown>;
            } catch {
              parsed = {};
            }
          }
          finalBlocks.push({
            type: "tool_use",
            id: block.id,
            name: block.name,
            input: parsed,
          });
        }
        openBlocks.delete(json.index);
      } else if (json.type === "message_delta" && json.delta?.stop_reason) {
        stopReason = json.delta.stop_reason;
      }
    }
  }

  return { blocks: finalBlocks, stopReason };
}

async function* streamAnthropicAgentTurn(
  provider: ResolvedProvider,
  params: StreamAgentTurnParams,
): AsyncGenerator<ToolRunEvent> {
  const maxIterations = params.maxIterations ?? 2;
  const messages: AnthropicMessage[] = [
    { role: "user", content: params.userMessage },
  ];

  for (let iter = 0; iter < maxIterations; iter += 1) {
    const gen = consumeAnthropicStream(provider, params.systemPrompt, messages, params.tools);
    let streamResult: { blocks: AnthropicBlock[]; stopReason: string | null } = {
      blocks: [],
      stopReason: null,
    };
    while (true) {
      const step = await gen.next();
      if (step.done) {
        streamResult = step.value;
        break;
      }
      yield step.value;
    }

    const { blocks, stopReason } = streamResult;
    const toolUses = blocks.filter(
      (b): b is Extract<AnthropicBlock, { type: "tool_use" }> => b.type === "tool_use",
    );

    if (toolUses.length === 0 || stopReason !== "tool_use") {
      return;
    }

    // 把本轮 assistant 完整内容写回历史，然后追加 tool_result
    messages.push({ role: "assistant", content: blocks });

    const toolResults: Array<{
      type: "tool_result";
      tool_use_id: string;
      content: string;
      is_error?: boolean;
    }> = [];

    for (const use of toolUses) {
      yield {
        type: "tool_call_started",
        callId: use.id,
        toolName: use.name,
        input: use.input,
      };
      try {
        const exec = await params.executor({
          callId: use.id,
          toolName: use.name,
          input: use.input,
        });
        yield {
          type: "tool_call_completed",
          callId: use.id,
          toolName: use.name,
          resultText: exec.resultText,
          resultPayload: exec.resultPayload,
        };
        toolResults.push({
          type: "tool_result",
          tool_use_id: use.id,
          content: exec.resultText,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        yield {
          type: "tool_call_failed",
          callId: use.id,
          toolName: use.name,
          error: message,
        };
        toolResults.push({
          type: "tool_result",
          tool_use_id: use.id,
          content: `Tool execution failed: ${message}`,
          is_error: true,
        });
      }
    }

    messages.push({ role: "user", content: toolResults });
  }
}

/* ---------- OpenAI / DeepSeek / OpenAI-compatible function calling ---------- */

type OpenAiToolCall = {
  id: string;
  name: string;
  arguments: string;
};

type OpenAiMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    }
  | { role: "tool"; tool_call_id: string; content: string };

async function* consumeOpenAiStream(
  provider: ResolvedProvider,
  messages: OpenAiMessage[],
  tools: ToolDefinition[],
): AsyncGenerator<
  ToolRunEvent,
  { toolCalls: OpenAiToolCall[]; finishReason: string | null; assistantText: string }
> {
  const response = await fetch(buildChatUrl(provider.baseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${provider.apiKey}`,
    },
    body: JSON.stringify({
      model: provider.model,
      messages,
      stream: true,
      temperature: 0.3,
      tools: tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      })),
      tool_choice: "auto",
    }),
  });

  if (!response.ok || !response.body) {
    const detail = response.body ? await response.text().catch(() => "") : "";
    throw new Error(
      `LLM tool request failed: ${response.status} ${response.statusText}${
        detail ? ` - ${detail}` : ""
      }`,
    );
  }

  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let buffer = "";

  const partialToolCalls = new Map<number, { id: string; name: string; args: string }>();
  let finishReason: string | null = null;
  let assistantText = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";

    for (const frame of frames) {
      const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
      if (!dataLine) continue;
      const payload = dataLine.slice(6).trim();
      if (!payload || payload === "[DONE]") continue;

      let json: {
        choices?: Array<{
          delta?: {
            content?: string;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              type?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
          finish_reason?: string | null;
        }>;
      };
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }

      const choice = json.choices?.[0];
      if (!choice) continue;

      const delta = choice.delta;
      if (delta?.content) {
        assistantText += delta.content;
        yield { type: "text_delta", text: delta.content };
      }

      if (delta?.tool_calls) {
        for (const call of delta.tool_calls) {
          const index = typeof call.index === "number" ? call.index : 0;
          const existing = partialToolCalls.get(index) ?? { id: "", name: "", args: "" };
          if (call.id) existing.id = call.id;
          if (call.function?.name) existing.name = call.function.name;
          if (call.function?.arguments) existing.args += call.function.arguments;
          partialToolCalls.set(index, existing);
        }
      }

      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
    }
  }

  const toolCalls: OpenAiToolCall[] = Array.from(partialToolCalls.entries())
    .sort(([a], [b]) => a - b)
    .map(([, value]) => ({
      id: value.id || `call_${Math.random().toString(36).slice(2, 12)}`,
      name: value.name,
      arguments: value.args,
    }))
    .filter((call) => call.name);

  return { toolCalls, finishReason, assistantText };
}

async function* streamOpenAiAgentTurn(
  provider: ResolvedProvider,
  params: StreamAgentTurnParams,
): AsyncGenerator<ToolRunEvent> {
  const maxIterations = params.maxIterations ?? 2;
  const messages: OpenAiMessage[] = [
    { role: "system", content: params.systemPrompt },
    { role: "user", content: params.userMessage },
  ];

  for (let iter = 0; iter < maxIterations; iter += 1) {
    const gen = consumeOpenAiStream(provider, messages, params.tools);
    let result: {
      toolCalls: OpenAiToolCall[];
      finishReason: string | null;
      assistantText: string;
    } = { toolCalls: [], finishReason: null, assistantText: "" };

    while (true) {
      const step = await gen.next();
      if (step.done) {
        result = step.value;
        break;
      }
      yield step.value;
    }

    const { toolCalls, finishReason, assistantText } = result;

    if (toolCalls.length === 0 || finishReason !== "tool_calls") {
      return;
    }

    messages.push({
      role: "assistant",
      content: assistantText || null,
      tool_calls: toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      })),
    });

    for (const call of toolCalls) {
      let parsedInput: Record<string, unknown> = {};
      if (call.arguments.trim()) {
        try {
          parsedInput = JSON.parse(call.arguments) as Record<string, unknown>;
        } catch {
          parsedInput = {};
        }
      }

      yield {
        type: "tool_call_started",
        callId: call.id,
        toolName: call.name,
        input: parsedInput,
      };

      try {
        const exec = await params.executor({
          callId: call.id,
          toolName: call.name,
          input: parsedInput,
        });
        yield {
          type: "tool_call_completed",
          callId: call.id,
          toolName: call.name,
          resultText: exec.resultText,
          resultPayload: exec.resultPayload,
        };
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: exec.resultText,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        yield {
          type: "tool_call_failed",
          callId: call.id,
          toolName: call.name,
          error: message,
        };
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: `Tool execution failed: ${message}`,
        });
      }
    }
  }
}
