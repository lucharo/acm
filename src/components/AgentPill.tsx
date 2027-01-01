// ── Agent pill (#31) ───────────────────────────────────────────────────────────
// A joined pill in the header: on the left whether an agent is listening (an
// `acm edit <file> --notify` or `--wait` attached to this editor; click for the
// Notify-on-each-comment setting), on the right Send, which hands everything
// waiting on the agent over as one wake line.
import { useCallback, useEffect, useImperativeHandle, useState } from "react";
import type { Ref } from "react";
import { postOpenDrafts } from "../lib/openDrafts";
import { SEND_KEYS, isSendShortcut } from "../lib/shortcuts";
import type { AgentStatus } from "../lib/types";
import { at } from "../client/address";

type Feedback = (message: string, kind?: "info" | "error") => void;

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export const NO_AGENT_HINT = "No agent is listening: start one with acm edit <file.md> --notify";

const NOTHING_TO_SEND = "Nothing new to send to the agent";

/** An agent is listening now: acm edit --notify, or a --wait that has not been woken yet. */
export function agentAvailable(status: AgentStatus | null): boolean {
  return (status?.listening ?? 0) > 0;
}

export function agentPillLabels(status: AgentStatus | null) {
  const total = status ? status.toSend.comments + status.toSend.editRequests : 0;
  const available = agentAvailable(status);
  return {
    listening: available,
    status: !status
      ? "Agent"
      : status.listening > 1
        ? `${status.listening} agents listening`
        : status.listening === 1
          ? "Agent listening"
          : "No agent listening",
    send: total > 0 ? `Send ${total} to agent` : "Nothing to send",
    canSend: total > 0 && available,
    sendTitle: !available
      ? NO_AGENT_HINT
      : total > 0
        ? "Send the comments waiting on the agent as one message"
        : NOTHING_TO_SEND,
  };
}

/** What the person is told after Send. */
export function sendFeedback(body: { listening: number; sent: AgentStatus["toSend"] }): {
  message: string;
  kind: "info" | "error";
} {
  const what = [
    body.sent.comments ? plural(body.sent.comments, "comment") : "",
    body.sent.editRequests ? plural(body.sent.editRequests, "edit request") : "",
  ]
    .filter(Boolean)
    .join(" and ");
  if (body.listening === 0) {
    return {
      message: `No agent is listening. ${what || "Nothing"} will reach the next agent that listens to this editor (acm edit --notify or --wait).`,
      kind: "error",
    };
  }
  // Only the shortcut can ask with nothing waiting: the button is off then.
  if (!what) return { message: NOTHING_TO_SEND, kind: "info" };
  return { message: `Sent ${what} to the agent.`, kind: "info" };
}

/** What the person is told after Ask agent to edit. The button only adds an edit
 *  request to the thread. With "Notify agent on each comment" off (the default) it
 *  waits for Send, like a comment; on, it wakes the agent as soon as it saves. */
export function askFeedback(
  status: AgentStatus | null,
  notifyEachComment: boolean,
): { message: string; kind: "info" | "error" } {
  const listening = (status?.listening ?? 0) > 0;
  if (notifyEachComment) {
    return listening
      ? { message: "Added an edit request to the thread; the listening agent will be notified once it saves.", kind: "info" }
      : {
          message: "Added an edit request to the thread. No agent is listening; the next one that listens to this editor will get it.",
          kind: "error",
        };
  }
  return listening
    ? { message: "Added an edit request to the thread. It goes to the agent when you press Send.", kind: "info" }
    : {
        message: "Added an edit request to the thread. No agent is listening; press Send when you are done and the next one that listens will get it.",
        kind: "error",
      };
}

/** Whether the editor's buffer is on disk: Send must not wake the agent before
 *  the comment it is about has saved (the server reads the file). */
export type SaveStatus = "saved" | "pending" | "failed";

/** `unsavedContent`: the editor still holds bytes the server has not confirmed. The
 *  audit-* badges can show while that is true (an outbox storage failure before the
 *  save), so they count as saved only when nothing is held. */
export function saveStatusOf(saveState: string, unsavedContent: boolean): SaveStatus {
  if (saveState === "unsaved" || saveState === "saving") return "pending";
  if (saveState === "offline" || saveState === "conflict") return "failed";
  if (!unsavedContent) return "saved";
  return saveState === "saved" ? "pending" : "failed";
}

/** What a Send click (or one waiting on a save) does now. */
export function sendDecision(saveStatus: SaveStatus): "send" | "wait" | "cancel" {
  return saveStatus === "saved" ? "send" : saveStatus === "pending" ? "wait" : "cancel";
}

export const SEND_DRAFT_LEFT = "Not sent: the text in the open box could not be posted.";

export const SEND_NOT_SAVED = "Not sent: your latest edits have not saved. Send again once the editor shows Saved.";

/** The command that makes an agent listen to this document, quoted for a POSIX
 *  shell when the path holds anything it would split or expand. */
export function notifyCommand(documentPath: string | null): string {
  if (!documentPath) return "acm edit <file.md> --notify";
  const path = /^[\w@%+=:,./-]+$/.test(documentPath) ? documentPath : `'${documentPath.replaceAll("'", "'\\''")}'`;
  return `acm edit ${path} --notify`;
}

/** The popover's body. With no agent listening the notify toggle can do nothing,
 *  so it is greyed out (its saved value kept) and the popover leads with the
 *  command that starts a listener on this document. */
