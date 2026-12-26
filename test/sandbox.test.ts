import assert from "node:assert/strict";
import { test } from "node:test";
import { openHostClient } from "../src/client/factory.js";
import { HttpHostClient } from "../src/client/host.js";
import { ENSURE_SANDBOX_URL, ensureSandboxSession } from "../src/client/sandbox.js";
import type { AppConfig } from "../src/config.js";

const config: AppConfig = { mock: false, pollIntervalMs: 1000 };
const account = async () => ({ token: "cursor-token" });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function box(portToken: string): Response {
  return json({
    gatewayUrl: "https://box-pod.us1.cursorvm.com",
    gatewayToken: "box-token",
    gatewayPortToken: portToken,
    podId: "pod-1",
  });
}

test("the saved login connects through EnsureSandBox and sends the port token", async () => {
  const seen: Array<{ url: string; port: string | null; auth: string | null }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seen.push({ url, port: headers.get("x-anyrun-port-token"), auth: headers.get("authorization") });
    return url === ENSURE_SANDBOX_URL ? box("port-1") : json({ agents: [{ id: "a", name: "Ada" }] });
  };
  const client = await openHostClient({
    config,
    fetch: fetchImpl,
    loadCursorAccount: account,
    loadDesktop: async () => {
      throw new Error("the descriptor must not be read when the login works");
    },
  });
  assert.equal((await client.listAgents())[0]?.name, "Ada");
  assert.equal(seen[0]?.auth, "Bearer cursor-token");
  assert.equal(seen[1]?.url, "https://box-pod.us1.cursorvm.com/api/listAgents");
  assert.equal(seen[1]?.port, "port-1");
  assert.equal(seen[1]?.auth, "Bearer box-token");
});

test("a read renews the box session once when the route stops being accepted", async () => {
  let boxes = 0;
  const ports: Array<string | null> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    if (String(input) === ENSURE_SANDBOX_URL) return box(`port-${++boxes}`);
    const port = new Headers(init?.headers).get("x-anyrun-port-token");
    ports.push(port);
    return port === "port-1" ? new Response("The request could not be routed", { status: 404 }) : json({ agents: [] });
  };
  const client = await openHostClient({ config, fetch: fetchImpl, loadCursorAccount: account });
  await client.listAgents();
  assert.deepEqual(ports, ["port-1", "port-2"]);
});

test("a rejected login falls back to the desktop descriptor, else reports the login failure", async () => {
  const fetchImpl: typeof fetch = async () => json({}, 401);
  const fallback = await openHostClient({
    config,
    fetch: fetchImpl,
    loadCursorAccount: account,
    loadDesktop: async () => ({ gatewayUrl: "http://127.0.0.1:1340", token: "t", headers: {} }),
  });
  assert.equal(fallback.source, "desktop");
  await assert.rejects(
    openHostClient({ config, fetch: fetchImpl, loadCursorAccount: account, loadDesktop: async () => null }),
    /EnsureSandBox failed: 401/,
  );
});

test("the box token is never sent outside a Cursor box host", async () => {
  for (const gatewayUrl of ["http://x.cursorvm.com", "https://evil.example", "https://cursorvm.com.evil.example"]) {
    await assert.rejects(
      ensureSandboxSession({
        account: { token: "cursor-token" },
        fetch: async () => json({ gatewayUrl, gatewayToken: "box-token" }),
      }),
      /not a Cursor box host/,
    );
  }
});

test("image links outside the gateway are fetched without gateway credentials", async (t) => {
  const seen = new Map<string, string | null>();
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    seen.set(String(input), new Headers(init?.headers).get("authorization"));
    return new Response("img");
  });
  const client = new HttpHostClient({ gatewayUrl: "http://127.0.0.1:1340", token: "box-token" });
  const urls = ["http://127.0.0.1:1340/files/a.png", "https://images.example/b.png"];
  await client.hydrateTranscript(
    "ada",
    urls.map((url, i) => ({ id: `${i}`, role: "assistant", speaker: "Ada", text: "", images: [{ url }] })),
  );
  assert.equal(seen.get(urls[0]!), "Bearer box-token");
  assert.equal(seen.get(urls[1]!), null);
});

test("an unusable login leaves env-token and descriptor sends on the gateway", async () => {
  const urls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    urls.push(String(input));
    return String(input) === ENSURE_SANDBOX_URL ? json({}, 401) : json({ accepted: true });
  };
  const desktop = async () => ({ gatewayUrl: "http://127.0.0.1:1340", token: "t", headers: {} });
  const unreadable = async (): Promise<never> => {
    throw new Error("keychain denied");
  };
  for (const client of [
    await openHostClient({ config, token: "env", fetch: fetchImpl, loadCursorAccount: unreadable }),
    await openHostClient({ config, fetch: fetchImpl, loadCursorAccount: account, loadDesktop: desktop }),
  ]) {
    urls.length = 0;
    await client.sendPrompt({ agentId: "ada", prompt: "hi", wait: false });
    assert.deepEqual(urls, ["http://127.0.0.1:1340/api/sendPrompt"]);
  }
});

test("gateway requests refuse redirects and a bad sandbox reply is not quoted", async () => {
  let redirect: string | undefined;
  const client = new HttpHostClient({
    gatewayUrl: "http://127.0.0.1:1340",
    token: "t",
    fetch: async (_input, init) => {
      redirect = init?.redirect;
      return json({ agents: [] });
    },
  });
  await client.listAgents();
  assert.equal(redirect, "error");
  await assert.rejects(
    ensureSandboxSession({ account: { token: "c" }, fetch: async () => new Response("SECRET{") }),
    (err: Error) => !err.message.includes("SECRET"),
  );
});

test("a rejected login on an env-token session sends through the gateway", async () => {
  const urls: string[] = [];
  let gatewayStatus = 200;
  const client = await openHostClient({
    config,
    token: "env",
    loadCursorAccount: account,
    fetch: async (input) => {
      urls.push(String(input));
      return String(input).includes("SendGrokBotUserMessage") ? json({}, 401) : json({ accepted: true }, gatewayStatus);
    },
  });
  await client.sendPrompt({ agentId: "ada", prompt: "hi", wait: false });
  assert.equal(urls.at(-1), "http://127.0.0.1:1340/api/sendPrompt");
  gatewayStatus = 502;
  await assert.rejects(client.sendPrompt({ agentId: "ada", prompt: "hi", wait: false }), /SendGrokBotUserMessage failed: 401/);
});
