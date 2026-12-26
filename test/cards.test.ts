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
  assert.match(ask!.text, /\/approve ab12 or \/deny ab12/);
});

test("an option with only a label answers with that label", () => {
  const simple = { ...widget(), message: { type: "widget", widget: { prompt: "Pick", options: [{ label: "Alpha" }] } } };
  const command = parseChatCommand("/answer 1", turnsFromHostTranscript([simple]));
  assert.equal(command?.type === "answer" && command.value, "Alpha");
});

test("a command to approve cannot hide itself with control characters or as an image", () => {
  const turns = turnsFromHostTranscript([approval]);
  const shown = turnsToRows(turns, 200, "Ada").map((row) => row.text).join("\n");
  assert.ok(!/[\r\u001b]/.test(shown));
  assert.match(shown, /rm \/tmp\/x\.png/);
});

test("commands target exactly the card on screen", () => {
  const turns = turnsFromHostTranscript([widget(), approval]);
  assert.deepEqual(parseChatCommand("/answer 2", turns), { type: "answer", entryId: "e2", value: "b-value", label: "Beta" });
  assert.equal(parseChatCommand("/answer 3", turns)?.type, "invalid");
  assert.equal(parseChatCommand("/approve", turns)?.type, "invalid");
  assert.equal(parseChatCommand("/approve zzzz", turns)?.type, "invalid");
  assert.equal(parseChatCommand("/deny AB12", turns)?.type, "resolve");
  assert.equal(parseChatCommand("/approve of this plan please", turns), null);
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
  assert.equal(turns[1]!.text, "↪ the question\nthe answer");
  assert.equal(agentBadge(asAgentRow({ id: "a", hasUnread: true, unreadCount: 3 })!), "  (3 new)");
  assert.equal(agentBadge(asAgentRow({ id: "a", awaitingUserResponse: { kind: "x" } })!), "  ● needs you");
  assert.equal(agentBadge(asAgentRow({ id: "a", hasUnread: false, unreadCount: 3 })!), "");
});

test("card actions go to the backend with a login and to the gateway without one", async () => {
  const urls: string[] = [];
  const reply: Record<string, number[]> = {
    RespondGrokBotWidget: [0x08, 1],
    ResolveGrokBotAutoReviewApproval: [0x08, 1],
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
    await client.resolveApproval("a", "e", "r", "denied");
    await client.react("a", "e", "👍");
  }
  assert.deepEqual(urls, [
    "RespondGrokBotWidget",
    "ResolveGrokBotAutoReviewApproval",
    "ReactToGrokBotMessage",
    "respondToWidget",
    "resolveAutoReviewApproval",
    "reactToMessage",
  ]);
  reply.RespondGrokBotWidget = [0x08, 0];
  await assert.rejects(
    new HttpHostClient({ ...options, cursorAccount: async () => ({ token: "cursor-token" }) }).answerQuestion("a", "e", "v"),
    /not accepted/,
  );
});
