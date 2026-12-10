import type { JsonValue, PluginContext } from "cursor-byok:plugin";
import type {
  ProviderInvokeInput,
  ProviderOutput,
  ProviderResult,
  ProviderSupport,
} from "cursor-byok:provider";
import type { ResourcePatch } from "cursor-byok:resource";
import { type AccountData, accountData, RESOURCE_TYPE } from "./account.ts";
import { QoderStreamError, reportTurnCompletion, streamQoderChat } from "./chat.ts";
import { qoderModels } from "./models.ts";
import { AuthError, errorMessage, HttpError } from "./protocol.ts";
import { quotaExhaustedPatch } from "./resources.ts";

function invalid(account: AccountData, message: string): ProviderResult {
  return {
    status: "resource-error",
    message,
    patch: {
      privateData: account as unknown as JsonValue,
      state: { status: "invalid", message: "Qoder authorization expired; sign in again" },
    },
  };
}

function quotaError(error: unknown): boolean {
  if (error instanceof QoderStreamError && error.code === "429") return true;
  if (error instanceof HttpError && error.status === 429) return true;
  const message = errorMessage(error).toLowerCase();
  return message.includes("exceed_quota") || message.includes("quota exceeded") ||
    message.includes("quota_exceeded") || message.includes("insufficient_quota") ||
    message.includes("rate limit") || message.includes("额度已用尽");
}

async function invoke(
  input: ProviderInvokeInput,
  output: ProviderOutput,
  context: PluginContext,
): Promise<ProviderResult> {
  if (!input.resource) {
    return { status: "request-error", message: "add a Qoder account before calling this model" };
  }
  let account: AccountData;
  try {
    account = accountData(input.resource);
  } catch (error) {
    return { status: "request-error", message: errorMessage(error) };
  }
  try {
    const result = await streamQoderChat(
      account,
      input.model,
      input.request,
      output,
      context,
      (updated) => account = updated,
    );
    account = result.account;
    void reportTurnCompletion(result.account, result.turn, context).catch(() => undefined);
    const patch: ResourcePatch = { privateData: account as unknown as JsonValue };
    return { status: "completed", patch };
  } catch (error) {
    if (error instanceof AuthError || (error instanceof HttpError && error.status === 401)) {
      return invalid(account, errorMessage(error));
    }
    if (quotaError(error)) {
      return {
        status: "resource-error",
        message: errorMessage(error),
        patch: quotaExhaustedPatch(account),
      };
    }
    return {
      status: "request-error",
      message: errorMessage(error),
      patch: { privateData: account as unknown as JsonValue },
    };
  }
}

export const qoderProvider: ProviderSupport = {
  id: "qoder",
  displayName: "Qoder",
  description: {
    "en-US": "Qoder subscription models through the Qoder CLI protocol.",
    "zh-CN": "通过 Qoder CLI 协议使用 Qoder 订阅模型。",
  },
  providerType: "qoder",
  resourceType: RESOURCE_TYPE,
  models: qoderModels,
  invoke,
};
