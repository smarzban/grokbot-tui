import type { ChatCard } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Card fields come from a bot and are shown before the user acts on them, so
 * control and bidi characters must not be able to rewrite what is on screen.
 */
export function stripControls(value: string): string {
  return value
    .replace(/\r\n/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "�");
}

export function cleanCardText(value: unknown): string {
  return typeof value === "string" ? stripControls(value).trim() : "";
}

/** A field that must stay on one line, so it cannot fake another option or status line. */
export function cardLine(value: unknown): string {
  // Runs of any space (no-break too) collapse, so padding cannot push text onto its own row.
  return cleanCardText(value).replace(/\s+/g, " ");
}

/** Multi-line fields: a gutter marks later lines, so they never read as the card's own rows. */
function cardBlock(value: unknown): string {
  return cleanCardText(value).replace(/[\n\u2028\u2029]/g, "\n    │ ");
}

function questionCard(entry: Record<string, unknown>, widget: Record<string, unknown>): ChatCard {
  const steps = Array.isArray(widget.steps) ? widget.steps : [];
  const options = (Array.isArray(widget.options) ? widget.options : []).flatMap((option) => {
    if (!isRecord(option)) return [];
    // Simple cards carry only a label, which is then also the answer.
    const value = typeof option.value === "string" ? option.value : option.label;
    if (typeof value !== "string" || !value) return [];
    return [{ label: cardLine(option.label) || cardLine(value), value }];
  });
  const answered = typeof entry.respondedValue === "string" ? cardLine(entry.respondedValue) : undefined;
  return {
    kind: "question",
    prompt: cardBlock(widget.prompt),
    // Multi-step forms use an answer format this client does not build.
    options: steps.length > 0 ? [] : options,
    state: answered != null ? "answered" : entry.widgetDismissed || entry.widgetSkipped ? "closed" : "open",
    ...(answered != null
      ? { answer: options.find((option) => option.value === entry.respondedValue)?.label ?? answered }
      : {}),
  };
}

/** Cards a bot posts in a chat. Unknown message types return undefined. */
export function cardFromEntry(entry: Record<string, unknown>): ChatCard | undefined {
  if (entry.kind !== "send-message" || !isRecord(entry.message)) return undefined;
  const message = entry.message;
  if (message.type === "widget" && isRecord(message.widget)) return questionCard(entry, message.widget);
  if (message.type === "auto-review-approval" && isRecord(message.approval)) {
    const approval = message.approval;
    return {
      kind: "approval",
      status: cardLine(approval.status) || "unknown",
      summary: cardLine(approval.summary),
      command: cardBlock(approval.command),
      reason: cardBlock(approval.reason),
    };
  }
  if (message.type === "local-tool-permission") {
    return { kind: "notice", text: "Permission to use your computer is requested. Answer it in the Grok Bot app." };
  }
  if (message.type === "secret-request") {
    const request = isRecord(message.secretRequest) ? message.secretRequest : {};
    const state = entry.secretProvided ? "provided" : "requested";
    return {
      kind: "notice",
      text: `Secret ${state}: ${cardLine(request.label)}\nSecrets are entered in the Grok Bot app. Do not type one here.`,
    };
  }
  if (message.type === "connector") {
    return { kind: "notice", text: `Connector card: ${cardLine(message.connector)}. Open it in the Grok Bot app.` };
  }
  return undefined;
}

export function cardText(card: ChatCard): string {
  if (card.kind === "notice") return card.text;
  if (card.kind === "question") {
    const lines = [`Question: ${card.prompt}`];
    if (card.state === "answered") lines.push(`Answered: ${card.answer ?? ""}`);
    else if (card.state === "closed") lines.push("(closed without an answer)");
    else if (card.options.length === 0) lines.push("Answer this one in the Grok Bot app.");
    else {
      card.options.forEach((option, i) => lines.push(`  ${i + 1}. ${option.label}`));
      lines.push("Type /answer <number>");
    }
    return lines.join("\n");
  }
  if (card.status !== "pending") return `Approval ${card.status}: ${card.summary}`;
  return [
    `Approval needed: ${card.summary}`,
    ...(card.command ? [`Command: ${card.command}`] : []),
    ...(card.reason ? [`Why: ${card.reason}`] : []),
    "Approve or deny it in the Grok Bot app.",
  ].join("\n");
}
