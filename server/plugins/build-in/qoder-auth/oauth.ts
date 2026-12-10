import type { JsonValue, PluginContext } from "cursor-byok:plugin";
import type { OAuth2AddMethod, OAuth2Begin, OAuth2Poll, ResourceDraft } from "cursor-byok:resource";
import {
  type AccountData,
  accountData,
  CLI_VERSION,
  CLIENT_TYPE,
  credentialDraft,
  decodeOrPassthrough,
  deviceTokenFromPayload,
  encodePathSegment,
  type Region,
  RESOURCE_TYPE,
} from "./account.ts";
import { defaultTopology } from "./endpoint.ts";
import { cosyRequest, errorMessage, openApiRequest } from "./protocol.ts";
import { base64Url, boolean, object, text } from "./shared.ts";

const CLIENT_ID = "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb";
const LOGIN_TIMEOUT_MS = 300_000;

type Session = {
  region: Region;
  machineId: string;
  nonce: string;
  verifier: string;
};

function parseSession(value: JsonValue): Session {
  const session = object(value);
  const region = session?.region === "cn" ? "cn" : "intl";
  const machineId = text(session?.machineId);
  const nonce = text(session?.nonce);
  const verifier = text(session?.verifier);
  if (!machineId || !nonce || !verifier) throw new Error("Qoder OAuth session is invalid");
  return { region, machineId, nonce, verifier };
}

function authorizeUrl(region: Region, machineId: string, challenge: string, nonce: string): string {
  const base = region === "cn" ? "https://qoder.cn" : "https://qoder.com";
  const query = new URLSearchParams({
    sourceType: "CLI",
    challenge,
    challenge_method: "S256",
    nonce,
    machine_id: machineId,
    client_id: CLIENT_ID,
  });
  return `${base}/device/selectAccounts?${query}`;
}

async function begin(region: Region): Promise<OAuth2Begin> {
  const entropy = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64Url(entropy);
  const challenge = base64Url(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ),
  );
  const nonce = crypto.randomUUID();
  const machineId = crypto.randomUUID();
  const session: Session = { region, machineId, nonce, verifier };
  const url = authorizeUrl(region, machineId, challenge, nonce);
  return {
    session: session as unknown as JsonValue,
    userCode: "",
    verificationUrl: url,
    verificationUrlComplete: url,
    expiresAtMs: Date.now() + LOGIN_TIMEOUT_MS,
    pollIntervalMs: 1000,
  };
}

function snapshot(draft: ResourceDraft) {
  return {
    id: "pending",
    type: RESOURCE_TYPE,
    key: draft.key,
    privateData: draft.privateData,
    state: { status: "ready" as const },
  };
}

async function fetchDataPolicy(
  account: AccountData,
  context: PluginContext,
): Promise<boolean | null> {
  try {
    const path = `/algo/api/v2/config/getDataPolicy?requestId=${crypto.randomUUID()}&version=2`;
    const request = await cosyRequest(account, defaultTopology(account.region).center, path, {
      acceptJson: true,
    });
    const response = await context.network.fetch(request.url, request.init);
    if (response.status < 200 || response.status >= 300) return null;
    const body = object(JSON.parse(response.body));
    return boolean(object(body?.data)?.agreed);
  } catch {
    return null;
  }
}

