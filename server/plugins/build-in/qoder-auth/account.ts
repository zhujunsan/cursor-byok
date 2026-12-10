import type { JsonValue } from "cursor-byok:plugin";
import type { ResourceDraft, ResourceSnapshot } from "cursor-byok:resource";
import { base64ToBytes, bytesToBase64, number, object, text, timestampMs } from "./shared.ts";

export const RESOURCE_TYPE = "qoder-account";
export const CLI_VERSION = "1.1.97";
export const CLIENT_TYPE = "5";
export const DEFAULT_MAX_OUTPUT_TOKENS = 32_000;

export type Region = "intl" | "cn";

export type AccountQuota = {
  planLabel: string | null;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetAtMs: number | null;
  limitReached: boolean;
  updatedAtMs: number;
};

export type AccountData = {
  region: Region;
  machineId: string;
  uid: string;
  organizationId: string | null;
  organizationTags: string[];
  dataPolicyAgreed: boolean;
  deviceToken: string;
  refreshToken: string | null;
  expiresAtMs: number | null;
  refreshTokenExpiresAtMs: number | null;
  displayName: string;
  quota: AccountQuota | null;
};

export type DeviceToken = {
  token: string;
  refreshToken: string | null;
  expiresAtMs: number | null;
  refreshTokenExpiresAtMs: number | null;
};

export type CredentialCandidate = {
  region: Region;
  machineId?: string | null;
  uid?: string | null;
  organizationId?: string | null;
  organizationTags?: string[];
  dataPolicyAgreed?: boolean;
  deviceToken: string;
  refreshToken: string | null;
  expiresAtMs?: number | null;
  refreshTokenExpiresAtMs?: number | null;
  displayName?: string | null;
};

export function deviceTokenFromPayload(payload: unknown, nowMs = Date.now()): DeviceToken | null {
  const body = object(payload);
  if (!body) return null;
  const token = text(body.device_token) ?? text(body.deviceToken) ?? text(body.token) ??
    text(body.access_token) ?? text(body.accessToken);
  if (!token) return null;
  const expiresAt = timestampMs(body.expires_at ?? body.expiresAt);
  const expiresIn = number(body.expires_in ?? body.expiresIn);
  const refreshExpiresAt = timestampMs(
    body.refresh_token_expires_at ?? body.refreshTokenExpiresAt,
  );
  const refreshExpiresIn = number(
    body.refresh_token_expires_in ?? body.refreshTokenExpiresIn,
  );
  return {
    token,
    refreshToken: text(body.refresh_token ?? body.refreshToken),
    expiresAtMs: expiresAt ?? (expiresIn === null ? null : nowMs + expiresIn * 1000),
    refreshTokenExpiresAtMs: refreshExpiresAt ??
      (refreshExpiresIn === null ? null : nowMs + refreshExpiresIn * 1000),
  };
}

export function withDeviceToken(account: AccountData, token: DeviceToken): AccountData {
  return {
    ...account,
    deviceToken: token.token,
    refreshToken: token.refreshToken ?? account.refreshToken,
    expiresAtMs: token.expiresAtMs ?? account.expiresAtMs,
    refreshTokenExpiresAtMs: token.refreshTokenExpiresAtMs ?? account.refreshTokenExpiresAtMs,
  };
}

export function accountData(resource: ResourceSnapshot): AccountData {
  const data = object(resource.privateData);
  const deviceToken = text(data?.deviceToken ?? data?.device_token);
  if (!deviceToken) throw new Error("Qoder account resource is missing its device token");
  return {
    region: data?.region === "cn" ? "cn" : "intl",
    machineId: text(data?.machineId ?? data?.machine_id) ?? crypto.randomUUID(),
    uid: text(data?.uid) ?? "",
    organizationId: text(data?.organizationId ?? data?.organization_id),
    organizationTags: stringArray(data?.organizationTags ?? data?.organization_tags),
    dataPolicyAgreed: data?.dataPolicyAgreed !== false && data?.data_policy_agreed !== false,
    deviceToken,
    refreshToken: text(data?.refreshToken ?? data?.refresh_token),
    expiresAtMs: timestampMs(data?.expiresAtMs ?? data?.expires_at),
    refreshTokenExpiresAtMs: timestampMs(
      data?.refreshTokenExpiresAtMs ?? data?.refresh_token_expires_at,
    ),
    displayName: text(data?.displayName) ?? "Qoder account",
    quota: (data?.quota ?? null) as AccountQuota | null,
  };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map(text).filter((item): item is string => item !== null)
    : [];
}

