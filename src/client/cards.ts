import type { ChatCard } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Card fields come from a bot and are shown before the user acts on them, so
 * control and bidi characters must not be able to rewrite what is on screen.
 */
export function cleanCardText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/\r\n/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "�")
    .trim();
}

/** Short code the user types so a command names exactly one approval. */
export function approvalCode(requestId: string): string {
  return requestId.replace(/[^a-z0-9]/gi, "").slice(-4).toLowerCase();
}

function questionCard(entry: Record<string, unknown>, widget: Record<string, unknown>): ChatCard {
  const steps = Array.isArray(widget.steps) ? widget.steps : [];
  const options = (Array.isArray(widget.options) ? widget.options : []).flatMap((option) => {
    if (!isRecord(option)) return [];
    // Simple cards carry only a label, which is then also the answer.
    const value = typeof option.value === "string" ? option.value : option.label;
    if (typeof value !== "string" || !value) return [];
    return [{ label: cleanCardText(option.label) || cleanCardText(value), value }];
  });
  const answered = typeof entry.respondedValue === "string" ? cleanCardText(entry.respondedValue) : undefined;
  return {
    kind: "question",
    prompt: cleanCardText(widget.prompt),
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
    if (typeof approval.requestId !== "string" || !approval.requestId) return undefined;
    return {
      kind: "approval",
      requestId: approval.requestId,
      status: cleanCardText(approval.status) || "unknown",
      summary: cleanCardText(approval.summary),
      command: cleanCardText(approval.command),
      reason: cleanCardText(approval.reason),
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
      text: `Secret ${state}: ${cleanCardText(request.label)}\nSecrets are entered in the Grok Bot app. Do not type one here.`,
    };
  }
  if (message.type === "connector") {
    return { kind: "notice", text: `Connector card: ${cleanCardText(message.connector)}. Open it in the Grok Bot app.` };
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
  const code = approvalCode(card.requestId);
  return [
    `Approval needed [${code}]: ${card.summary}`,
    ...(card.command ? [`Command: ${card.command}`] : []),
    ...(card.reason ? [`Why: ${card.reason}`] : []),
    `Type /approve ${code} or /deny ${code}`,
  ].join("\n");
}
