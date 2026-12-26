import { approvalCode } from "../client/cards.js";
import type { ChatTurn } from "../client/types.js";

export type ChatCommand =
  | { type: "answer"; entryId: string; value: string; label: string }
  | { type: "resolve"; entryId: string; requestId: string; decision: "approved" | "denied"; label: string }
  | { type: "react"; entryId: string; emoji: string }
  | { type: "invalid"; message: string };

/**
 * `/answer`, `/approve`, `/deny` and `/react` act on cards in this chat.
 * Anything else, including other slash text, is an ordinary message (null).
 */
export function parseChatCommand(input: string, turns: ChatTurn[]): ChatCommand | null {
  const match = input.trim().match(/^\/(answer|approve|deny|react)(?:\s+(\S+))?$/);
  if (!match) return null;
  const [, name, arg] = match;
  const invalid = (message: string): ChatCommand => ({ type: "invalid", message });
  const newestFirst = [...turns].reverse();

  if (name === "react") {
    if (!arg) return invalid("Usage: /react 👍");
    const target = newestFirst.find((turn) => turn.role === "assistant" && turn.entryId);
    return target?.entryId ? { type: "react", entryId: target.entryId, emoji: arg } : invalid("No reply to react to.");
  }

  if (name === "answer") {
    const turn = newestFirst.find((row) => row.card?.kind === "question" && row.card.state === "open");
    const card = turn?.card;
    if (!turn?.entryId || card?.kind !== "question") return invalid("No open question in this chat.");
    const option = card.options[Number(arg) - 1];
    if (!option) return invalid(`Usage: /answer <1-${card.options.length}>`);
    return { type: "answer", entryId: turn.entryId, value: option.value, label: option.label };
  }

  const decision = name === "approve" ? "approved" : "denied";
  for (const turn of newestFirst) {
    const card = turn.card;
    if (card?.kind !== "approval" || card.status !== "pending" || !turn.entryId) continue;
    if (arg?.toLowerCase() !== approvalCode(card.requestId)) continue;
    return { type: "resolve", entryId: turn.entryId, requestId: card.requestId, decision, label: card.summary };
  }
  return invalid(arg ? `No pending approval [${arg}].` : `Usage: /${name} <code shown on the approval>`);
}
