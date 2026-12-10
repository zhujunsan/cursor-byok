import type { JsonValue, PluginContext } from "cursor-byok:plugin";
import type {
  ResourceDraft,
  ResourceImportFile,
  ResourceImportResult,
  ResourceImportSupport,
  ResourceMetric,
  ResourcePatch,
  ResourceSnapshot,
  ResourceState,
  ResourceView,
} from "cursor-byok:resource";
import {
  type AccountData,
  accountData,
  accountFromImport,
  type AccountQuota,
  type CredentialCandidate,
  credentialDraft,
} from "./account.ts";
import { resolveTopology } from "./endpoint.ts";
import {
  authenticatedFetch,
  AuthError,
  HttpError,
  openApiRequest,
  requireSuccess,
  responseJson,
} from "./protocol.ts";
import { boolean, number, object, text, timestampMs } from "./shared.ts";

const ACCOUNT_USAGE_PATH = "/sash/api/v2/me/usage";
const QUOTA_USAGE_PATH = "/api/v2/quota/usage";
const USER_PLAN_PATH = "/api/v2/user/plan";
const ONE_HOUR_MS = 60 * 60 * 1000;

async function fetchOpenApiJson(
  account: AccountData,
  context: PluginContext,
  path: string,
): Promise<{ account: AccountData; body: unknown }> {
  const result = await authenticatedFetch(account, context, async (current) => {
    const topology = await resolveTopology(current, context);
    return openApiRequest(topology.openapi, path, { token: current.deviceToken });
  });
  requireSuccess(result.response, "Qoder account API");
  return { account: result.account, body: responseJson(result.response, true) };
}

function ratioPercent(value: number | null): number | null {
  if (value === null || value < 0) return null;
  return Math.max(0, Math.min(100, value <= 1 ? value * 100 : value));
}

function usedAndLimit(value: unknown): [number, number] | null {
  const bucket = object(value);
  if (!bucket) return null;
  const used = number(bucket.used) ?? 0;
  const available = bucket.available === true;
  if (!available && used <= 0) return null;
  const total = number(bucket.total) ?? 0;
  const cap = number(bucket.cap) ?? 0;
  const remaining = number(bucket.remaining) ?? 0;
  const limit = total > 0 ? total : cap > 0 ? cap : used + remaining;
  return limit > 0 ? [used, limit] : null;
}

function usedPercent(usage: Record<string, unknown>): number | null {
  const dedicated = usage.dedicated_resource_packages ?? usage.dedicatedResourcePackages;
  const buckets = [
    usage.user_quota ?? usage.userQuota,
    usage.add_on_quota ?? usage.addOnQuota,
    usage.org_resource_package ?? usage.orgResourcePackage,
    ...(Array.isArray(dedicated) ? dedicated : []),
  ];
  let used = 0;
  let limit = 0;
  for (const bucket of buckets) {
    const values = usedAndLimit(bucket);
    if (values) {
      used += values[0];
      limit += values[1];
    }
  }
  if (limit > 0) return Math.max(0, Math.min(100, used / limit * 100));
  const organization = object(usage.org_resource_package ?? usage.orgResourcePackage);
  const organizationPercent = ratioPercent(number(organization?.percentage));
  if (organization?.available === true && organizationPercent !== null) return organizationPercent;
  return ratioPercent(number(usage.total_usage_percentage ?? usage.totalUsagePercentage));
}

export function parseQoderUsage(
  usageValue: unknown,
  planValue: unknown,
  nowMs = Date.now(),
): AccountQuota {
  const usage = object(usageValue) ?? {};
  const plan = object(planValue) ?? {};
  const used = usedPercent(usage);
  const remaining = used === null ? null : Math.max(0, 100 - used);
  const explicitLimit = boolean(usage.is_quota_exceeded ?? usage.isQuotaExceeded);
  return {
    planLabel: text(
      plan.plan_tier_name ?? plan.planTierName ?? plan.plan_name ?? plan.plan_tier ??
        plan.planTier ?? plan.user_type ?? plan.userType,
    ),
    usedPercent: used,
    remainingPercent: remaining,
    resetAtMs: timestampMs(
      usage.expires_at ?? usage.expiresAt ?? usage.refresh_at ?? usage.refreshAt,
    ),
    limitReached: explicitLimit ?? (remaining !== null && remaining <= 0),
    updatedAtMs: nowMs,
  };
}

export function quotaState(quota: AccountQuota | null, nowMs = Date.now()): ResourceState {
  if (!quota?.limitReached) return { status: "ready" };
  if (quota.resetAtMs !== null && quota.resetAtMs <= nowMs) return { status: "ready" };
  return {
    status: "cooling",
    retryAtMs: quota.resetAtMs ?? nowMs + ONE_HOUR_MS,
    message: "Qoder quota is exhausted",
  };
}

