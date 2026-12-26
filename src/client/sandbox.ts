import { randomUUID } from "node:crypto";
import { DEFAULT_BACKEND_CLIENT_VERSION } from "./backendSend.js";
import { GatewayHttpError, trimGatewayUrl, type GatewaySession } from "./http.js";
import type { CursorAccount } from "./types.js";

export const ENSURE_SANDBOX_URL = "https://api2.cursor.sh/aiserver.v1.GrokBotService/EnsureSandBox";

export type SandboxSession = GatewaySession & {
  /** Stable across token rotation, so the roster cache survives a restart. */
  cacheId?: string;
};

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The box token is only ever sent to a Cursor box host over https. */
function boxUrl(raw: string): string {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || !url.hostname.endsWith(".cursorvm.com")) {
    throw new Error("EnsureSandBox returned a gateway URL that is not a Cursor box host.");
  }
  return trimGatewayUrl(url.href);
}

/** Ask the Cursor backend for this account's box, the way the desktop app does. */
export async function ensureSandboxSession(input: {
  account: CursorAccount;
  clientVersion?: string;
  fetch?: typeof fetch;
}): Promise<SandboxSession> {
  const fetchImpl = input.fetch ?? globalThis.fetch;
  const res = await fetchImpl(ENSURE_SANDBOX_URL, {
    method: "POST",
    redirect: "error",
    headers: {
      "content-type": "application/json",
      "connect-protocol-version": "1",
      authorization: `Bearer ${input.account.token}`,
      "x-cursor-client-type": "sand",
      "x-cursor-client-version": input.clientVersion?.trim() || DEFAULT_BACKEND_CLIENT_VERSION,
      "x-sand-box-namespace": "prod",
      "x-request-id": randomUUID(),
      ...(input.account.teamId ? { "x-cursor-team-id": input.account.teamId } : {}),
    },
    body: "{}",
  });
  if (!res.ok) {
    throw new GatewayHttpError(`EnsureSandBox failed: ${res.status}. Open Grok Bot to refresh its login.`, {
      status: res.status,
      method: "EnsureSandBox",
    });
  }
  // A parse error would quote the body, which holds tokens.
  const body = (await res.json().catch(() => {
    throw new Error("EnsureSandBox returned an unreadable response.");
  })) as Record<string, unknown>;
  const token = text(body.gatewayToken);
  if (!token) throw new Error("EnsureSandBox returned no gateway token.");
  const headers: Record<string, string> = {};
  // Without the port token the box load balancer answers 404 "could not be routed".
  if (text(body.gatewayPortToken)) headers["x-anyrun-port-token"] = text(body.gatewayPortToken);
  if (text(body.networkToken)) headers["x-anyrun-network-token"] = text(body.networkToken);
  const podId = text(body.podId);
  return {
    gatewayUrl: boxUrl(text(body.gatewayUrl)),
    token,
    headers,
    ...(podId ? { cacheId: podId } : {}),
  };
}
