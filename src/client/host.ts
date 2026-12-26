import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { redact } from "../redact.js";
import { fetchBytesWithHeaders, hydrateTurnImages } from "./attachments.js";
import {
  answerViaBackend,
  reactViaBackend,
  sendViaBackend,
  type BackendCall,
} from "./backendSend.js";
import { isNotFoundError, mapHostError } from "./errors.js";
import { GatewayHttpError, gatewayPost, trimGatewayUrl, type GatewaySession } from "./http.js";
import { rosterCacheKey } from "./rosterCache.js";
import {
  asAgentRow,
  assistantCount,
  enrichRoster,
  lastAssistantText,
  turnsFromHostTranscript,
  unwrapAgentList,
} from "./transcript.js";
import {
  DEFAULT_TRANSCRIPT_LIMIT,
  HostClientError,
  type Agent,
  type ChatTurn,
  type GetTranscriptOptions,
  type HostClient,
  type HostSource,
  type CursorAccount,
  type SendPromptInput,
  type SendResult,
} from "./types.js";

export type HttpHostOptions = GatewaySession & {
  source?: HostSource;
  fetch?: typeof fetch;
  cursorAccount?: () => Promise<CursorAccount | null>;
  clientVersion?: () => string | undefined;
  /** This session can send by itself, so try it when the backend rejects the login. */
  gatewaySendFallback?: boolean;
  /** Get a fresh box session when this one stops being accepted. */
  renew?: () => Promise<GatewaySession>;
  cacheId?: string;
};

const READ_METHODS = new Set(["listAgents", "getAgentTranscriptTail", "readAttachmentImage"]);

function isStaleSession(err: unknown): boolean {
  if (!(err instanceof GatewayHttpError)) return false;
  if (err.status === 401 || err.status === 417) return true;
  return err.status === 404 && /could not be routed/i.test(err.message);
}

// URL.parse needs Node 22.1; canParse works on every 22.
function sameOrigin(a: string, b: string): boolean {
  return URL.canParse(a) && URL.canParse(b) && new URL(a).origin === new URL(b).origin;
}

function sessionSecrets(session: GatewaySession): string[] {
  const values = [session.token];
  for (const value of Object.values(session.headers ?? {})) {
    if (value) values.push(value);
  }
  return values;
}

function mapSessionError(err: unknown, session: GatewaySession, extraSecrets: string[] = []): HostClientError {
  const mapped = mapHostError(err, session.token);
  let message = mapped.message;
  for (const secret of [...sessionSecrets(session), ...extraSecrets]) {
    if (secret) message = redact(message, secret);
  }
  if (message === mapped.message) return mapped;
  return new HostClientError(mapped.kind, message, mapped.status != null ? { status: mapped.status } : undefined);
}

/**
 * Host client over our POST helper. Used for env URL+token and the desktop session.
 * Connectivity is listAgents — there is no health probe.
 */
export class HttpHostClient implements HostClient {
  readonly source: HostSource;
  readonly rosterCacheKey: string;
  #session: GatewaySession;
  readonly #renew?: () => Promise<GatewaySession>;
  readonly #fetch?: typeof fetch;
  readonly #cursorAccount?: () => Promise<CursorAccount | null>;
  readonly #clientVersion?: () => string | undefined;
  readonly #gatewaySendFallback: boolean;
  readonly #machineId = randomUUID();
  /** Coalesce concurrent listAgents calls — the gateway is slow and callers overlap. */
  #listAgentsInflight: Promise<Agent[]> | null = null;

