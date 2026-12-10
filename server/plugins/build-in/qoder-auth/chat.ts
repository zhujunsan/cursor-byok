import type { JsonValue, PluginContext } from "cursor-byok:plugin";
import type {
  LlmContentPart,
  LlmMessage,
  LlmRequest,
  ModelEvent,
  ProviderOutput,
} from "cursor-byok:provider";
import type { ModelSnapshot } from "cursor-byok:model";
import {
  type AccountData,
  CLI_VERSION,
  DEFAULT_MAX_OUTPUT_TOKENS,
  type Region,
} from "./account.ts";
import { resolveTopology } from "./endpoint.ts";
import { modelOptions } from "./models.ts";
import {
  authenticatedFetch,
  authenticatedStream,
  cosyRequest,
  HttpError,
  requireSuccess,
} from "./protocol.ts";
import { number, object, readLines, text } from "./shared.ts";

const AGENT_CHAT_PATH =
  "/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common";
const BUSINESS_FINISH_PATH = "/algo/api/v2/service/business/finish";
const REPLAY_KIND = "qoder";
const UUID_NAMESPACE = new Uint8Array([
  0x71,
  0x6f,
  0x78,
  0x79,
  0x2d,
  0x73,
  0x65,
  0x73,
  0x73,
  0x69,
  0x6f,
  0x6e,
  0x2d,
  0x76,
  0x31,
  0x00,
]);

export class QoderStreamError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

type Turn = {
  sessionId: string;
  business: Record<string, unknown>;
};

function partText(parts: LlmContentPart[]): string {
  return parts.map((part) => part.type === "text" ? part.text : "").join("");
}

function rawString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function encodedParts(parts: LlmContentPart[]): Record<string, unknown>[] {
  return parts.map((part): Record<string, unknown> => {
    if (part.type === "text") return { type: "text", text: part.text };
    if (part.type === "document") {
      return { type: "text", text: `[Attached document: ${part.filename} (${part.mediaType})]` };
    }
    return {
      type: "image_url",
      image_url: { url: `data:${part.mediaType};base64,${part.dataBase64}` },
    };
  });
}

function messageContent(parts: LlmContentPart[]): {
  content: unknown;
  contents?: Record<string, unknown>[];
} {
  if (parts.every((part) => part.type === "text")) return { content: partText(parts) };
  const encoded = encodedParts(parts);
  return {
    content: encoded,
    ...(parts.some((part) => part.type === "image") ? { contents: encoded } : {}),
  };
}

function replay(message: Extract<LlmMessage, { role: "assistant" }>): {
  signature: string | null;
  item: JsonValue | null;
} {
  if (message.replayState?.providerKind !== REPLAY_KIND) return { signature: null, item: null };
  const value = object(message.replayState.value);
  return {
    signature: text(value?.reasoningSignature),
    item: (value?.reasoningItem ?? null) as JsonValue | null,
  };
}

function encodeMessage(message: LlmMessage): Record<string, unknown> {
  if (message.role === "assistant") {
    const replayState = replay(message);
    return {
      role: "assistant",
      content: message.text,
      ...(message.thinking ? { reasoning_content: message.thinking } : {}),
      ...(replayState.signature ? { reasoning_content_signature: replayState.signature } : {}),
      ...(replayState.item !== null ? { reasoning_item: replayState.item } : {}),
      ...(message.toolCalls.length > 0
        ? {
          tool_calls: message.toolCalls.map((tool) => ({
            id: tool.callId,
            type: "function",
            function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
          })),
        }
        : {}),
    };
  }
  if (message.role === "tool") {
    return {
      role: "tool",
      ...messageContent(
        message.parts.length > 0 ? message.parts : [{ type: "text", text: message.content }],
      ),
      tool_call_id: message.callId,
      ...(message.isError ? { is_error: true } : {}),
    };
  }
  if (message.role === "system") return { role: "system", content: partText(message.content) };
  return { role: "user", ...messageContent(message.content) };
}

