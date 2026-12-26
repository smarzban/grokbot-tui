import { Box, Text, useApp, useInput, useStdout, useWindowSize } from "ink";
import { setTimeout as delay } from "node:timers/promises";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Agent, ChatTurn, HostClient } from "../client/types.js";
import { HostClientError } from "../client/types.js";
import { errorMessage } from "../redact.js";
import { DEFAULT_ROSTER_POLL_MS, isTranscriptPollBusy, nextUnchangedPollTicks, transcriptPollDelayMs } from "../timing.js";
import {
  composeInnerHeight,
  FOOTER_HINT,
  handleComposeKey,
  insertAt,
  layoutCompose,
  splitLineAtCaret,
  visibleComposeWindow,
} from "./compose.js";
import { parseChatCommand, type ChatCommand } from "./commands.js";
import {
  adjustScrollOffset,
  applyScrollDelta,
  chromeRows,
  innerWidth,
  isFullPictureRun,
  TRANSCRIPT_JUSTIFY,
  transcriptInnerHeight,
  transcriptPadBottom,
  turnsToRows,
  visibleTranscript,
  speakerColor,
  type TranscriptRow,
} from "./layout.js";
import { IMAGE_CELL_ROWS, imagePlaceholder } from "./images.js";
import { Picture } from "./Picture.js";
import {
  consumeMouseInput,
  DISABLE_MOUSE,
  ENABLE_MOUSE,
  scrollDeltaForButton,
  WHEEL_LINE_DELTA,
} from "./mouse.js";
import {
  completeMention,
  filterMentions,
  MAX_VISIBLE_MENTIONS,
  mentionMenuOpen,
  mentionNames,
  mentionQuery,
  visibleMentions,
  wrapMentionIndex,
} from "./mentions.js";
import { isCtrlKey } from "./keys.js";
import { answeringIndicator, answeringMemberNames, busyNamesSignature, memberListLabel } from "./roster.js";
import {
  DEFAULT_POLL_MS,
  imageHydrateKey,
  mergeImagePathsFrom,
  mergePolledTranscript,
  transcriptNeedsImageHydrate,
} from "./poll.js";
import { pollRosterSnapshot, pollTranscriptSnapshot, shouldApplyPollTranscript } from "./chatPoll.js";

type Props = {
  client: HostClient;
  agent: Agent;
  roster?: Agent[];
  timeoutMs?: number;
  pollMs?: number;
  onRoster?: (agents: Agent[]) => void;
  onSwitch: () => void;
};

type Status =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "sending" }
  | { kind: "error"; message: string };

type Draft = { text: string; caret: number };

const EMPTY_DRAFT: Draft = { text: "", caret: 0 };

/** Ink 7 has no TextInput that can share alt-screen + a mention overlay; own the caret. */

function printableChunk(input: string): string {
  let out = "";
  for (const ch of input) {
    if (ch === "\n" || ch >= " ") out += ch;
  }
  return out;
}

function headerStatus(status: Status, isGroup = false, answering = false): string {
  switch (status.kind) {
    case "loading":
      return "loading";
    case "sending":
      return isGroup ? "sent" : "waiting";
    case "error":
      return "error";
    default:
      return answering ? "answering" : "idle";
  }
}

function termSize(columns: number, rows: number): { width: number; height: number } {
  return {
    width: Math.max(40, columns || 80),
    height: Math.max(12, rows || 24),
  };
}

function clippedPictureLabel(row: TranscriptRow, firstVisible: boolean): string {
  if (!firstVisible) return " ";
  const text = row.text.trim();
  if (text) return row.text;
  return imagePlaceholder(row.image ?? {});
}