async function tokenFingerprint(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(
    new Uint8Array(digest).slice(0, 8),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function credentialDraft(candidate: CredentialCandidate): Promise<ResourceDraft> {
  const uid = text(candidate.uid) ?? "";
  const identity = uid || await tokenFingerprint(candidate.deviceToken);
  const data: AccountData = {
    region: candidate.region,
    machineId: text(candidate.machineId) ?? crypto.randomUUID(),
    uid,
    organizationId: text(candidate.organizationId),
    organizationTags: (candidate.organizationTags ?? []).map(text).filter(
      (item): item is string => item !== null,
    ),
    dataPolicyAgreed: candidate.dataPolicyAgreed !== false,
    deviceToken: candidate.deviceToken,
    refreshToken: candidate.refreshToken,
    expiresAtMs: candidate.expiresAtMs ?? null,
    refreshTokenExpiresAtMs: candidate.refreshTokenExpiresAtMs ?? null,
    displayName: text(candidate.displayName) ?? (uid ? `Qoder · ${uid}` : "Qoder account"),
    quota: null,
  };
  return {
    key: `qoder:${candidate.region}:${identity}`,
    privateData: data as unknown as JsonValue,
  };
}

const STD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
const QODER_ALPHABET = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!$";

function swapThirds(value: string): string {
  const count = Math.floor(value.length / 3);
  if (count === 0) return value;
  return value.slice(value.length - count) + value.slice(count, -count) + value.slice(0, count);
}

/** Qoder CLI 的自定义 Base64 字符表与前后三分之一置换。 */
export function qoderEncode(plaintext: Uint8Array): string {
  const standard = bytesToBase64(plaintext);
  let translated = "";
  for (const character of standard) {
    const index = STD_ALPHABET.indexOf(character);
    translated += index < 0 ? character : QODER_ALPHABET[index];
  }
  return swapThirds(translated);
}

export function qoderDecode(encoded: string): Uint8Array {
  let standard = "";
  for (const character of swapThirds(encoded)) {
    const index = QODER_ALPHABET.indexOf(character);
    if (index < 0) throw new Error("Qoder response contains an invalid encoded character");
    standard += STD_ALPHABET[index];
  }
  return base64ToBytes(standard);
}

export function decodeOrPassthrough(raw: string): string {
  if (!raw) return raw;
  try {
    return new TextDecoder().decode(qoderDecode(raw));
  } catch {
    return raw;
  }
}

export function encodePathSegment(value: string): string {
  return encodeURIComponent(value);
}

export function accountFromImport(value: unknown): CredentialCandidate | null {
  const data = object(value);
  const token = deviceTokenFromPayload(data);
  if (!data || !token) return null;
  return {
    region: data.region === "cn" ? "cn" : "intl",
    machineId: text(data.machineId ?? data.machine_id),
    uid: text(data.uid),
    organizationId: text(data.organizationId ?? data.organization_id),
    organizationTags: stringArray(data.organizationTags ?? data.organization_tags),
    dataPolicyAgreed: data.dataPolicyAgreed !== false && data.data_policy_agreed !== false,
    deviceToken: token.token,
    refreshToken: token.refreshToken,
    expiresAtMs: token.expiresAtMs,
    refreshTokenExpiresAtMs: token.refreshTokenExpiresAtMs,
    displayName: text(data.displayName ?? data.display_name),
  };
}