async function finalizeLogin(
  session: Session,
  payload: unknown,
  context: PluginContext,
): Promise<ResourceDraft> {
  const token = deviceTokenFromPayload(payload);
  if (!token) throw new Error("Qoder device authorization did not return a token");
  const body = object(payload);
  const fallbackUid = text(body?.uid ?? body?.user_id ?? body?.userId);
  const topology = defaultTopology(session.region);
  const userRequest = openApiRequest(topology.openapi, "/api/v1/userinfo", {
    token: token.token,
  });
  const userResponse = await context.network.fetch(userRequest.url, userRequest.init);
  if (userResponse.status < 200 || userResponse.status >= 300) {
    throw new Error(
      `Qoder user profile lookup failed (HTTP ${userResponse.status}): ${userResponse.body}`,
    );
  }
  const profile = object(JSON.parse(decodeOrPassthrough(userResponse.body))) ?? {};
  const organization = object(profile.organization);
  const uid = text(profile.id ?? profile.user_id ?? profile.uid) ?? fallbackUid ?? "";
  const organizationId = text(
    profile.orgId ?? profile.organization_id ?? profile.organizationId ?? organization?.org_id ??
      organization?.orgId ?? organization?.id,
  );
  const rawOrganizationTags = profile.organization_tags ?? profile.organizationTags;
  let organizationTags: string[] = Array.isArray(rawOrganizationTags)
    ? rawOrganizationTags.map(text).filter((item): item is string => item !== null)
    : [];

  if (organizationId && organizationTags.length === 0) {
    try {
      const request = openApiRequest(
        topology.openapi,
        `/api/v1/organizations/${encodePathSegment(organizationId)}/tags`,
        { token: token.token },
      );
      const response = await context.network.fetch(request.url, request.init);
      if (response.status >= 200 && response.status < 300) {
        const tags = object(JSON.parse(response.body))?.tags;
        if (Array.isArray(tags)) {
          organizationTags = tags.map(text).filter((item): item is string => item !== null);
        }
      }
    } catch {
      // qoxy 将组织标签视为可选信息，失败不阻断登录。
    }
  }

  const candidate = {
    region: session.region,
    machineId: session.machineId,
    uid,
    organizationId,
    organizationTags,
    dataPolicyAgreed: boolean(profile.data_policy_agreed ?? profile.dataPolicyAgreed) ?? true,
    deviceToken: token.token,
    refreshToken: token.refreshToken,
    expiresAtMs: token.expiresAtMs,
    refreshTokenExpiresAtMs: token.refreshTokenExpiresAtMs,
    displayName: text(profile.email ?? profile.nickname ?? profile.name),
  };
  const provisional = await credentialDraft(candidate);
  const policy = uid ? await fetchDataPolicy(accountData(snapshot(provisional)), context) : null;
  const draft = await credentialDraft({
    ...candidate,
    dataPolicyAgreed: policy ?? candidate.dataPolicyAgreed,
  });

  if (uid) {
    try {
      const request = openApiRequest(topology.openapi, "/api/v3/user/status", {
        token: token.token,
      });
      await context.network.fetch(request.url, request.init);
    } catch {
      // 用户状态补全同样是可选步骤。
    }
  }
  return draft;
}

async function poll(
  sessionValue: JsonValue,
  context: PluginContext,
): Promise<OAuth2Poll> {
  const session = parseSession(sessionValue);
  const path = `/api/v1/deviceToken/poll?nonce=${encodeURIComponent(session.nonce)}&verifier=${
    encodeURIComponent(session.verifier)
  }&challenge_method=S256`;
  const request = openApiRequest(defaultTopology(session.region).openapi, path, {
    headers: { "Cosy-ClientType": CLIENT_TYPE, "Cosy-Version": CLI_VERSION },
  });
  try {
    const response = await context.network.fetch(request.url, request.init);
    if (response.status === 404) return { status: "pending" };
    if (response.status < 200 || response.status >= 300) {
      return {
        status: "failed",
        message: `Qoder device authorization failed (HTTP ${response.status}): ${response.body}`,
      };
    }
    const payload = JSON.parse(response.body) as unknown;
    if (!deviceTokenFromPayload(payload)) return { status: "pending" };
    return {
      status: "completed",
      resources: [await finalizeLogin(session, payload, context)],
    };
  } catch (error) {
    return { status: "failed", message: errorMessage(error) };
  }
}

function method(region: Region): OAuth2AddMethod {
  const china = region === "cn";
  return {
    type: "oauth2.0",
    id: china ? "qoder-cn-device" : "qoder-intl-device",
    displayName: china
      ? { "en-US": "Sign in to Qoder China", "zh-CN": "登录 Qoder 中国版" }
      : { "en-US": "Sign in to Qoder International", "zh-CN": "登录 Qoder 国际版" },
    description: {
      "en-US": "Authorize this device in Qoder, then add the account automatically.",
      "zh-CN": "在 Qoder 页面完成设备授权后，自动添加对应账号。",
    },
    begin: () => begin(region),
    poll,
  };
}

export const qoderIntlOAuth = method("intl");
export const qoderCnOAuth = method("cn");
