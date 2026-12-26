import type { ChatTurn } from "../client/types.js";

export type ChatCommand =
  | { type: "answer"; entryId: string; value: string; label: string }
  | { type: "react"; entryId: string; emoji: string }
  | { type: "invalid"; message: string };

/**
 * `/answer` and `/react` act on the cards and replies in this chat.
 * Anything else, including other slash text, is an ordinary message (null).
 */
export function parseChatCommand(input: string, turns: ChatTurn[]): ChatCommand | null {
  const match = input.trim().match(/^\/(answer|react)(?:\s+(\S+))?$/);
  if (!match) return null;
  const [, name, arg] = match;
  const invalid = (message: string): ChatCommand => ({ type: "invalid", message });
  const newestFirst = [...turns].reverse();

  if (name === "react") {
    if (!arg) return invalid("Usage: /react 👍");
    const target = newestFirst.find((turn) => turn.role === "assistant" && turn.entryId);
    return target?.entryId ? { type: "react", entryId: target.entryId, emoji: arg } : invalid("No reply to react to.");
  }

  const turn = newestFirst.find((row) => row.card?.kind === "question" && row.card.state === "open");
  const card = turn?.card;
  if (!turn?.entryId || card?.kind !== "question") return invalid("No open question in this chat.");
  if (card.options.length === 0) return invalid("Answer this question in the Grok Bot app.");
  const option = card.options[Number(arg) - 1];
  if (!option) return invalid(`Usage: /answer <1-${card.options.length}>`);
  return { type: "answer", entryId: turn.entryId, value: option.value, label: option.label };
}
