import type {
  JsonValue,
  NetworkEventStream,
  NetworkRequestInit,
  NetworkResponse,
  PluginContext,
} from "cursor-byok:plugin";
import type { LlmRequest, ModelEvent } from "cursor-byok:provider";
import type { ModelSnapshot } from "cursor-byok:model";
import type { ResourceSnapshot } from "cursor-byok:resource";
import {
  type AccountData,
  credentialDraft,
  qoderDecode,
  qoderEncode,
  RESOURCE_TYPE,
} from "./account.ts";
import { buildQoderChatRequest } from "./chat.ts";
import { defaultTopology } from "./endpoint.ts";
import { parseQoderModels } from "./models.ts";
import { qoderCnOAuth, qoderIntlOAuth } from "./oauth.ts";
import { cosyRequest, extractSignPath, md5Hex } from "./protocol.ts";
import { qoderProvider } from "./provider.ts";
import { parseCredentialFiles, parseQoderUsage, quotaState } from "./resources.ts";

function assert(condition: unknown, message = "assertion failed"): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEquals(actual: unknown, expected: unknown): void {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) throw new Error(`expected ${right}, received ${left}`);
}

type FetchHandler = (
  url: string,
  init?: NetworkRequestInit,
) => NetworkResponse | Promise<NetworkResponse>;
type StreamHandler = (
  url: string,
  init?: NetworkRequestInit,
) => NetworkEventStream | Promise<NetworkEventStream>;

function context(handlers: { fetch?: FetchHandler; stream?: StreamHandler }): PluginContext {
  return {
    file: { read: () => Promise.resolve(null) },
    network: {
      fetch: async (url, init) => {
        if (!handlers.fetch) throw new Error("fetch was not expected");
        return await handlers.fetch(url, init);
      },
      stream: async (url, init) => {
        if (!handlers.stream) throw new Error("stream was not expected");
        return await handlers.stream(url, init);
      },
    },
    signal: new AbortController().signal,
  };
}

function response(status: number, body: string): NetworkResponse {
  return { status, headers: {}, body };
}

async function* sse(lines: string[]): AsyncGenerator<string> {
  for (const line of lines) yield line;
}

function account(overrides: Partial<AccountData> = {}): AccountData {
  return {
    region: "intl",
    machineId: "machine-1",
    uid: "uid-1",
    organizationId: null,
    organizationTags: [],
    dataPolicyAgreed: true,
    deviceToken: "dt-old",
    refreshToken: "rt-old",
    expiresAtMs: Date.now() + 3_600_000,
    refreshTokenExpiresAtMs: null,
    displayName: "Qoder · uid-1",
    quota: null,
    ...overrides,
  };
}

function snapshot(data: AccountData): ResourceSnapshot {
  return {
    id: "resource-1",
    type: RESOURCE_TYPE,
    key: `qoder:${data.region}:${data.uid}`,
    privateData: data as unknown as JsonValue,
    state: { status: "ready" },
  };
}

function model(): ModelSnapshot {
  return {
    id: "ultimate",
    displayName: "Ultimate",
    capabilities: { images: true },
    privateData: {
      source: "system",
      format: "openai",
      isReasoning: true,
      maxInputTokens: 1_000_000,
      contextLength: 200_000,
      reasoningEfforts: ["none", "low", "high"],
      defaultReasoningEffort: "high",
    },
  };
}

function request(): LlmRequest {
  return {
    instructions: "You are a coding assistant.",
    messages: [{ role: "user", content: [{ type: "text", text: "hello Qoder" }] }],
    tools: [],
    reasoning: { enabled: true, effort: "high" },
    latency: "standard",
    maxOutputTokens: 4096,
    cacheKey: "conversation-1",
  };
}

