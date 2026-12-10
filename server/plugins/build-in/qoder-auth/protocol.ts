import type {
  NetworkEventStream,
  NetworkRequestInit,
  NetworkResponse,
  PluginContext,
} from "cursor-byok:plugin";
import {
  type AccountData,
  CLI_VERSION,
  CLIENT_TYPE,
  decodeOrPassthrough,
  deviceTokenFromPayload,
  qoderEncode,
  withDeviceToken,
} from "./account.ts";
import { defaultTopology, type Endpoint, joinEndpoint, machineOs } from "./endpoint.ts";
import { base64ToBytes, bytesToBase64, readLines } from "./shared.ts";

const RSA_MODULUS_JWK =
  "wPIjB-XNNi4pa7BEcPbej7-TXOJOj89RGg4nATKXacSnbkmbuTgDalKvHq-BjPeaJgBiDjzofjcdLKbYWANgahs_peh0ZDye0tt-hWc-9yJ_ylbi58CPCSdgm7iWqfJL4XggmaZgFqW_3D8f91a_yeiNe13FvjC_RaAiOgDrzs8";

export class AuthError extends Error {}
export class HttpError extends Error {
  constructor(readonly status: number, readonly body: string) {
    super(`HTTP ${status}: ${body}`);
  }
}

export type RequestSpec = {
  url: string;
  init: NetworkRequestInit;
};

type OpenApiOptions = {
  method?: "GET" | "POST";
  token?: string | null;
  body?: unknown;
  headers?: Record<string, string>;
};