function renderTranscriptRows(rows: TranscriptRow[], inner: number): ReactNode[] {
  const out: React.ReactNode[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    if (row.kind === "picture" && isFullPictureRun(rows, i)) {
      out.push(<Picture key={row.pictureId ?? `pic-${i}`} row={row} inner={inner} />);
      i += IMAGE_CELL_ROWS - 1;
      continue;
    }
    if (row.kind === "picture") {
      const firstVisible = i === 0 || rows[i - 1]?.pictureId !== row.pictureId;
      out.push(
        <Text key={`p-${row.pictureId ?? i}-${i}`} dimColor color="yellow" wrap="truncate">
          {clippedPictureLabel(row, firstVisible)}
        </Text>,
      );
      continue;
    }
    if (row.kind === "empty") {
      out.push(<Text key={`e-${i}`}> </Text>);
      continue;
    }
    const isUser = row.align === "end";
    const color = isUser
      ? "cyan"
      : row.kind === "speaker"
        ? speakerColor(row.text)
        : row.kind === "image"
          ? "yellow"
          : "white";
    out.push(
      <Text
        key={`${row.kind}-${i}-${row.text.trimStart().slice(0, 16)}`}
        bold={row.kind === "speaker"}
        dimColor={row.kind === "image"}
        color={color}
        wrap="truncate"
      >
        {row.text}
      </Text>,
    );
  }
  return out;
}