Deno.test("MD5 matches RFC vectors and Qoder Base64 roundtrips UTF-8", () => {
  assertEquals(md5Hex(""), "d41d8cd98f00b204e9800998ecf8427e");
  assertEquals(md5Hex("abc"), "900150983cd24fb0d6963f7d28e17f72");
  assertEquals(md5Hex("hello"), "5d41402abc4b2a76b9719d911017c592");
  const source = new TextEncoder().encode('{"uid":"123","msg":"你好 Qoder"}');
  assertEquals(
    new TextDecoder().decode(qoderDecode(qoderEncode(source))),
    new TextDecoder().decode(source),
  );
});

Deno.test("Cosy request encodes body and reproduces the signature input", async () => {
  const request = await cosyRequest(
    account(),
    defaultTopology("intl").infer,
    "/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result",
    { method: "POST", body: { request_id: "r1", stream: true } },
  );
  assert(request.url.endsWith("&Encode=1"));
  const encodedBody = request.init.body ?? "";
  assertEquals(JSON.parse(new TextDecoder().decode(qoderDecode(encodedBody))), {
    request_id: "r1",
    stream: true,
  });
  const authorization = request.init.headers?.Authorization ?? "";
  const [payload, signature] = authorization.replace("Bearer COSY.", "").split(".");
  const cosyKey = request.init.headers?.["Cosy-Key"] ?? "";
  const cosyDate = request.init.headers?.["Cosy-Date"] ?? "";
  assertEquals(
    signature,
    md5Hex(`${payload}\n${cosyKey}\n${cosyDate}\n${encodedBody}\n${extractSignPath(request.url)}`),
  );
  assertEquals(atob(cosyKey).length, 128);
});

Deno.test("model discovery normalizes context and reasoning capabilities", () => {
  const models = parseQoderModels({
    outputs: {
      external_model_config: {
        assistant: [
          { key: "disabled", enable: false },
          {
            key: "ultimate",
            display_name: "Ultimate",
            is_vl: true,
            is_reasoning: true,
            max_input_tokens: 1_000_000,
            context_config: { "200K": { token_count: 200_000, is_default: true } },
            thinking_config: {
              disabled: {},
              enabled: {
                is_default: true,
                efforts: { high: { is_default: true }, low: {}, xhigh: {} },
              },
            },
          },
        ],
      },
    },
  });
  assertEquals(models.map((item) => item.id), ["ultimate"]);
  assertEquals(models[0].capabilities, { images: true });
  assertEquals(models[0].privateData, {
    source: "system",
    format: "openai",
    isReasoning: true,
    maxInputTokens: 1_000_000,
    contextLength: 200_000,
    reasoningEfforts: ["none", "low", "high", "xhigh"],
    defaultReasoningEffort: "high",
  });
});

Deno.test("usage aggregates quota buckets and projects a cooling reset", () => {
  const quota = parseQoderUsage(
    {
      userQuota: { used: 100, total: 100, available: true },
      orgResourcePackage: { used: 931, cap: 20_000, available: true },
      expiresAt: 1_800_000_000_000,
    },
    { planTierName: "Pro" },
    1_700_000_000_000,
  );
  assertEquals(quota.planLabel, "Pro");
  assert(Math.abs((quota.usedPercent ?? 0) - (1031 / 20_100 * 100)) < 1e-9);
  assertEquals(quotaState({ ...quota, limitReached: true }, 1_700_000_000_000), {
    status: "cooling",
    retryAtMs: 1_800_000_000_000,
    message: "Qoder quota is exhausted",
  });
});

Deno.test("qoxy credential import preserves region, organization and tokens", async () => {
  const parsed = parseCredentialFiles([{
    name: "credentials.json",
    content: JSON.stringify({
      uid: "uid-import",
      region: "cn",
      organization_id: "org-1",
      organization_tags: ["enterprise"],
      data_policy_agreed: false,
      device_token: "dt-import",
      refresh_token: "rt-import",
      expires_at: 1_800_000_000,
    }),
  }]);
  assertEquals(parsed.warnings, []);
  const draft = await credentialDraft(parsed.credentials[0]);
  assertEquals(draft.key, "qoder:cn:uid-import");
  const data = draft.privateData as Record<string, unknown>;
  assertEquals(data.deviceToken, "dt-import");
  assertEquals(data.refreshToken, "rt-import");
  assertEquals(data.expiresAtMs, 1_800_000_000_000);
  assertEquals(data.organizationId, "org-1");
  assertEquals(data.dataPolicyAgreed, false);
});