  constructor(options: HttpHostOptions) {
    this.source = options.source ?? "gateway";
    const gatewayUrl = trimGatewayUrl(options.gatewayUrl);
    this.#session = {
      gatewayUrl,
      token: options.token,
      headers: options.headers ?? {},
    };
    const credentialId = createHash("sha256")
      .update(options.cacheId ?? options.token)
      .digest("hex")
      .slice(0, 16);
    this.#renew = options.renew;
    this.rosterCacheKey = rosterCacheKey(gatewayUrl, credentialId);
    this.#fetch = options.fetch;
    this.#cursorAccount = options.cursorAccount;
    this.#clientVersion = options.clientVersion;
    this.#gatewaySendFallback = options.gatewaySendFallback === true;
  }

  #fetchImpl(): typeof fetch {
    return this.#fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  async #call(method: string, body: unknown = {}, signal?: AbortSignal): Promise<unknown> {
    const session = this.#session;
    try {
      return await gatewayPost(session, method, body, this.#fetchImpl(), signal);
    } catch (err) {
      // Only reads are replayed. A box that was parked or moved rejects the old route.
      if (!this.#renew || !READ_METHODS.has(method) || !isStaleSession(err)) throw err;
      if (this.#session === session) await this.#renewSession(this.#renew);
      return gatewayPost(this.#session, method, body, this.#fetchImpl(), signal);
    }
  }

  #renewing: Promise<void> | null = null;

  #renewSession(renew: () => Promise<GatewaySession>): Promise<void> {
    this.#renewing ??= renew()
      .then((next) => {
        this.#session = {
          gatewayUrl: trimGatewayUrl(next.gatewayUrl),
          token: next.token,
          headers: next.headers ?? {},
        };
      })
      .finally(() => {
        this.#renewing = null;
      });
    return this.#renewing;
  }

  async listAgents(): Promise<Agent[]> {
    if (this.#listAgentsInflight) return this.#listAgentsInflight;
    this.#listAgentsInflight = this.#fetchAgents().finally(() => {
      this.#listAgentsInflight = null;
    });
    return this.#listAgentsInflight;
  }

  async #fetchAgents(): Promise<Agent[]> {
    try {
      const data = await this.#call("listAgents", {});
      const agents: Agent[] = [];
      for (const row of unwrapAgentList(data)) {
        const agent = asAgentRow(row);
        if (agent) agents.push(agent);
      }
      return enrichRoster(agents);
    } catch (err) {
      throw mapSessionError(err, this.#session);
    }
  }

  async getTranscript(
    agentId: string,
    limit = DEFAULT_TRANSCRIPT_LIMIT,
    options: GetTranscriptOptions = {},
  ): Promise<ChatTurn[]> {
    try {
      const payload = await this.#call("getAgentTranscriptTail", { id: agentId, limit });
      const turns = turnsFromHostTranscript(payload);
      if (options.hydrate === false) return turns;
      return await this.hydrateTranscript(agentId, turns);
    } catch (err) {
      throw mapSessionError(err, this.#session);
    }
  }

  async hydrateTranscript(agentId: string, turns: ChatTurn[]): Promise<ChatTurn[]> {
    try {
      return await hydrateTurnImages(agentId, turns, {
        call: (method, body) => this.#call(method, body),
        fetchUrl: (url) =>
          // A transcript can link anywhere. Credentials go only to the gateway.
          fetchBytesWithHeaders(
            url,
            sameOrigin(url, this.#session.gatewayUrl)
              ? { authorization: `Bearer ${this.#session.token}`, ...this.#session.headers }
              : {},
          ),
      });
    } catch (err) {
      throw mapSessionError(err, this.#session);
    }
  }

  async sendPrompt(input: SendPromptInput): Promise<SendResult> {
    const wait = input.wait !== false;
    const startedAt = Date.now();
    let beforeCount = 0;
    let beforeReply: string | undefined;
    let beforeIds = new Set<string>();
    let interruptIssued = false;
    const maybeInterrupt = async (): Promise<void> => {
      if (interruptIssued) return;
      interruptIssued = true;
      await this.interrupt(input.agentId).catch(() => undefined);
    };
    const onAbort = (): void => {
      void maybeInterrupt();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    let cursorSecrets: string[] = [];
    try {
      if (wait) {
        const prior = await this.getTranscript(input.agentId, DEFAULT_TRANSCRIPT_LIMIT, {
          hydrate: false,
        });
        beforeCount = assistantCount(prior);
        beforeReply = lastAssistantText(prior);
        beforeIds = new Set(prior.flatMap((turn) => turn.entryId ?? []));
        if (input.signal?.aborted) {
          await maybeInterrupt();
          return { accepted: true, status: "cancelled", elapsedMs: Date.now() - startedAt };
        }
      }
      const clientNonce = randomUUID();
      const account = this.#cursorAccount ? await this.#cursorAccount() : null;
      if (account) {
        cursorSecrets = [account.token];
      }
      const clientVersion = this.#clientVersion?.();
      const viaGateway = (): Promise<unknown> =>
        this.#call("sendPrompt", { agentId: input.agentId, prompt: input.prompt, clientNonce }, input.signal);
      const sent = account
        ? await sendViaBackend({
            agentId: input.agentId,
            prompt: input.prompt,
            clientNonce,
            machineId: this.#machineId,
            account,
            ...(clientVersion ? { clientVersion } : {}),
            fetch: this.#fetchImpl(),
            ...(input.signal ? { signal: input.signal } : {}),
          }).catch(async (err: unknown) => {
            // A 401 means nothing was delivered, so sending again cannot duplicate.
            if (!this.#gatewaySendFallback || !(err instanceof GatewayHttpError) || err.status !== 401) throw err;
            return viaGateway().catch(() => {
              throw err;
            });
          })
        : await viaGateway();
      const accepted =
        sent != null && typeof sent === "object" && "accepted" in sent
          ? (sent as { accepted?: boolean }).accepted !== false
          : true;

      if (!wait) {
        return { accepted, status: "idle", elapsedMs: Date.now() - startedAt };
      }

      if (input.signal?.aborted) {
        await maybeInterrupt();
        return { accepted: true, status: "cancelled", elapsedMs: Date.now() - startedAt };
      }

      const reply = await this.#waitForReply(input, { count: beforeCount, reply: beforeReply, ids: beforeIds }, maybeInterrupt);
      if (reply.status === "cancelled") {
        return { accepted: true, status: "cancelled", elapsedMs: Date.now() - startedAt };
      }
      return {
        accepted,
        status: reply.status,
        ...(reply.text ? { reply: reply.text } : {}),
        elapsedMs: Date.now() - startedAt,
      };
    } catch (err) {
      if (input.signal?.aborted) {
        await maybeInterrupt();
        return { accepted: true, status: "cancelled", elapsedMs: Date.now() - startedAt };
      }
      throw mapSessionError(err, this.#session, cursorSecrets);
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  answerQuestion(agentId: string, entryId: string, value: string): Promise<void> {
    return this.#act(
      (call) => answerViaBackend({ ...call, agentId, entryId, value }),
      "respondToWidget",
      { agentId, entryId, value },
    );
  }

  react(agentId: string, entryId: string, emoji: string): Promise<void> {
    return this.#act(
      (call) => reactViaBackend({ ...call, agentId, entryId, emoji }),
      "reactToMessage",
      { agentId, entryId, emoji },
    );
  }

  /** A write on the user's behalf: the backend with a login, else the gateway. */
  async #act(
    viaBackend: (call: BackendCall) => Promise<void>,
    method: string,
    body: unknown,
  ): Promise<void> {
    let secrets: string[] = [];
    try {
      const account = this.#cursorAccount ? await this.#cursorAccount() : null;
      if (!account) {
        await this.#call(method, body, AbortSignal.timeout(30_000));
        return;
      }
      secrets = [account.token];
      const clientVersion = this.#clientVersion?.();
      await viaBackend({
        account,
        fetch: this.#fetchImpl(),
        // Typing is locked while this runs, so a stalled request must end by itself.
        signal: AbortSignal.timeout(30_000),
        ...(clientVersion ? { clientVersion } : {}),
      });
    } catch (err) {
      throw mapSessionError(err, this.#session, secrets);
    }
  }

  async interrupt(agentId: string): Promise<{ hadActiveRun: boolean }> {
    try {
      const result = (await this.#call("interruptAgentRun", { id: agentId })) as {
        hadActiveRun?: boolean;
      };
      return { hadActiveRun: result?.hadActiveRun === true };
    } catch (err) {
      if (isNotFoundError(err)) return { hadActiveRun: false };
      throw mapSessionError(err, this.#session);
    }
  }

  async #waitForReply(
    input: SendPromptInput,
    before: { count: number; reply: string | undefined; ids: Set<string> },
    maybeInterrupt: () => Promise<void>,
  ): Promise<{ status: SendResult["status"]; text?: string }> {
    const timeoutMs = input.timeoutMs;
    const startedAt = Date.now();
    const cancel = async (): Promise<{ status: "cancelled" }> => {
      await maybeInterrupt();
      return { status: "cancelled" };
    };
    while (true) {
      if (input.signal?.aborted) return cancel();
      const turns = await this.getTranscript(input.agentId, DEFAULT_TRANSCRIPT_LIMIT, {
        hydrate: false,
      });
      const count = assistantCount(turns);
      const text = lastAssistantText(turns);
      // A full window keeps the count level, so a card-only reply shows only as a new id.
      const added = turns.some(
        (turn) => turn.role === "assistant" && turn.entryId != null && !before.ids.has(turn.entryId),
      );
      if (added || count > before.count || (text != null && text !== before.reply)) {
        return { status: "idle", ...(text ? { text } : {}) };
      }
      if (timeoutMs != null && Date.now() - startedAt >= timeoutMs) {
        return { status: "timeout", ...(text ? { text } : {}) };
      }
      try {
        await delay(250, undefined, { signal: input.signal });
      } catch {
        return cancel();
      }
    }
  }
}
