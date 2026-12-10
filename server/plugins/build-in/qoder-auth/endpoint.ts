import type { PluginContext } from "cursor-byok:plugin";
import {
  type AccountData,
  CLI_VERSION,
  CLIENT_TYPE,
  decodeOrPassthrough,
  type Region,
} from "./account.ts";
import { number, object, text } from "./shared.ts";

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const ENTERPRISE_ENDPOINTS_PATH = "/jarv/api/v1/endpoints/enterprise/encoded";
const PUBLIC_ENDPOINTS_PATH = "/jarv/api/v1/endpoints/public/encoded";
const ALLOWED_ENDPOINT_HOSTS = new Set([
  "api.qoder.sh",
  "global.qoder.com.cn",
  "gateway.qoder.com.cn",
]);

export type Endpoint = {
  url: string;
  regionHeader: string;
};

export type Topology = {
  infer: Endpoint;
  center: Endpoint;
  openapi: Endpoint;
  fastMode: Endpoint;
};

type CacheEntry = { topology: Topology; refreshedAtMs: number };
const cache = new Map<string, CacheEntry>();

function endpoint(url: string, regionHeader: string): Endpoint {
  return { url: url.replace(/\/+$/, ""), regionHeader };
}

export function defaultTopology(region: Region): Topology {
  return region === "cn"
    ? {
      openapi: endpoint("https://gateway.qoder.com.cn", "1"),
      center: endpoint("https://gateway.qoder.com.cn", "1"),
      infer: endpoint("https://gateway.qoder.com.cn", "1"),
      fastMode: endpoint("https://gateway.qoder.com.cn", "1"),
    }
    : {
      openapi: endpoint("https://api.qoder.sh", "2"),
      center: endpoint("https://api.qoder.sh", "2"),
      infer: endpoint("https://api.qoder.sh", "3"),
      fastMode: endpoint("https://global.qoder.com.cn", "6"),
    };
}

export function joinEndpoint(base: Endpoint, path: string): string {
  return `${base.url}/${path.replace(/^\/+/, "")}`;
}

function publicNode(value: unknown, fallback: Endpoint): Endpoint | null {
  const node = object(value);
  if (!node) return null;
  const kind = text(node.type);
  if (kind && kind.toLowerCase() !== "public") return null;
  const url = text(node.url);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !ALLOWED_ENDPOINT_HOSTS.has(parsed.hostname)) return null;
  } catch {
    return null;
  }
  const regionHeader = text(node.region) ?? number(node.region)?.toString() ??
    fallback.regionHeader;
  return endpoint(url, regionHeader);
}

function applyNodes(target: Endpoint, value: unknown): Endpoint {
  if (!Array.isArray(value)) return target;
  for (const raw of value) {
    const selected = publicNode(raw, target);
    if (selected) return selected;
  }
  return target;
}

export function parseTopology(payload: unknown, region: Region): Topology {
  const root = object(payload);
  const nested = object(root?.data);
  const source = root && ["openapiNodes", "centerNodes", "inferNodes", "fastMode"].some(
      (key) => Array.isArray(root[key]) && root[key].length > 0,
    )
    ? root
    : nested;
  if (!source) throw new Error("Qoder endpoint discovery returned no nodes");
  const fallback = defaultTopology(region);
  const result: Topology = {
    openapi: applyNodes(fallback.openapi, source.openapiNodes),
    center: applyNodes(fallback.center, source.centerNodes),
    infer: applyNodes(fallback.infer, source.inferNodes),
    fastMode: applyNodes(fallback.fastMode, source.fastMode),
  };
  if (
    result.openapi === fallback.openapi && result.center === fallback.center &&
    result.infer === fallback.infer && result.fastMode === fallback.fastMode
  ) {
    throw new Error("Qoder endpoint discovery returned no usable public nodes");
  }
  return result;
}

async function fetchTopology(
  account: AccountData,
  context: PluginContext,
  path: string,
  authenticated: boolean,
): Promise<Topology> {
  const base = defaultTopology(account.region).center;
  const headers: Record<string, string> = {
    "Cosy-ClientType": CLIENT_TYPE,
    "Cosy-MachineOS": machineOs(),
    "Cosy-Version": CLI_VERSION,
    "X-Qoder-Region": base.regionHeader,
    "User-Agent": "Bun/1.4.4",
  };
  if (authenticated && account.deviceToken && account.uid) {
    headers.Authorization = `Bearer ${account.deviceToken}`;
    headers["x-gw-user-id"] = account.uid;
  }
  const response = await context.network.fetch(joinEndpoint(base, path), { headers });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Qoder endpoint discovery failed (HTTP ${response.status})`);
  }
  return parseTopology(JSON.parse(decodeOrPassthrough(response.body)), account.region);
}

export function machineOs(): string {
  const architecture = Deno.build.arch === "aarch64" ? "aarch64" : "x86_64";
  const os = Deno.build.os === "darwin"
    ? "darwin"
    : Deno.build.os === "windows"
    ? "win32"
    : "linux";
  return `${architecture}_${os}`;
}

export async function resolveTopology(
  account: AccountData,
  context: PluginContext,
): Promise<Topology> {
  const key = `${account.region}:${account.uid}`;
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && now - cached.refreshedAtMs < REFRESH_INTERVAL_MS) return cached.topology;
  let topology = cached?.topology ?? defaultTopology(account.region);
  try {
    if (account.deviceToken && account.uid) {
      try {
        topology = await fetchTopology(account, context, ENTERPRISE_ENDPOINTS_PATH, true);
      } catch {
        topology = await fetchTopology(account, context, PUBLIC_ENDPOINTS_PATH, false);
      }
    } else {
      topology = await fetchTopology(account, context, PUBLIC_ENDPOINTS_PATH, false);
    }
  } catch {
    // qoxy 同样在上游发现失败时保留旧拓扑或默认拓扑。
  }
  cache.set(key, { topology, refreshedAtMs: now });
  return topology;
}