Deno.test("Qoder PKCE login waits through 404 and completes optional profile steps", async () => {
  const begun = await qoderIntlOAuth.begin(context({}));
  assert(begun.verificationUrl.startsWith("https://qoder.com/device/selectAccounts?"));
  assertEquals(begun.pollIntervalMs, 1000);
  const pending = await qoderIntlOAuth.poll(
    begun.session,
    context({ fetch: () => response(404, "{}") }),
  );
  assertEquals(pending.status, "pending");

  const completed = await qoderIntlOAuth.poll(
    begun.session,
    context({
      fetch: (url) => {
        if (url.includes("/api/v1/deviceToken/poll?")) {
          return response(200, JSON.stringify({ token: "dt-login", refresh_token: "rt-login" }));
        }
        if (url.endsWith("/api/v1/userinfo")) {
          return response(
            200,
            qoderEncode(new TextEncoder().encode(JSON.stringify({
              id: "uid-login",
              orgId: "org/team",
              dataPolicyAgreed: true,
            }))),
          );
        }
        if (url.includes("/api/v1/organizations/org%2Fteam/tags")) {
          return response(200, JSON.stringify({ tags: ["enterprise"] }));
        }
        if (url.includes("/algo/api/v2/config/getDataPolicy?")) {
          return response(200, JSON.stringify({ data: { agreed: false } }));
        }
        if (url.endsWith("/api/v3/user/status")) return response(200, "{}");
        throw new Error(`unexpected login URL: ${url}`);
      },
    }),
  );
  assert(completed.status === "completed", `expected completed, received ${completed.status}`);
  const draft = completed.resources[0];
  assertEquals(draft.key, "qoder:intl:uid-login");
  const data = draft.privateData as Record<string, unknown>;
  assertEquals(data.organizationTags, ["enterprise"]);
  assertEquals(data.dataPolicyAgreed, false);
  assertEquals(data.machineId, (begun.session as Record<string, unknown>).machineId);

  const cn = await qoderCnOAuth.begin(context({}));
  assert(cn.verificationUrl.startsWith("https://qoder.cn/device/selectAccounts?"));
});

Deno.test("sticky session IDs survive later turns and remain model-specific", async () => {
  const first = await buildQoderChatRequest(model(), request(), "intl");
  const followUp = request();
  followUp.messages = [
    ...followUp.messages,
    {
      role: "assistant",
      text: "answer",
      thinking: "",
      replayState: null,
      toolCalls: [],
    },
    { role: "user", content: [{ type: "text", text: "follow up" }] },
  ];
  const second = await buildQoderChatRequest(model(), followUp, "intl");
  assertEquals(first.body.session_id, second.body.session_id);
  const other = await buildQoderChatRequest({ ...model(), id: "fast" }, request(), "intl");
  assert(first.body.session_id !== other.body.session_id);
  assertEquals(first.body.session_type, "qodercli");
  assertEquals(first.body.model_config, {
    key: "ultimate",
    display_name: "Ultimate",
    model: "",
    is_vl: true,
    is_reasoning: true,
    max_input_tokens: 1_000_000,
    source: "system",
    format: "openai",
    api_key: "",
    url: "",
  });
});