export function quotaExhaustedPatch(data: AccountData, nowMs = Date.now()): ResourcePatch {
  const quota: AccountQuota = {
    planLabel: data.quota?.planLabel ?? null,
    usedPercent: 100,
    remainingPercent: 0,
    resetAtMs: data.quota?.resetAtMs && data.quota.resetAtMs > nowMs
      ? data.quota.resetAtMs
      : nowMs + ONE_HOUR_MS,
    limitReached: true,
    updatedAtMs: nowMs,
  };
  return {
    privateData: { ...data, quota } as unknown as JsonValue,
    state: quotaState(quota, nowMs),
  };
}

export function presentAccount(resource: ResourceSnapshot): ResourceView {
  const data = accountData(resource);
  const metrics: ResourceMetric[] = [];
  if (data.quota?.remainingPercent !== null && data.quota?.remainingPercent !== undefined) {
    metrics.push({
      id: "credits",
      label: { "en-US": "Credits", "zh-CN": "积分额度" },
      unit: "percent",
      value: data.quota.remainingPercent,
      ...(data.quota.resetAtMs !== null ? { resetAtMs: data.quota.resetAtMs } : {}),
    });
  }
  const region = data.region === "cn" ? "Qoder CN" : "Qoder International";
  return {
    displayName: data.displayName || (data.uid ? `Qoder · ${data.uid}` : region),
    description: [region, data.quota?.planLabel].filter(Boolean).join(" · "),
    ...(metrics.length > 0 ? { metrics } : {}),
  };
}

function standardUsage(body: unknown): Record<string, unknown> | null {
  const root = object(body);
  if (!root) return null;
  if (root.displayMode === "qoder") return object(root.qoderUsage);
  if (root.displayMode === "enterprise") return {};
  if (
    root.displayMode === undefined && (root.totalUsagePercentage !== undefined ||
      root.total_usage_percentage !== undefined)
  ) return root;
  return null;
}

export async function refreshAccount(
  resource: ResourceSnapshot,
  context: PluginContext,
): Promise<ResourcePatch> {
  let account = accountData(resource);
  try {
    let result = await fetchOpenApiJson(account, context, ACCOUNT_USAGE_PATH);
    account = result.account;
    let usage = standardUsage(result.body);
    if (usage === null) {
      result = await fetchOpenApiJson(account, context, QUOTA_USAGE_PATH);
      account = result.account;
      usage = object(result.body) ?? {};
    }
    const plan = await fetchOpenApiJson(account, context, USER_PLAN_PATH);
    account = plan.account;
    const quota = parseQoderUsage(usage, plan.body);
    return {
      privateData: { ...account, quota } as unknown as JsonValue,
      state: quotaState(quota),
    };
  } catch (error) {
    if (error instanceof AuthError || (error instanceof HttpError && error.status === 401)) {
      return {
        privateData: account as unknown as JsonValue,
        state: { status: "invalid", message: "Qoder authorization expired; sign in again" },
      };
    }
    throw error;
  }
}

export async function removeAccount(
  resource: ResourceSnapshot,
  context: PluginContext,
): Promise<void> {
  const account = accountData(resource);
  try {
    const request = openApiRequest(
      (await resolveTopology(account, context)).openapi,
      "/api/v1/deviceToken/delete",
      { method: "POST", token: account.deviceToken },
    );
    await context.network.fetch(request.url, request.init);
  } catch {
    // qoxy 的登出同样允许远端吊销失败后继续删除本地资源。
  }
}

export function parseCredentialFiles(files: ResourceImportFile[]): {
  credentials: CredentialCandidate[];
  warnings: string[];
} {
  const credentials: CredentialCandidate[] = [];
  const warnings: string[] = [];
  for (const file of files) {
    try {
      const credential = accountFromImport(JSON.parse(file.content));
      if (!credential) {
        warnings.push(`${file.name}: no Qoder device token found`);
        continue;
      }
      credentials.push(credential);
    } catch {
      warnings.push(`${file.name}: not valid JSON`);
    }
  }
  return { credentials, warnings };
}

export const credentialImport: ResourceImportSupport = {
  displayName: { "en-US": "Import qoxy credentials", "zh-CN": "导入 qoxy 凭证" },
  description: {
    "en-US": "Import a qoxy credentials.json file.",
    "zh-CN": "导入 qoxy 的 credentials.json 文件。",
  },
  accept: [".json"],
  multiple: true,
  parse: async (files: ResourceImportFile[]): Promise<ResourceImportResult> => {
    const { credentials, warnings } = parseCredentialFiles(files);
    if (credentials.length === 0) {
      throw new Error(
        warnings.join("; ") || "credential JSON does not contain a Qoder device token",
      );
    }
    const resources: ResourceDraft[] = await Promise.all(credentials.map(credentialDraft));
    return { resources, ...(warnings.length > 0 ? { warnings } : {}) };
  },
};