export function openApiRequest(
  endpoint: Endpoint,
  path: string,
  options: OpenApiOptions = {},
): RequestSpec {
  const method = options.method ?? "GET";
  return {
    url: joinEndpoint(endpoint, path),
    init: {
      method,
      headers: {
        "Cosy-ClientType": CLIENT_TYPE,
        "Cosy-MachineOS": machineOs(),
        "Cosy-Version": CLI_VERSION,
        "X-Request-ID": crypto.randomUUID().toUpperCase(),
        "X-Qoder-Region": endpoint.regionHeader,
        "User-Agent": "Bun/1.4.4",
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...options.headers,
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    },
  };
}

type CosyOptions = {
  method?: "GET" | "POST";
  body?: unknown;
  acceptJson?: boolean;
  headers?: Record<string, string>;
};

function bigIntFromBase64Url(value: string): bigint {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = base64ToBytes(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
  return BigInt(`0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`);
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let factor = base % modulus;
  let remaining = exponent;
  while (remaining > 0n) {
    if (remaining & 1n) result = result * factor % modulus;
    factor = factor * factor % modulus;
    remaining >>= 1n;
  }
  return result;
}

/** WebCrypto 不支持 RSAES-PKCS1-v1_5 加密；Qoder 固定 1024 位公钥只需这段最小实现。 */
export function rsaPkcs1v15Encrypt(message: Uint8Array): Uint8Array {
  const modulus = bigIntFromBase64Url(RSA_MODULUS_JWK);
  const size = 128;
  if (message.length > size - 11) throw new Error("RSA plaintext is too long");
  const padded = new Uint8Array(size);
  padded[1] = 2;
  const paddingEnd = size - message.length - 1;
  for (let index = 2; index < paddingEnd; index++) {
    const random = new Uint8Array(1);
    do {
      crypto.getRandomValues(random);
    } while (random[0] === 0);
    padded[index] = random[0];
  }
  padded.set(message, paddingEnd + 1);
  const plaintext = BigInt(
    `0x${Array.from(padded, (byte) => byte.toString(16).padStart(2, "0")).join("")}`,
  );
  const encrypted = modPow(plaintext, 65_537n, modulus);
  const hex = encrypted.toString(16).padStart(size * 2, "0");
  return Uint8Array.from(
    { length: size },
    (_, index) => parseInt(hex.slice(index * 2, index * 2 + 2), 16),
  );
}

async function cosyMaterial(account: AccountData): Promise<{ key: string; info: string }> {
  const tempKey = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const keyBytes = new TextEncoder().encode(tempKey);
  const payload: Record<string, unknown> = {
    uid: account.uid,
    security_oauth_token: account.deviceToken,
    data_policy_agreed: account.dataPolicyAgreed,
  };
  if (account.organizationId) payload.organization_id = account.organizationId;
  if (account.organizationTags.length > 0) payload.organization_tags = account.organizationTags;

  const encryptedKey = rsaPkcs1v15Encrypt(keyBytes);
  const aesKey = await crypto.subtle.importKey(
    "raw",
    keyBytes as BufferSource,
    { name: "AES-CBC" },
    false,
    ["encrypt"],
  );
  const encryptedInfo = await crypto.subtle.encrypt(
    { name: "AES-CBC", iv: keyBytes as BufferSource },
    aesKey,
    new TextEncoder().encode(JSON.stringify(payload)) as BufferSource,
  );
  return {
    key: bytesToBase64(new Uint8Array(encryptedKey)),
    info: bytesToBase64(new Uint8Array(encryptedInfo)),
  };
}

function appendEncodeParam(url: string): string {
  const [, query] = url.split("?", 2);
  if (query === undefined) return `${url}?Encode=1`;
  if (query.split("&").some((pair) => pair === "Encode=1" || pair.startsWith("Encode="))) {
    return url;
  }
  return `${url}&Encode=1`;
}

export function extractSignPath(urlOrPath: string): string {
  const withoutScheme = urlOrPath.includes("://")
    ? new URL(urlOrPath).pathname
    : urlOrPath.split("?", 1)[0];
  return withoutScheme.startsWith("/search")
    ? withoutScheme.slice(7)
    : withoutScheme.startsWith("/algo")
    ? withoutScheme.slice(5)
    : withoutScheme;
}

export async function cosyRequest(
  account: AccountData,
  endpoint: Endpoint,
  path: string,
  options: CosyOptions = {},
): Promise<RequestSpec> {
  let url = joinEndpoint(endpoint, path);
  let encodedBody = "";
  if (options.body !== undefined) {
    encodedBody = qoderEncode(new TextEncoder().encode(JSON.stringify(options.body)));
    url = appendEncodeParam(url);
  }
  const material = await cosyMaterial(account);
  const requestId = crypto.randomUUID();
  const cosyDate = Math.floor(Date.now() / 1000).toString();
  const payload = bytesToBase64(new TextEncoder().encode(JSON.stringify({
    version: "v1",
    requestId,
    info: material.info,
    cosyVersion: CLI_VERSION,
    ideVersion: "",
  })));
  const signature = md5Hex(
    `${payload}\n${material.key}\n${cosyDate}\n${encodedBody}\n${extractSignPath(url)}`,
  );
  const headers: Record<string, string> = {
    Authorization: `Bearer COSY.${payload}.${signature}`,
    "Cosy-User": account.uid,
    "Cosy-Key": material.key,
    "Cosy-Date": cosyDate,
    "Cosy-Data-Policy": account.dataPolicyAgreed ? "agree" : "disagree",
    "Cosy-Version": CLI_VERSION,
    "Cosy-ClientType": CLIENT_TYPE,
    "Cosy-Business-Product": "cli",
    "Cosy-Business-Type": "agent",
    "Cosy-Scene": "assistant",
    "Cosy-MachineId": account.machineId,
    "Cosy-MachineOS": machineOs(),
    "Cosy-MachineToken": account.machineId,
    "Cosy-MachineType": CLIENT_TYPE,
    "Login-Version": "v2",
    "X-Qoder-Region": endpoint.regionHeader,
    "User-Agent": "Bun/1.4.4",
    ...(options.acceptJson
      ? {
        "Content-Type": "application/json",
        Accept: "application/json",
        "Accept-Encoding": "identity",
        "Cosy-ClientIp": account.machineId,
      }
      : {}),
    ...(account.organizationId ? { "Cosy-Organization-Id": account.organizationId } : {}),
    ...(account.organizationTags.length > 0
      ? { "Cosy-Organization-Tags": account.organizationTags.join(",") }
      : {}),
    ...options.headers,
  };
  return {
    url,
    init: {
      method: options.method ?? (options.body === undefined ? "GET" : "POST"),
      headers,
      ...(options.body === undefined ? {} : { body: encodedBody }),
    },
  };
}

const refreshFlights = new Map<string, Promise<AccountData>>();

async function refreshDeviceToken(
  account: AccountData,
  context: PluginContext,
): Promise<AccountData> {
  if (!account.refreshToken) throw new AuthError("Qoder refresh token is missing; sign in again");
  if (account.refreshTokenExpiresAtMs !== null && account.refreshTokenExpiresAtMs <= Date.now()) {
    throw new AuthError("Qoder refresh token expired; sign in again");
  }
  const request = openApiRequest(
    defaultTopology(account.region).openapi,
    "/api/v1/deviceToken/refresh",
    {
      method: "POST",
      body: { refresh_token: account.refreshToken, machine_id: account.machineId },
    },
  );
  const response = await context.network.fetch(request.url, request.init);
  if (response.status === 400 || response.status === 401) {
    throw new AuthError(`Qoder authorization expired; sign in again (${response.body})`);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new HttpError(response.status, response.body);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(response.body);
  } catch {
    throw new Error("Qoder token refresh returned invalid JSON");
  }
  const token = deviceTokenFromPayload(payload);
  if (!token) throw new Error("Qoder token refresh response is missing its device token");
  return withDeviceToken(account, token);
}

function refreshSingleFlight(account: AccountData, context: PluginContext): Promise<AccountData> {
  const key = `${account.region}:${account.uid}:${account.deviceToken}`;
  const existing = refreshFlights.get(key);
  if (existing) return existing;
  const flight = refreshDeviceToken(account, context).finally(() => refreshFlights.delete(key));
  refreshFlights.set(key, flight);
  return flight;
}

export async function ensureFreshAccount(
  account: AccountData,
  context: PluginContext,
): Promise<AccountData> {
  if (account.expiresAtMs === null || account.expiresAtMs - Date.now() >= 300_000) return account;
  try {
    return await refreshSingleFlight(account, context);
  } catch (error) {
    if (!(error instanceof AuthError) && account.expiresAtMs > Date.now()) return account;
    throw error;
  }
}

export type Authenticated<T> = { account: AccountData; response: T };
export type RequestBuilder = (account: AccountData) => Promise<RequestSpec> | RequestSpec;

export async function authenticatedFetch(
  initial: AccountData,
  context: PluginContext,
  build: RequestBuilder,
): Promise<Authenticated<NetworkResponse>> {
  let account = await ensureFreshAccount(initial, context);
  let request = await build(account);
  let response = await context.network.fetch(request.url, request.init);
  if (response.status === 401) {
    account = await refreshSingleFlight(account, context);
    request = await build(account);
    response = await context.network.fetch(request.url, request.init);
  }
  return { account, response };
}

export async function authenticatedStream(
  initial: AccountData,
  context: PluginContext,
  build: RequestBuilder,
): Promise<Authenticated<NetworkEventStream>> {
  let account = await ensureFreshAccount(initial, context);
  let request = await build(account);
  let response = await context.network.stream(request.url, request.init);
  if (response.status === 401) {
    await readLines(response.lines);
    account = await refreshSingleFlight(account, context);
    request = await build(account);
    response = await context.network.stream(request.url, request.init);
  }
  return { account, response };
}

export function requireSuccess(response: NetworkResponse, operation: string): NetworkResponse {
  if (response.status < 200 || response.status >= 300) {
    throw new HttpError(response.status, `${operation}: ${response.body}`);
  }
  return response;
}

export function responseJson(response: NetworkResponse, encoded = false): unknown {
  try {
    const raw = encoded ? decodeOrPassthrough(response.body) : response.body;
    return JSON.parse(raw);
  } catch {
    throw new Error("Qoder returned invalid JSON");
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const SHIFT = [
  7,
  12,
  17,
  22,
  7,
  12,
  17,
  22,
  7,
  12,
  17,
  22,
  7,
  12,
  17,
  22,
  5,
  9,
  14,
  20,
  5,
  9,
  14,
  20,
  5,
  9,
  14,
  20,
  5,
  9,
  14,
  20,
  4,
  11,
  16,
  23,
  4,
  11,
  16,
  23,
  4,
  11,
  16,
  23,
  4,
  11,
  16,
  23,
  6,
  10,
  15,
  21,
  6,
  10,
  15,
  21,
  6,
  10,
  15,
  21,
  6,
  10,
  15,
  21,
];
const TABLE = Array.from(
  { length: 64 },
  (_, index) => Math.floor(Math.abs(Math.sin(index + 1)) * 0x1_0000_0000) >>> 0,
);

function rotateLeft(value: number, count: number): number {
  return (value << count) | (value >>> (32 - count));
}

/** WebCrypto 不提供 MD5;这里仅实现 Qoder Cosy 兼容签名所需的 RFC 1321 算法。 */
export function md5Hex(input: string): string {
  const source = new TextEncoder().encode(input);
  const padded = new Uint8Array(Math.ceil((source.length + 9) / 64) * 64);
  padded.set(source);
  padded[source.length] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLength = source.length * 8;
  view.setUint32(padded.length - 8, bitLength >>> 0, true);
  view.setUint32(padded.length - 4, Math.floor(bitLength / 0x1_0000_0000), true);
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const words = new Uint32Array(16);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index++) {
      words[index] = view.getUint32(offset + index * 4, true);
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let index = 0; index < 64; index++) {
      let f: number;
      let word: number;
      if (index < 16) {
        f = (b & c) | (~b & d);
        word = index;
      } else if (index < 32) {
        f = (d & b) | (~d & c);
        word = (5 * index + 1) % 16;
      } else if (index < 48) {
        f = b ^ c ^ d;
        word = (3 * index + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        word = (7 * index) % 16;
      }
      const previousD = d;
      d = c;
      c = b;
      b = (b + rotateLeft((a + f + TABLE[index] + words[word]) | 0, SHIFT[index])) | 0;
      a = previousD;
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }
  const digest = new Uint8Array(16);
  const output = new DataView(digest.buffer);
  for (const [index, value] of [a0, b0, c0, d0].entries()) output.setUint32(index * 4, value, true);
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