export function Chat({
  client,
  agent,
  roster = [],
  timeoutMs,
  pollMs = DEFAULT_POLL_MS,
  onRoster,
  onSwitch,
}: Props) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const { columns, rows } = useWindowSize();
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [scrollOffset, setScrollOffset] = useState(0);
  const [liveRoster, setLiveRoster] = useState(roster);
  const [answeringLine, setAnsweringLine] = useState<string | null>(() =>
    answeringIndicator(answeringMemberNames(agent, roster, [])),
  );
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [pollReady, setPollReady] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const pollDelayAbortRef = useRef<AbortController | null>(null);
  const transcriptRevisionRef = useRef(0);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const statusRef = useRef(status);
  statusRef.current = status;
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const liveRosterRef = useRef(liveRoster);
  liveRosterRef.current = liveRoster;
  const busySigRef = useRef(busyNamesSignature(answeringMemberNames(agent, roster, [])));
  const agentId = agent.id;
  const liveAgent = liveRoster.find((row) => row.id === agentId) ?? agent;
  const displayName = liveAgent.name.trim() || "agent";
  const isGroup = liveAgent.isGroup === true;
  const labelCtx = useMemo(
    () => ({
      agentName: displayName,
      isGroup,
      members: liveAgent.members,
      roster: liveRoster,
    }),
    [displayName, isGroup, liveAgent.members, liveRoster],
  );
  const headerMembers = memberListLabel(liveAgent, liveRoster);
  const mentionOptions = useMemo(
    () => (isGroup ? mentionNames(liveAgent, liveRoster) : []),
    [isGroup, liveAgent, liveRoster],
  );
  const mentionQ = isGroup ? mentionQuery(draft.text, draft.caret) : null;
  const mentionMatches = mentionQ ? filterMentions(mentionOptions, mentionQ.prefix) : [];
  const mentionQueryKey = mentionQ ? `${mentionQ.start}:${mentionQ.prefix}` : "";
  const menuOpen = mentionMenuOpen(mentionMatches.length, mentionDismissed);
  const mentionShown = menuOpen ? visibleMentions(mentionMatches, mentionIndex) : [];

  const { width, height } = termSize(columns, rows);
  const inner = innerWidth(width);
  const composeLaid = layoutCompose(draft.text, draft.caret, inner);
  const composeInner = composeInnerHeight(composeLaid.lines.length);
  const composeView = visibleComposeWindow(composeLaid.lines, composeLaid.line, composeInner);
  const transcriptH = Math.max(3, height - chromeRows(composeInner));
  const padBottom = transcriptPadBottom(answeringLine != null);
  const lineBudget = Math.max(
    1,
    transcriptInnerHeight(height, composeInner, padBottom) -
      (status.kind === "error" ? 1 : 0) -
      (answeringLine ? 1 : 0) -
      (menuOpen ? Math.min(mentionMatches.length, MAX_VISIBLE_MENTIONS) : 0),
  );
  const allRows = useMemo(
    () => turnsToRows(turns, inner, labelCtx),
    [turns, inner, labelCtx],
  );
  const rowCount = allRows.length;
  const prevRowCountRef = useRef(rowCount);

  const syncAnsweringLine = useCallback((focus: Agent, nextRoster: Agent[], nextTurns: ChatTurn[]) => {
    const names = answeringMemberNames(focus, nextRoster, nextTurns);
    const sig = busyNamesSignature(names);
    if (sig === busySigRef.current) return;
    busySigRef.current = sig;
    setAnsweringLine(answeringIndicator(names));
  }, []);

  const hydrateGenRef = useRef(0);
  const hydrateInflightRef = useRef(false);
  const hydrateKeyRef = useRef("");
  const scheduleImageHydrate = useCallback(
    (turnsToHydrate: ChatTurn[]) => {
      if (!transcriptNeedsImageHydrate(turnsToHydrate)) {
        hydrateKeyRef.current = "";
        return;
      }
      const key = imageHydrateKey(turnsToHydrate);
      if (hydrateInflightRef.current || key === hydrateKeyRef.current) return;
      hydrateKeyRef.current = key;
      hydrateInflightRef.current = true;
      const gen = ++hydrateGenRef.current;
      void client
        .hydrateTranscript(agentId, turnsToHydrate)
        .then((hydrated) => {
          if (gen !== hydrateGenRef.current) return;
          setTurns((current) => mergeImagePathsFrom(hydrated, current));
        })
        .finally(() => {
          hydrateInflightRef.current = false;
          if (gen === hydrateGenRef.current && !transcriptNeedsImageHydrate(turnsRef.current)) {
            hydrateKeyRef.current = "";
          }
        });
    },
    [agentId, client],
  );

  const load = useCallback(async () => {
    transcriptRevisionRef.current += 1;
    const revision = transcriptRevisionRef.current;
    setPollReady(false);
    setStatus({ kind: "loading" });
    setScrollOffset(0);
    try {
      const history = await client.getTranscript(agentId, undefined, { hydrate: false });
      if (revision !== transcriptRevisionRef.current) return;
      setTurns(history);
      setStatus({ kind: "idle" });
      setPollReady(true);
      scheduleImageHydrate(history);
    } catch (err) {
      if (revision !== transcriptRevisionRef.current) return;
      const message = err instanceof HostClientError ? err.message : errorMessage(err);
      setStatus({ kind: "error", message });
      setPollReady(true);
    }
  }, [agentId, client, scheduleImageHydrate]);

  useEffect(() => {
    void load();
    return () => {
      abortRef.current?.abort();
    };
  }, [load]);

  useEffect(() => {
    stdout.write(ENABLE_MOUSE);
    return () => {
      stdout.write(DISABLE_MOUSE);
    };
  }, [stdout]);

  useEffect(() => {
    setScrollOffset((offset) =>
      adjustScrollOffset({
        offset,
        prevRowCount: prevRowCountRef.current,
        nextRowCount: rowCount,
        budget: lineBudget,
      }),
    );
    prevRowCountRef.current = rowCount;
  }, [rowCount, lineBudget]);

  useEffect(() => {
    setLiveRoster(roster);
    syncAnsweringLine(agent, roster, turnsRef.current);
  }, [agent, roster, syncAnsweringLine]);

  useEffect(() => {
    syncAnsweringLine(liveAgent, liveRoster, turns);
  }, [liveAgent, liveRoster, syncAnsweringLine, turns]);

  useEffect(() => {
    setMentionDismissed(false);
    setMentionIndex(0);
  }, [mentionQueryKey]);

  useEffect(() => {
    if (!pollReady) return;
    let cancelled = false;
    let unchangedTicks = 0;
    const loop = async (): Promise<void> => {
      while (!cancelled) {
        const statusAtStart = statusRef.current.kind;
        const transcriptRevisionAtStart = transcriptRevisionRef.current;
        const snapshot = await pollTranscriptSnapshot({
          client,
          agentId,
          statusKind: statusAtStart,
        });
        if (cancelled) return;
        let appliedChange = false;
        let paceTurns = turnsRef.current;
        if (
          shouldApplyPollTranscript({
            snapshot,
            statusAtStart,
            statusNow: statusRef.current.kind,
            transcriptRevisionAtStart,
            transcriptRevisionNow: transcriptRevisionRef.current,
          })
        ) {
          const before = turnsRef.current;
          const merged = mergePolledTranscript(before, snapshot.history!);
          appliedChange = merged !== before;
          // Keep the loop's view of turns current for pacing; render will sync the ref.
          turnsRef.current = merged;
          paceTurns = merged;
          setTurns((prev) => {
            if (prev === before) return merged;
            const remixed = mergePolledTranscript(prev, snapshot.history!);
            turnsRef.current = remixed;
            paceTurns = remixed;
            return remixed;
          });
          scheduleImageHydrate(paceTurns);
        }
        const answering =
          answeringMemberNames(agentRef.current, liveRosterRef.current, paceTurns).length > 0;
        const busy = isTranscriptPollBusy(statusRef.current.kind, answering);
        unchangedTicks = nextUnchangedPollTicks({
          unchangedTicks,
          transcriptFetched: snapshot.transcriptFetched,
          appliedChange,
          busy,
        });
        const waitMs = transcriptPollDelayMs({
          idleMs: pollMs,
          busy,
          unchangedTicks,
        });
        const delayAbort = new AbortController();
        pollDelayAbortRef.current = delayAbort;
        try {
          await delay(waitMs, { signal: delayAbort.signal });
        } catch {
          if (cancelled) return;
          // Woken early (send / status change) — continue the loop.
        } finally {
          if (pollDelayAbortRef.current === delayAbort) pollDelayAbortRef.current = null;
        }
      }
    };
    void loop();
    return () => {
      cancelled = true;
      pollDelayAbortRef.current?.abort();
    };
  }, [agentId, client, pollMs, pollReady, scheduleImageHydrate]);

  useEffect(() => {
    if (!pollReady) return;
    let cancelled = false;
    const applyRoster = (nextRoster: Agent[]) => {
      setLiveRoster(nextRoster);
      syncAnsweringLine(agentRef.current, nextRoster, turnsRef.current);
      onRoster?.(nextRoster);
    };
    const loop = async (): Promise<void> => {
      while (!cancelled) {
        const rosterSnap = await pollRosterSnapshot({ client });
        if (cancelled) return;
        if (rosterSnap.rosterFetched && rosterSnap.roster) {
          applyRoster(rosterSnap.roster);
        }
        try {
          await delay(DEFAULT_ROSTER_POLL_MS);
        } catch {
          return;
        }
      }
    };
    void loop();
    return () => {
      cancelled = true;
    };
  }, [client, onRoster, pollReady, syncAnsweringLine]);

  const runCommand = useCallback(
    async (command: ChatCommand) => {
      if (command.type === "invalid") {
        setStatus({ kind: "error", message: command.message });
        return;
      }
      transcriptRevisionRef.current += 1;
      setDraft(EMPTY_DRAFT);
      setScrollOffset(0);
      setStatus({ kind: "sending" });
      try {
        if (command.type === "answer") {
          await client.answerQuestion(agentId, command.entryId, command.value);
        } else if (command.type === "resolve") {
          await client.resolveApproval(agentId, command.entryId, command.requestId, command.decision);
        } else {
          await client.react(agentId, command.entryId, command.emoji);
        }
        const history = await client.getTranscript(agentId, undefined, { hydrate: false });
        setTurns((current) => mergeImagePathsFrom(current, history));
        scheduleImageHydrate(history);
        setStatus({ kind: "idle" });
      } catch (err) {
        const message = err instanceof HostClientError ? err.message : errorMessage(err);
        setStatus({ kind: "error", message });
      }
      pollDelayAbortRef.current?.abort();
    },
    [agentId, client, scheduleImageHydrate],
  );

  const send = useCallback(
    async (text: string) => {
      const prompt = text.trim();
      if (!prompt || statusRef.current.kind === "sending") return;

      const command = parseChatCommand(prompt, turnsRef.current);
      if (command) {
        await runCommand(command);
        return;
      }

      transcriptRevisionRef.current += 1;
      const optimistic: ChatTurn = {
        id: `local-${Date.now()}`,
        role: "user",
        speaker: "you",
        text: prompt,
        timestampMs: Date.now(),
      };
      setTurns((current) => [...current, optimistic]);
      turnsRef.current = [...turnsRef.current, optimistic];
      setDraft(EMPTY_DRAFT);
      setScrollOffset(0);
      setStatus({ kind: "sending" });
      syncAnsweringLine(agentRef.current, liveRoster, turnsRef.current);
      pollDelayAbortRef.current?.abort();

      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const result = await client.sendPrompt({
          agentId,
          prompt,
          wait: !isGroup,
          timeoutMs,
          signal: controller.signal,
        });
        if (result.status === "cancelled") {
          setStatus({ kind: "idle" });
          return;
        }
        // Rooms: keep the optimistic turn until idle poll sees the host commit.
        // A premature replace with a stale tail flickers the user's message away.
        if (!isGroup) {
          const history = await client.getTranscript(agentId, undefined, { hydrate: false });
          if (history.length > 0) {
            setTurns(history);
          } else if (result.reply) {
            setTurns([
              optimistic,
              {
                id: `reply-${Date.now()}`,
                role: "assistant",
                speaker: agent.name,
                text: result.reply,
                timestampMs: Date.now(),
              },
            ]);
          }
          setScrollOffset(0);
          if (result.status === "timeout") {
            setStatus({ kind: "error", message: "Timed out waiting for a reply. Esc cancels; try again." });
          } else {
            setStatus({ kind: "idle" });
          }
        } else {
          setStatus({ kind: "idle" });
        }
      } catch (err) {
        const message = err instanceof HostClientError ? err.message : errorMessage(err);
        setStatus({ kind: "error", message });
      } finally {
        abortRef.current = null;
      }
    },
    [agent.name, agentId, client, isGroup, liveRoster, runCommand, syncAnsweringLine, timeoutMs],
  );

  const page = Math.max(1, Math.floor(lineBudget / 2));

  useInput((input, key) => {
    if (isCtrlKey(input, key, "c")) {
      exit();
      return;
    }
    const current = statusRef.current;
    const { events } = consumeMouseInput(input);
    if (events.length > 0) {
      for (const event of events) {
        if (event.release) continue;
        const delta = scrollDeltaForButton(event.button);
        if (delta == null) continue;
        setScrollOffset((offset) => applyScrollDelta(offset, delta, rowCount, lineBudget));
      }
      return;
    }
    if (menuOpen) {
      if (key.escape) {
        setMentionDismissed(true);
        return;
      }
      if (key.upArrow) {
        setMentionIndex((index) => wrapMentionIndex(index, mentionMatches.length, -1));
        return;
      }
      if (key.downArrow) {
        setMentionIndex((index) => wrapMentionIndex(index, mentionMatches.length, 1));
        return;
      }
      if (key.tab || (key.return && !key.shift)) {
        const pick =
          mentionMatches.length === 1 ? mentionMatches[0] : mentionMatches[mentionIndex] ?? mentionMatches[0];
        if (pick) setDraft((value) => completeMention(value.text, pick, value.caret));
        return;
      }
    }
    if (key.tab) return;
    if (key.escape) {
      if (current.kind === "sending") {
        // Abort cancels the fetch and triggers interruptAgentRun immediately.
        abortRef.current?.abort();
        return;
      }
      onSwitch();
      return;
    }
    if (isCtrlKey(input, key, "b")) {
      if (current.kind === "sending") abortRef.current?.abort();
      onSwitch();
      return;
    }
    if (key.pageUp || isCtrlKey(input, key, "u")) {
      setScrollOffset((offset) => applyScrollDelta(offset, page, rowCount, lineBudget));
      return;
    }
    if (key.pageDown || isCtrlKey(input, key, "d")) {
      setScrollOffset((offset) => applyScrollDelta(offset, -page, rowCount, lineBudget));
      return;
    }
    if (key.home) {
      setScrollOffset((offset) => applyScrollDelta(offset, Number.MAX_SAFE_INTEGER, rowCount, lineBudget));
      return;
    }
    if (key.end) {
      setScrollOffset(0);
      return;
    }
    const cmd = handleComposeKey(key, draftRef.current, inner, input);
    if (cmd.type === "scrollTranscript") {
      const delta = cmd.dir === "up" ? WHEEL_LINE_DELTA : -WHEEL_LINE_DELTA;
      setScrollOffset((offset) => applyScrollDelta(offset, delta, rowCount, lineBudget));
      return;
    }
    if (cmd.type === "set") {
      const busyEdit = current.kind === "sending" || current.kind === "loading";
      if (busyEdit && cmd.draft.text !== draftRef.current.text) return;
      setDraft(cmd.draft);
      return;
    }
    if (cmd.type === "send") {
      if (current.kind === "sending" || current.kind === "loading") return;
      void send(draftRef.current.text);
      return;
    }
    if (isCtrlKey(input, key, "a")) {
      setDraft((value) => ({ text: value.text, caret: 0 }));
      return;
    }
    if (isCtrlKey(input, key, "e")) {
      setDraft((value) => ({ text: value.text, caret: value.text.length }));
      return;
    }
    if (current.kind === "sending" || current.kind === "loading") {
      return;
    }
    if (key.ctrl || key.meta || key.super) return;
    const chunk = printableChunk(input);
    if (chunk) setDraft((value) => insertAt(value.text, value.caret, chunk));
  });

  const view = useMemo(
    () => visibleTranscript(allRows, lineBudget, scrollOffset),
    [allRows, lineBudget, scrollOffset],
  );
  const canType = status.kind !== "sending" && status.kind !== "loading";
  const busy = status.kind === "sending";
  const composePlaceholder = draft.text.length === 0 ? (busy ? "waiting…" : "message") : null;

  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <Box
        borderStyle="round"
        borderColor="cyan"
        paddingX={1}
        height={3}
        overflow="hidden"
        justifyContent="space-between"
      >
        <Text wrap="truncate">
          <Text bold color="cyan">
            {displayName}
          </Text>
          {headerMembers ? (
            <Text dimColor>
              {"  "}
              {headerMembers}
            </Text>
          ) : null}
        </Text>
        <Text dimColor>{headerStatus(status, isGroup, answeringLine != null)}</Text>
      </Box>

      <Box
        flexDirection="column"
        justifyContent={TRANSCRIPT_JUSTIFY}
        borderStyle="round"
        borderColor="gray"
        paddingX={1}
        paddingBottom={padBottom}
        height={transcriptH}
        overflow="hidden"
      >
        <Box flexDirection="column" flexShrink={0}>
          {status.kind === "error" ? <Text color="red">{status.message}</Text> : null}
          {view.rows.length === 0 && status.kind !== "error" ? (
            <Text dimColor>
              {status.kind === "loading" ? "Loading…" : "No messages yet. Type below and press Enter."}
            </Text>
          ) : (
            <>
              {view.clipped ? <Text dimColor>···</Text> : null}
              {renderTranscriptRows(view.rows, inner)}
              {view.moreBelow ? <Text dimColor>···</Text> : null}
            </>
          )}
          {answeringLine ? (
            <Text color="yellow" dimColor wrap="truncate">
              {answeringLine}
            </Text>
          ) : null}
          {menuOpen
            ? mentionShown.map((name) => {
                const selected = name === mentionMatches[mentionIndex];
                return (
                  <Text key={name} inverse={selected} color={selected ? undefined : "yellow"} wrap="truncate">
                    {selected ? "› @" : "  @"}
                    {name}
                  </Text>
                );
              })
            : null}
        </Box>
      </Box>

      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={busy ? "yellow" : "cyan"}
        paddingX={1}
        height={composeInner + 2}
        overflow="hidden"
      >
        {composeView.lines.map((line, i) => {
          const onCaret = i === composeView.line;
          if (!onCaret) {
            return (
              <Text key={`c-${i}`} wrap="truncate">
                {line.length === 0 ? " " : line}
              </Text>
            );
          }
          const cell = splitLineAtCaret(line, composeLaid.col);
          return (
            <Text key={`c-${i}`} wrap="truncate">
              {cell.before}
              {canType ? <Text inverse>{cell.cell}</Text> : <Text dimColor>{cell.cell}</Text>}
              {cell.after}
              {composePlaceholder ? <Text dimColor>{composePlaceholder}</Text> : null}
            </Text>
          );
        })}
      </Box>

      <Box height={1} overflow="hidden" paddingX={1}>
        <Text dimColor>{FOOTER_HINT}</Text>
      </Box>
    </Box>
  );
}