async function uuidV5(name: Uint8Array): Promise<string> {
  const input = new Uint8Array(UUID_NAMESPACE.length + name.length);
  input.set(UUID_NAMESPACE);
  input.set(name, UUID_NAMESPACE.length);
  const digest = await crypto.subtle.digest("SHA-1", input as BufferSource);
  const bytes = new Uint8Array(digest).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${
    hex.slice(20)
  }`;
}

async function sessionId(
  modelId: string,
  messages: LlmMessage[],
  instructions: string,
  cacheKey: string | null,
): Promise<string> {
  const encoder = new TextEncoder();
  if (cacheKey?.trim()) {
    return await uuidV5(encoder.encode(`affinity:${modelId}\0${cacheKey.trim()}`));
  }
  let anchor = `model:${modelId}\0`;
  if (instructions) anchor += `sys:${instructions}\0`;
  for (const message of messages) {
    if (message.role === "system") anchor += `sys:${partText(message.content)}\0`;
  }
  const firstUser = messages.find((message) => message.role === "user");
  if (firstUser?.role === "user") anchor += `u0:${partText(firstUser.content)}`;
  return await uuidV5(encoder.encode(anchor));
}

function reasoningEffort(model: ModelSnapshot, request: LlmRequest): string | null {
  const options = modelOptions(model);
  if (!request.reasoning.enabled) return "none";
  const requested = request.reasoning.effort;
  if (requested && options.reasoningEfforts.includes(requested)) return requested;
  return options.defaultReasoningEffort;
}

export async function buildQoderChatRequest(
  model: ModelSnapshot,
  request: LlmRequest,
  region: Region,
): Promise<{ body: Record<string, unknown>; turn: Turn }> {
  const options = modelOptions(model);
  const messages: LlmMessage[] = request.instructions
    ? [
      { role: "system", content: [{ type: "text", text: request.instructions }] },
      ...request.messages,
    ]
    : request.messages;
  const id = await sessionId(model.id, request.messages, request.instructions, request.cacheKey);
  const requestId = crypto.randomUUID();
  const requestSetId = crypto.randomUUID();
  const nowMs = Date.now();
  const effort = reasoningEffort(model, request);
  const isReasoning = effort === "none" ? false : options.isReasoning;
  const modelConfig = {
    key: model.id,
    display_name: model.displayName || model.id,
    model: "",
    is_vl: model.capabilities?.images === true,
    is_reasoning: isReasoning,
    max_input_tokens: options.maxInputTokens,
    source: options.source,
    format: options.format,
    api_key: "",
    url: "",
  };
  const lastUser = [...messages].reverse().find((message) => message.role === "user");
  const lastUserText = lastUser?.role === "user" ? partText(lastUser.content) : "";
  const leadingSystems: string[] = [];
  for (const message of messages) {
    if (message.role !== "system") break;
    leadingSystems.push(partText(message.content));
  }
  const business = {
    product: "cli",
    version: CLI_VERSION,
    type: "agent",
    id: requestSetId,
    name: Array.from(lastUserText).slice(0, 10).join(""),
    begin_at: nowMs,
    stage: "start",
    model_key: model.id,
  };
  const body: Record<string, unknown> = {
    request_id: requestId,
    chat_record_id: requestId,
    request_set_id: requestSetId,
    session_id: id,
    stream: true,
    chat_task: "FREE_INPUT",
    is_reply: true,
    is_retry: false,
    source: 1,
    version: "3",
    agent_id: "agent_common",
    aliyun_user_type: "",
    chat_context: {
      text: lastUserText,
      features: [],
      extra: {
        context: [],
        modelConfig: { key: model.id, is_reasoning: isReasoning },
        originalContent: lastUserText,
      },
      chatPrompt: "",
      imageUrls: null,
    },
    session_type: region === "cn" ? "qoderclicn" : "qodercli",
    task_id: "common",
    system: leadingSystems.length === 0
      ? ""
      : leadingSystems.length === 1
      ? leadingSystems[0]
      : leadingSystems.filter(Boolean).map((value) => ({ type: "text", text: value })),
    messages: messages.map(encodeMessage),
    tools: request.tools.map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    })),
    parameters: {
      max_tokens: request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      ...(effort !== null ? { reasoning_effort: effort, enable_thinking: effort !== "none" } : {}),
      context_length: options.contextLength,
    },
    model_config: modelConfig,
    business,
  };
  return { body, turn: { sessionId: id, business } };
}

type ToolState = {
  callId: string;
  name: string;
  arguments: string;
  emitted: number;
  started: boolean;
};

class ToolIndices {
  private next = 0;
  private active: number | null = null;
  private byId = new Map<string, number>();
  private byRaw = new Map<number, number>();

  resolve(raw: number | null, id: string | null, callId: string | null): number {
    const key = id || callId;
    if (key) {
      const existing = this.byId.get(key);
      if (existing !== undefined) return this.active = existing;
      const resolved = this.allocate(raw);
      this.byId.set(key, resolved);
      if (raw !== null) this.byRaw.set(raw, resolved);
      return this.active = resolved;
    }
    if (raw !== null) {
      const existing = this.byRaw.get(raw);
      if (existing !== undefined) return this.active = existing;
      const resolved = this.allocate(raw);
      this.byRaw.set(raw, resolved);
      return this.active = resolved;
    }
    if (this.active !== null) return this.active;
    return this.active = this.allocate(null);
  }

  private allocate(raw: number | null): number {
    const result = raw !== null && raw >= this.next ? raw : this.next;
    this.next = result + 1;
    return result;
  }
}

function mergeFragment(target: string, fragment: string): string {
  if (target === fragment || target.endsWith(fragment)) return target;
  if (fragment.startsWith(target)) return fragment;
  return target + fragment;
}

function updateTool(
  index: number,
  callId: string | null,
  name: string | null,
  argumentsDelta: string | null,
  tools: Map<number, ToolState>,
): ModelEvent[] {
  let tool = tools.get(index);
  if (!tool) {
    tool = { callId: "", name: "", arguments: "", emitted: 0, started: false };
    tools.set(index, tool);
  }
  if (callId) tool.callId = mergeFragment(tool.callId, callId);
  if (name) tool.name = mergeFragment(tool.name, name);
  if (argumentsDelta) tool.arguments += argumentsDelta;
  const events: ModelEvent[] = [];
  if (!tool.started && tool.callId && tool.name) {
    tool.started = true;
    events.push({ type: "tool-call-start", index, callId: tool.callId, name: tool.name });
  }
  if (tool.started && tool.emitted < tool.arguments.length) {
    events.push({
      type: "tool-call-arguments-delta",
      index,
      delta: tool.arguments.slice(tool.emitted),
    });
    tool.emitted = tool.arguments.length;
  }
  return events;
}

function usageEvent(value: unknown): ModelEvent {
  const usage = object(value) ?? {};
  return {
    type: "usage",
    usage: {
      inputTokens: number(usage.prompt_tokens),
      outputTokens: number(usage.completion_tokens),
      totalTokens: number(usage.total_tokens),
      cacheReadTokens: number(object(usage.prompt_tokens_details)?.cached_tokens),
      cacheWriteTokens: null,
      reasoningTokens: number(object(usage.completion_tokens_details)?.reasoning_tokens),
    },
  };
}

function finishReason(value: string, hasTools: boolean): "stop" | "length" | "tool-use" {
  if (value === "length") return "length";
  if (value === "tool_calls" || value === "function_call") return "tool-use";
  return hasTools ? "tool-use" : "stop";
}

export async function streamQoderChat(
  initial: AccountData,
  model: ModelSnapshot,
  request: LlmRequest,
  output: ProviderOutput,
  context: PluginContext,
  onAccount?: (account: AccountData) => void,
): Promise<{ account: AccountData; turn: Turn }> {
  const { body, turn } = await buildQoderChatRequest(model, request, initial.region);
  const result = await authenticatedStream(initial, context, async (account) => {
    const topology = await resolveTopology(account, context);
    const endpoint = modelOptions(model).source === "system" && model.id === "fast"
      ? topology.fastMode
      : topology.infer;
    return await cosyRequest(account, endpoint, AGENT_CHAT_PATH, {
      method: "POST",
      body,
      headers: {
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Model-Key": model.id,
        "X-Model-Source": modelOptions(model).source,
      },
    });
  });
  onAccount?.(result.account);
  if (result.response.status < 200 || result.response.status >= 300) {
    throw new HttpError(result.response.status, await readLines(result.response.lines));
  }

  let textOpen = false;
  let thinkingOpen = false;
  let finalUsage: ModelEvent | null = null;
  let finish: "stop" | "length" | "tool-use" | null = null;
  let pendingEvent: string | null = null;
  let reasoningSignature: string | null = null;
  let reasoningItem: JsonValue | null = null;
  const tools = new Map<number, ToolState>();
  const indices = new ToolIndices();

  const control = (payload: string): "done" | "handled" | null => {
    if (payload === "[DONE]") return "done";
    if (
      payload === "[NOT_EXCEED_QUOTA]" || payload.startsWith("[EXCEED_QUOTA]") ||
      payload.startsWith("[NOTIFICATIONS]#")
    ) return "handled";
    if (payload.startsWith("[FAIL]")) throw new QoderStreamError("FAIL", payload.slice(6).trim());
    return null;
  };

  const decode = (raw: unknown): void => {
    const value = object(raw);
    if (!value) return;
    if (value.firstTokenDuration !== undefined || value.totalDuration !== undefined) return;
    if (value.body !== undefined && value.statusCodeValue !== undefined) {
      const status = number(value.statusCodeValue) ?? 200;
      if (status !== 200 && pendingEvent !== "finish") {
        const message = text(value.body) ?? text(value.statusCode) ??
          JSON.stringify(value.body ?? "upstream error");
        throw new QoderStreamError(status.toString(), message);
      }
      if (typeof value.body === "string") {
        const inner = value.body.trim();
        if (!inner) return;
        const state = control(inner);
        if (state === "done") return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(inner);
        } catch {
          return;
        }
        decode(parsed);
      } else {
        decode(value.body);
      }
      return;
    }
    if (value.error !== undefined && value.error !== null) {
      const error = object(value.error);
      const code = text(error?.code ?? error?.type ?? value.code) ??
        number(error?.code ?? error?.type ?? value.code)?.toString() ?? "upstream_error";
      const message = text(error?.message) ?? text(value.error) ?? JSON.stringify(value.error);
      throw new QoderStreamError(code, message);
    }
    if (value.code !== undefined && value.choices === undefined) {
      const code = text(value.code) ?? number(value.code)?.toString() ?? "";
      if (code && code !== "0" && code !== "200") {
        throw new QoderStreamError(code, text(value.message ?? value.msg) ?? JSON.stringify(value));
      }
    }
    if (value.usage !== undefined && value.usage !== null) finalUsage = usageEvent(value.usage);
    const choice = Array.isArray(value.choices) ? object(value.choices[0]) : null;
    if (!choice) return;
    const delta = object(choice.delta) ?? object(choice.message) ?? {};
    const thinking = rawString(delta.reasoning_content);
    if (thinking) {
      if (!thinkingOpen) {
        thinkingOpen = true;
        output.emit({ type: "thinking-start" });
      }
      output.emit({ type: "thinking-delta", text: thinking });
    }
    reasoningSignature = text(delta.signature) ?? reasoningSignature;
    if (delta.reasoning_item !== undefined && delta.reasoning_item !== null) {
      reasoningItem = delta.reasoning_item as JsonValue;
    }
    const content = rawString(delta.content);
    if (content) {
      if (thinkingOpen) {
        thinkingOpen = false;
        output.emit({ type: "thinking-end" });
      }
      if (!textOpen) {
        textOpen = true;
        output.emit({ type: "text-start" });
      }
      output.emit({ type: "text-delta", text: content });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const raw of delta.tool_calls) {
        const tool = object(raw);
        if (!tool) continue;
        const fn = object(tool.function);
        const id = text(tool.id);
        const callId = text(tool.call_id);
        const index = indices.resolve(number(tool.index), id, callId);
        for (
          const event of updateTool(
            index,
            id ?? callId,
            rawString(fn?.name),
            rawString(fn?.arguments),
            tools,
          )
        ) {
          output.emit(event);
        }
      }
    }
    const reason = text(choice.finish_reason);
    if (reason) finish = finishReason(reason, tools.size > 0);
  };

  for await (const line of result.response.lines) {
    if (!line.trim()) {
      pendingEvent = null;
      continue;
    }
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      pendingEvent = line.slice(6).trim() || null;
      continue;
    }
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    const state = control(payload);
    if (state === "done") {
      break;
    }
    if (state) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    decode(parsed);
  }

  if (thinkingOpen) output.emit({ type: "thinking-end" });
  if (textOpen) output.emit({ type: "text-end" });
  for (const [index, tool] of tools) {
    if (!tool.started) {
      if (!tool.name) throw new Error("Qoder tool call is missing its function name");
      output.emit({
        type: "tool-call-start",
        index,
        callId: tool.callId || `call-${index}`,
        name: tool.name,
      });
      if (tool.arguments) {
        output.emit({ type: "tool-call-arguments-delta", index, delta: tool.arguments });
      }
    }
    output.emit({ type: "tool-call-end", index });
  }
  if (finalUsage) output.emit(finalUsage);
  if (reasoningSignature || reasoningItem !== null) {
    output.emit({
      type: "replay-state",
      providerKind: REPLAY_KIND,
      value: {
        ...(reasoningSignature ? { reasoningSignature } : {}),
        ...(reasoningItem !== null ? { reasoningItem } : {}),
      } as JsonValue,
    });
  }
  output.emit({ type: "done", reason: finish ?? (tools.size > 0 ? "tool-use" : "stop") });
  return { account: result.account, turn };
}

export async function reportTurnCompletion(
  account: AccountData,
  turn: Turn,
  context: PluginContext,
): Promise<void> {
  const nowMs = Date.now();
  const business = {
    product: turn.business.product,
    version: turn.business.version,
    type: turn.business.type,
    id: turn.business.id,
    model_key: turn.business.model_key,
    begin_at: turn.business.begin_at,
    end_at: nowMs,
    stage: "complete",
    name: turn.business.name,
  };
  const envelope = {
    payload: JSON.stringify({
      event_time: nowMs,
      event_type: "BUSINESS_FINISH",
      aid: "",
      rid: crypto.randomUUID(),
      oid: "",
      yid: "",
      uid: "",
      event_data: { session_id: turn.sessionId, business },
    }),
    encodeVersion: "1",
  };
  const result = await authenticatedFetch(account, context, async (current) => {
    const topology = await resolveTopology(current, context);
    return await cosyRequest(current, topology.infer, BUSINESS_FINISH_PATH, {
      method: "POST",
      body: envelope,
      acceptJson: true,
    });
  });
  requireSuccess(result.response, "Qoder turn completion");
}
