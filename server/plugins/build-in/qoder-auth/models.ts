import type { JsonValue } from "cursor-byok:plugin";
import type { ModelDefinition, ModelSnapshot, ModelSupport } from "cursor-byok:model";
import { accountData, DEFAULT_MAX_OUTPUT_TOKENS } from "./account.ts";
import { resolveTopology } from "./endpoint.ts";
import { authenticatedFetch, cosyRequest, requireSuccess, responseJson } from "./protocol.ts";
import { number, object, text } from "./shared.ts";

const MODEL_LIST_PATH = "/algo/api/v2/model/list";
const EFFORT_RANK: Record<string, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

function reasoning(model: Record<string, unknown>): {
  efforts: string[];
  defaultEffort: string | null;
} {
  const thinking = object(model.thinking_config);
  const enabled = object(thinking?.enabled);
  const disabled = object(thinking?.disabled);
  const rawEfforts = object(enabled?.efforts) ?? {};
  const hasNone = disabled !== null;
  const efforts = Object.keys(rawEfforts).filter((effort) => !hasNone || effort !== "none");
  if (hasNone) efforts.push("none");
  efforts.sort((left, right) =>
    (EFFORT_RANK[left] ?? 7) - (EFFORT_RANK[right] ?? 7) || left.localeCompare(right)
  );
  let defaultEffort =
    Object.entries(rawEfforts).find(([, value]) => object(value)?.is_default === true)?.[0] ?? null;
  if (enabled?.is_default !== true && disabled?.is_default === true) defaultEffort = "none";
  return { efforts, defaultEffort };
}

function contextLength(model: Record<string, unknown>): number | null {
  const config = object(model.context_config);
  if (!config) return null;
  for (const value of Object.values(config)) {
    const option = object(value);
    const count = number(option?.token_count);
    if (option?.is_default === true && count !== null && count > 0) return Math.floor(count);
  }
  return null;
}

export function parseQoderModels(payload: unknown): ModelDefinition[] {
  const root = object(payload);
  const outputs = object(root?.outputs);
  const groups = object(outputs?.external_model_config) ?? root;
  if (!groups) throw new Error("Qoder model discovery response does not contain a model list");
  const models = new Map<string, ModelDefinition>();
  for (const value of Object.values(groups)) {
    if (!Array.isArray(value)) continue;
    for (const raw of value) {
      const model = object(raw);
      const id = text(model?.key);
      if (!model || !id || model.enable === false || models.has(id)) continue;
      const thinking = reasoning(model);
      const maxInputTokens = number(model.max_input_tokens);
      const privateData = {
        source: text(model.source) ?? "system",
        format: text(model.format) ?? "openai",
        isReasoning: model.is_reasoning === true,
        maxInputTokens: maxInputTokens !== null && maxInputTokens > 0
          ? Math.floor(maxInputTokens)
          : null,
        contextLength: contextLength(model),
        reasoningEfforts: thinking.efforts,
        defaultReasoningEffort: thinking.defaultEffort,
      };
      models.set(id, {
        id,
        displayName: text(model.display_name) ?? id,
        maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
        capabilities: { images: model.is_vl === true },
        privateData: privateData as unknown as JsonValue,
      });
    }
  }
  return [...models.values()].sort((left, right) => left.id.localeCompare(right.id));
}

export function modelOptions(model: ModelSnapshot): {
  source: string;
  format: string;
  isReasoning: boolean;
  maxInputTokens: number;
  contextLength: number;
  reasoningEfforts: string[];
  defaultReasoningEffort: string | null;
} {
  const data = object(model.privateData);
  const maxInputTokens = number(data?.maxInputTokens) ?? 128_000;
  const efforts = Array.isArray(data?.reasoningEfforts)
    ? data.reasoningEfforts.filter((item): item is string => typeof item === "string")
    : [];
  return {
    source: text(data?.source) ?? "system",
    format: text(data?.format) ?? "openai",
    isReasoning: data?.isReasoning === true,
    maxInputTokens: Math.floor(maxInputTokens),
    contextLength: Math.floor(number(data?.contextLength) ?? maxInputTokens),
    reasoningEfforts: efforts,
    defaultReasoningEffort: text(data?.defaultReasoningEffort),
  };
}

export const qoderModels: ModelSupport = {
  list: async ({ resource }, context): Promise<ModelDefinition[]> => {
    if (!resource) throw new Error("add a Qoder account before syncing models");
    const result = await authenticatedFetch(accountData(resource), context, async (account) => {
      const topology = await resolveTopology(account, context);
      return await cosyRequest(account, topology.infer, MODEL_LIST_PATH, { acceptJson: true });
    });
    requireSuccess(result.response, "Qoder model discovery");
    const models = parseQoderModels(responseJson(result.response, true));
    if (models.length === 0) throw new Error("Qoder model discovery returned no enabled models");
    return models;
  },
};