Deno.test("provider refreshes on 401, retries and streams parallel tools with reasoning replay", async () => {
  let streamAttempts = 0;
  let retriedBody = "";
  const events: ModelEvent[] = [];
  const result = await qoderProvider.invoke(
    { model: model(), resource: snapshot(account()), request: request() },
    { emit: (event) => events.push(event) },
    context({
      fetch: (url) => {
        if (url.endsWith("/api/v1/deviceToken/refresh")) {
          return response(200, JSON.stringify({ device_token: "dt-new", refresh_token: "rt-new" }));
        }
        if (url.includes("/algo/api/v2/service/business/finish")) return response(200, "{}");
        return response(503, "endpoint discovery unavailable");
      },
      stream: (_url, init) => {
        streamAttempts += 1;
        if (streamAttempts === 1) {
          return { status: 401, headers: {}, lines: sse(["expired"]) };
        }
        retriedBody = new TextDecoder().decode(qoderDecode(init?.body ?? ""));
        const frames = [
          'data: {"id":"req-1","choices":[{"delta":{"reasoning_content":"step ","signature":"QE:abc"}}]}',
          'data: {"choices":[{"delta":{"content":" hello "}}]}',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"toolu_a","type":"function","function":{"name":"Read","arguments":""}}]}}]}',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"path\\":\\"a.ts\\"}"}}]}}]}',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"toolu_b","type":"function","function":{"name":"Grep","arguments":""}}]}}]}',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"pattern\\":\\"x\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14,"prompt_tokens_details":{"cached_tokens":6}}}',
          "data: [DONE]",
        ];
        return { status: 200, headers: {}, lines: sse(frames) };
      },
    }),
  );
  assertEquals(result.status, "completed");
  assertEquals(streamAttempts, 2);
  assert(result.status === "completed");
  assertEquals((result.patch?.privateData as Record<string, unknown>).deviceToken, "dt-new");
  const upstream = JSON.parse(retriedBody) as Record<string, unknown>;
  assertEquals(upstream.model, undefined);
  assertEquals((upstream.model_config as Record<string, unknown>).key, "ultimate");
  assertEquals((upstream.parameters as Record<string, unknown>).reasoning_effort, "high");
  assertEquals(events, [
    { type: "thinking-start" },
    { type: "thinking-delta", text: "step " },
    { type: "thinking-end" },
    { type: "text-start" },
    { type: "text-delta", text: " hello " },
    { type: "tool-call-start", index: 0, callId: "toolu_a", name: "Read" },
    { type: "tool-call-arguments-delta", index: 0, delta: '{"path":"a.ts"}' },
    { type: "tool-call-start", index: 1, callId: "toolu_b", name: "Grep" },
    { type: "tool-call-arguments-delta", index: 1, delta: '{"pattern":"x"}' },
    { type: "text-end" },
    { type: "tool-call-end", index: 0 },
    { type: "tool-call-end", index: 1 },
    {
      type: "usage",
      usage: {
        inputTokens: 10,
        outputTokens: 4,
        totalTokens: 14,
        cacheReadTokens: 6,
        cacheWriteTokens: null,
        reasoningTokens: null,
      },
    },
    { type: "replay-state", providerKind: "qoder", value: { reasoningSignature: "QE:abc" } },
    { type: "done", reason: "tool-use" },
  ]);
});

Deno.test("stream failures after a 401 retry still persist the refreshed token", async () => {
  let streamAttempts = 0;
  const result = await qoderProvider.invoke(
    {
      model: model(),
      resource: snapshot(account({ uid: "uid-stream-error", deviceToken: "dt-stale" })),
      request: request(),
    },
    { emit: () => {} },
    context({
      fetch: (url) => {
        if (url.endsWith("/api/v1/deviceToken/refresh")) {
          return response(200, JSON.stringify({ token: "dt-persisted", refresh_token: "rt-new" }));
        }
        return response(503, "endpoint discovery unavailable");
      },
      stream: () => {
        streamAttempts += 1;
        return streamAttempts === 1
          ? { status: 401, headers: {}, lines: sse(["expired"]) }
          : { status: 200, headers: {}, lines: sse(["data: [FAIL]temporary upstream failure"]) };
      },
    }),
  );
  assertEquals(result.status, "request-error");
  assertEquals(streamAttempts, 2);
  assertEquals((result.patch?.privateData as Record<string, unknown>).deviceToken, "dt-persisted");
});