export function AgentSettings({
  listening,
  documentPath,
  notifyEach,
  onToggleNotifyEach,
}: {
  listening: boolean;
  documentPath: string | null;
  notifyEach: boolean;
  onToggleNotifyEach: () => void;
}) {
  return (
    <>
      {listening ? null : (
        <div className="mb-3">
          <p className="text-[13px] font-medium text-[var(--ink)]">No agent is listening. Ask your agent to run:</p>
          <code className="mt-1.5 block select-all break-all rounded border border-[var(--line)] bg-[var(--line)] px-2 py-1 text-[12px] text-[var(--ink)]">
            {notifyCommand(documentPath)}
          </code>
        </div>
      )}
      <label
        className={`flex items-center justify-between gap-3 text-[13px] ${listening ? "text-[var(--ink)]" : "text-[var(--faint)]"}`}
        title={listening ? undefined : "No agent is listening, so there is no one to notify"}
      >
        Notify agent on each comment
        <input type="checkbox" disabled={!listening} checked={notifyEach} onChange={onToggleNotifyEach} />
      </label>
      {listening ? (
        <p className="mt-2 leading-snug text-[var(--muted)]">
          Off: comments and edit requests wait until you press Send. On: each one wakes the agent as
          it saves.
        </p>
      ) : null}
    </>
  );
}

export interface AgentPillHandle {
  /** What the shortcut does: post the text in open comment boxes, then Send. */
  send: () => void;
}

interface AgentPillProps {
  ref?: Ref<AgentPillHandle>;
  status: AgentStatus | null;
  documentPath: string | null;
  notifyEach: boolean;
  onToggleNotifyEach: () => void;
  onFeedback: Feedback;
  /** Send saves first, so the agent hears about the comment you just wrote. */
  saveStatus: SaveStatus;
  flushSave: () => void;
}

export default function AgentPill({
  ref,
  status,
  documentPath,
  notifyEach,
  onToggleNotifyEach,
  onFeedback,
  saveStatus,
  flushSave,
}: AgentPillProps) {
  const [open, setOpen] = useState(false);
  const [justSent, setJustSent] = useState(false);
  const [queued, setQueued] = useState(false);
  useEffect(() => {
    if (!justSent) return;
    const t = setTimeout(() => setJustSent(false), 2500);
    return () => clearTimeout(t);
  }, [justSent]);
  const labels = agentPillLabels(status);

  const send = useCallback(async () => {
    try {
      const res = await fetch(at("/api/agent/wake"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ documentPath }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      const feedback = sendFeedback(body);
      onFeedback(feedback.message, feedback.kind);
      if (feedback.kind === "info" && body.sent.comments + body.sent.editRequests > 0) setJustSent(true);
    } catch (error) {
      onFeedback(`Could not reach the editor: ${(error as Error).message}`, "error");
    }
  }, [documentPath, onFeedback]);

  // A Send clicked while a save is pending waits for the save, then goes; a save
  // that fails instead (offline, conflict) cancels it rather than send old bytes.
  useEffect(() => {
    if (!queued) return;
    const decision = sendDecision(saveStatus);
    if (decision === "wait") return;
    setQueued(false);
    if (decision === "send") void send();
    else onFeedback(SEND_NOT_SAVED, "error");
  }, [queued, saveStatus, send, onFeedback]);
  const onSend = () => {
    const decision = sendDecision(saveStatus);
    if (decision === "send") return void send();
    if (decision === "cancel") return onFeedback(SEND_NOT_SAVED, "error");
    flushSave();
    setQueued(true);
  };

  // Mod-Alt-Enter, and the palette's Send to agent. With no agent listening it is as
  // off as the button, and says why. Otherwise it always goes through the queue: what
  // it just posted is not in `saveStatus` until the next render, and the server, not
  // the pill's count, knows whether anything new is waiting.
  const sendWithDrafts = () => {
    if (queued) return;
    if (!labels.listening) return onFeedback(labels.sendTitle, "error");
    if (!postOpenDrafts()) return onFeedback(SEND_DRAFT_LEFT, "error");
    flushSave();
    setQueued(true);
  };
  useImperativeHandle(ref, () => ({ send: sendWithDrafts }));
  useEffect(() => {
    // Capture: the key is Send's wherever the focus is, never also the box's Enter
    // or the document's.
    const onKey = (event: KeyboardEvent) => {
      if (!isSendShortcut(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) sendWithDrafts();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  return (
    <div className="relative flex h-7 items-stretch rounded-full border border-[var(--line-strong)] text-[12px]">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1.5 rounded-l-full px-2.5 text-[var(--muted)] hover:bg-[var(--line)]"
        title="Agent: who is listening, and when it is notified"
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <span
          aria-hidden="true"
          className={`inline-block h-2 w-2 shrink-0 rounded-full ${labels.listening ? "bg-[var(--crit-ins)]" : "border border-[var(--faint)]"}`}
        />
        <span className="hidden sm:inline">{labels.status}</span>
      </button>
      <button
        type="button"
        onClick={onSend}
        disabled={!labels.canSend || queued}
        className="flex items-center rounded-r-full border-l border-[var(--line-strong)] px-2.5 font-medium text-[var(--ink)] hover:bg-[var(--line)] disabled:font-normal disabled:text-[var(--faint)] disabled:hover:bg-transparent"
        title={`${labels.sendTitle} (${SEND_KEYS})`}
      >{queued ? "Saving…" : justSent ? "Sent" : labels.send}</button>
      {open ? (
        <>
          <div className="fixed inset-0 z-20" onClick={() => setOpen(false)} />
          <div
            role="dialog"
            aria-label="Agent"
            className="absolute right-0 top-9 z-30 w-72 rounded-lg border border-[var(--line)] bg-[var(--panel)] p-3 text-[12px] shadow-lg"
          >
            <AgentSettings
              listening={labels.listening}
              documentPath={documentPath}
              notifyEach={notifyEach}
              onToggleNotifyEach={onToggleNotifyEach}
            />
          </div>
        </>
      ) : null}
    </div>
  );
}
