import { defaultLocalGatewayUrl, type AppConfig } from "../config.js";
import { mapHostError, MISSING_AUTH_MESSAGE } from "./errors.js";
import { HttpHostClient } from "./host.js";
import { MockHostClient, type MockHostOptions } from "./mock.js";
import { ensureSandboxSession, type SandboxSession } from "./sandbox.js";
import { loadDesktopSession, type DesktopSession } from "./session.js";
import { HostClientError, type CursorAccount, type HostClient } from "./types.js";

export type OpenClientOptions = {
  config: AppConfig;
  token?: string;
  env?: NodeJS.ProcessEnv;
  mock?: boolean;
  mockOptions?: MockHostOptions;
  fetch?: typeof fetch;
  loadDesktop?: () => Promise<DesktopSession | null>;
  loadCursorAccount?: () => Promise<CursorAccount | null>;
  readClientVersion?: () => string | undefined;
};

/**
 * Prefer env token (optional URL, else localhost). Else the Grok Bot app's saved
 * Cursor login, else the older macOS desktop descriptor. A URL without a token
 * does not block either fallback.
 * Mock stays `--mock`.
 */
export async function openHostClient(options: OpenClientOptions): Promise<HostClient> {
  if (options.mock || options.config.mock) {
    return new MockHostClient(options.mockOptions);
  }

  const env = options.env ?? process.env;
  const token = options.token;
  const gatewayUrl = options.config.gatewayUrl;

  if (token) {
    return new HttpHostClient({
      gatewayUrl: gatewayUrl ?? defaultLocalGatewayUrl(env),
      token,
      source: "gateway",
      fetch: options.fetch,
      ...optionalSendOptions(options),
    });
  }

  // The saved login comes first: current app versions write no descriptor, and
  // one left behind by an older version points at a box route that is gone.
  let loginError: unknown;
  try {
    const signedIn = await signedInSession(options);
    if (signedIn) {
      return new HttpHostClient({
        ...signedIn,
        source: "desktop",
        fetch: options.fetch,
        renew: async () => {
          const next = await signedInSession(options);
          if (!next) throw new HostClientError("missing-auth", MISSING_AUTH_MESSAGE);
          return next;
        },
        ...cursorSendOptions(options),
      });
    }
  } catch (err) {
    loginError = err;
  }

  const loadDesktop = options.loadDesktop ?? loadDesktopSession;
  const desktop = await loadDesktop();
  if (desktop) {
    return new HttpHostClient({
      gatewayUrl: desktop.gatewayUrl,
      token: desktop.token,
      headers: desktop.headers,
      source: "desktop",
      fetch: options.fetch,
      // A login that could not connect must not take over sends either.
      ...(loginError ? {} : optionalSendOptions(options)),
    });
  }

  if (loginError) {
    const mapped = mapHostError(loginError);
    if (/no saved Cursor login/.test(mapped.message)) throw new HostClientError("missing-auth", MISSING_AUTH_MESSAGE);
    throw mapped;
  }
  throw new HostClientError("missing-auth", MISSING_AUTH_MESSAGE);
}

async function signedInSession(options: OpenClientOptions): Promise<SandboxSession | null> {
  const account = await options.loadCursorAccount?.();
  if (!account) return null;
  const clientVersion = options.readClientVersion?.();
  return ensureSandboxSession({
    account,
    ...(clientVersion ? { clientVersion } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
}

/** For sessions that work without the login: an unreadable one keeps the gateway send. */
function optionalSendOptions(
  options: OpenClientOptions,
): ReturnType<typeof cursorSendOptions> & { gatewaySendFallback: true } {
  const load = options.loadCursorAccount;
  return {
    ...cursorSendOptions({
      ...options,
      ...(load ? { loadCursorAccount: () => load().catch(() => null) } : {}),
    }),
    gatewaySendFallback: true,
  };
}

function cursorSendOptions(options: OpenClientOptions): {
  cursorAccount?: () => Promise<CursorAccount | null>;
  clientVersion?: () => string | undefined;
} {
  return {
    ...(options.loadCursorAccount ? { cursorAccount: options.loadCursorAccount } : {}),
    ...(options.readClientVersion ? { clientVersion: options.readClientVersion } : {}),
  };
}
