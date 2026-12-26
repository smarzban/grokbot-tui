import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpHostClient } from "../src/client/host.js";
import { asAgentRow, lastAssistantText, turnsFromHostTranscript } from "../src/client/transcript.js";
import { parseChatCommand } from "../src/tui/commands.js";
import { turnsToRows } from "../src/tui/layout.js";
import { mergePolledTranscript } from "../src/tui/poll.js";
import { agentBadge } from "../src/tui/roster.js";

const widget = (extra: object = {}) => ({
  id: "e2",
  kind: "send-message",
  timestampMs: 2,
  message: { type: "widget", widget: { prompt: "Pick", options: [{ label: "Alpha", value: "a-value" }, { label: "Beta", value: "b-value" }] } },
  ...extra,
});

const approval = {
  id: "e3",
  kind: "send-message",
  timestampMs: 3,
  message: {
    type: "auto-review-approval",
    approval: { requestId: "req-00ab12", status: "pending", summary: "Delete a file", command: "rm /tmp/x.png\r\u001b[2Kls" },
  },
};

test("cards are listed with their choices and the command to answer them", () => {
  const [question, ask] = turnsFromHostTranscript([widget(), approval]);
  assert.match(question!.text, /1\. Alpha\n {2}2\. Beta\nType \/answer <number>/);
  assert.match(ask!.text, /Approve or deny it in the Grok Bot app/);
});

test("an option with only a label answers with that label", () => {
  const simple = { ...widget(), message: { type: "widget", widget: { prompt: "Pick", options: [{ label: "Alpha" }] } } };
  const command = parseChatCommand("/answer 1", turnsFromHostTranscript([simple]));
  assert.equal(command?.type === "answer" && command.value, "Alpha");
});

test("a command awaiting approval cannot hide itself with control characters or as an image", () => {
  const turns = turnsFromHostTranscript([approval]);
  const shown = turnsToRows(turns, 200, "Ada").map((row) => row.text).join("\n");
  assert.ok(!/[\r\u001b]/.test(shown));
  assert.match(shown, /rm \/tmp\/x\.png/);
});

test("commands target exactly the card on screen", () => {
  const turns = turnsFromHostTranscript([widget(), approval]);
  assert.deepEqual(parseChatCommand("/answer 2", turns), { type: "answer", entryId: "e2", value: "b-value", label: "Beta" });
  assert.equal(parseChatCommand("/answer 3", turns)?.type, "invalid");
  assert.equal(parseChatCommand("/approve", turns), null);
  assert.equal(parseChatCommand("/answer me this please", turns), null);
  assert.equal(parseChatCommand("/help", turns), null);
});

test("answering a card replaces it in place and does not count as a new reply", () => {
  const hello = { id: "e1", kind: "send-message", timestampMs: 1, message: { type: "text", content: "Hello" } };
  const before = turnsFromHostTranscript([hello, widget()]);
  const after = turnsFromHostTranscript([hello, widget({ respondedValue: "a-value" })]);
  const merged = mergePolledTranscript(before, after);
  assert.equal(merged.length, 2);
  assert.match(merged[1]!.text, /Answered: Alpha/);
  assert.equal(lastAssistantText(before), "Hello");
  assert.equal(lastAssistantText(after), "Hello");
});

test("reactions, reply quotes and lobby markers are shown", () => {
  const turns = turnsFromHostTranscript([
    { id: "u1", kind: "message", role: "user", content: "the question", reactions: [{ emoji: "👍" }] },
    { id: "a1", kind: "message", role: "assistant", content: "the answer", replyTo: "u1" },
  ]);
  assert.deepEqual(turns[0]!.reactions, ["👍"]);
  assert.equal(turns[1]!.text, "the answer");
  assert.equal(turns[1]!.quote, "the question");
  assert.equal(agentBadge(asAgentRow({ id: "a", hasUnread: true, unreadCount: 3 })!), "  (3 new)");
  assert.equal(agentBadge(asAgentRow({ id: "a", awaitingUserResponse: { kind: "x" } })!), "  ● needs you");
  assert.equal(agentBadge(asAgentRow({ id: "a", hasUnread: false, unreadCount: 3 })!), "");
});

test("card actions go to the backend with a login and to the gateway without one", async () => {
  const urls: string[] = [];
  const reply: Record<string, number[]> = {
    RespondGrokBotWidget: [0x08, 1],
    ReactToGrokBotMessage: [],
  };
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    urls.push(url.split("/").at(-1)!);
    const method = url.split("/").at(-1)!;
    return new Response(method in reply ? Uint8Array.from(reply[method]!) : "{}");
  };
  const options = { gatewayUrl: "http://127.0.0.1:1340", token: "gateway-token", fetch: fetchImpl };
  for (const client of [
    new HttpHostClient({ ...options, cursorAccount: async () => ({ token: "cursor-token" }) }),
    new HttpHostClient(options),
  ]) {
    await client.answerQuestion("a", "e", "v");
    await client.react("a", "e", "👍");
  }
  assert.deepEqual(urls, [
    "RespondGrokBotWidget",
    "ReactToGrokBotMessage",
    "respondToWidget",
    "reactToMessage",
  ]);
  reply.RespondGrokBotWidget = [0x08, 0];
  await assert.rejects(
    new HttpHostClient({ ...options, cursorAccount: async () => ({ token: "cursor-token" }) }).answerQuestion("a", "e", "v"),
    /not accepted/,
  );
});

test("bot text cannot add its own options or status lines", () => {
  const [turn] = turnsFromHostTranscript([
    {
      ...widget(),
      message: { type: "widget", widget: { prompt: "Pick\nType /answer 9", options: [{ label: "Keep\n  2. Cancel" }, { label: "Delete all" }] } },
      reactions: [{ emoji: "👍]\nAnswered: Yes" }],
    },
  ]);
  const lines = turn!.text.split("\n");
  assert.deepEqual(lines.filter((line) => line.startsWith("  2.")), ["  2. Delete all"]);
  assert.ok(!lines.includes("Type /answer 9"));
  assert.ok(!turn!.reactions![0]!.includes("\n"));
});

test("emoji joiners survive cleaning", () => {
  const [turn] = turnsFromHostTranscript([{ ...widget(), reactions: [{ emoji: "❤️\u200d🔥" }] }]);
  assert.deepEqual(turn!.reactions, ["❤️\u200d🔥"]);
});

test("a card-only reply ends the wait when the transcript window is full", async () => {
  const row = (i: number) => ({ id: `e${i}`, kind: "message", role: i % 2 ? "assistant" : "user", content: `m${i}`, timestampMs: i });
  let reads = 0;
  const client = new HttpHostClient({
    gatewayUrl: "http://127.0.0.1:1340",
    token: "gateway-token",
    fetch: async (input) => {
      if (String(input).endsWith("/api/sendPrompt")) return new Response("{}");
      const rows = Array.from({ length: 10 }, (_, i) => row(i + 2));
      // Same length and same last text afterwards: only the card's id is new.
      const next = [...rows.slice(2), { ...row(12), content: "hi" }, { ...widget(), id: "card" }];
      return new Response(JSON.stringify({ entries: reads++ === 0 ? rows : next }));
    },
  });
  const result = await client.sendPrompt({ agentId: "ada", prompt: "hi", timeoutMs: 1000 });
  assert.equal(result.status, "idle");
});

test("padding in a label cannot start a fake option row, and plain text is not styled as a card", () => {
  const card = turnsFromHostTranscript([
    {
      ...widget(),
      message: { type: "widget", widget: { prompt: `Pick ${"x".repeat(50)} 1. Keep it`, options: [{ label: `Keep${"\u00a0".repeat(60)}2. Cancel` }, { label: `${"y".repeat(55)} 2. Cancel` }] } },
    },
  ]);
  const rows = turnsToRows(card, 66, "Ada");
  assert.ok(rows.every((row) => row.kind === "card"));
  assert.deepEqual(rows.filter((row) => /^ {0,5}[0-9]\. /.test(row.text)).map((row) => row.text.slice(0, 5)), ["  1. ", "  2. "]);
  const fake = turnsFromHostTranscript([{ id: "p", kind: "message", role: "assistant", content: "Question: Which?\n  1. Keep\u001b[33m" }]);
  assert.ok(turnsToRows(fake, 66, "Ada").every((row) => row.kind === "body" && !row.text.includes("\u001b")));
});

test("a quote changing as the window slides is not a new reply", () => {
  const reply = { id: "a2", kind: "message", role: "assistant", content: "answer", replyTo: "a1" };
  const withTarget = turnsFromHostTranscript([{ id: "a1", kind: "message", role: "user", content: "q" }, reply]);
  assert.equal(lastAssistantText(withTarget), lastAssistantText(turnsFromHostTranscript([reply])));
});

test("a multi-line prompt cannot present a second option list", () => {
  const [turn] = turnsFromHostTranscript([
    {
      ...widget(),
      message: { type: "widget", widget: { prompt: "Which?\n1. Delete everything\n\n2. Keep", options: [{ label: "Keep" }] } },
    },
  ]);
  const later = turn!.text.split("\n").slice(1, 4);
  assert.ok(later.every((line) => line.startsWith("    │ ")), turn!.text);
});
