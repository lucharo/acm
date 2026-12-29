// ── Waking the agent (#31) ─────────────────────────────────────────────────────
// The editor is the agent's listener. A thread is the agent's turn when the person
// has the last word in it (`awaitingAgent`, from the same threadsSummary `acm threads`
// prints) AND they have handed it over. The person hands work over in three ways,
// each a one-line wake:
//   • ask     — Ask agent to edit (an edit request), when "Notify agent on each
//               comment" is on; off (the default), it waits for Send like a comment
//   • comment — any new comment or reply from the person, when "Notify agent on
//               each comment" is on
//   • review  — Send to agent: one line summarising everything waiting
// `pending` is what `acm edit --wait` reports at once: threads handed over and not
// yet answered. A thread's state is its latest comment, so an answer (or a later
// reply, or an edit to that comment) makes it a new state rather than the same work.

import type { ThreadSummary } from "../lib/agentEdits";

export interface WaitingCounts {
  comments: number;
  editRequests: number;
}

export type WakeEvent =
  | { event: "comment" | "ask" | "pending"; threadId: string; author: string; anchor: string | null }
  | ({ event: "review" } & WaitingCounts);

const ANCHOR_MAX = 60;

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** One stdout line: `acm: <event> #<thread> <author> "<anchor>"`, or the review summary. */
export function formatWakeLine(e: WakeEvent): string {
  if (e.event === "review") {
    const total = e.comments + e.editRequests;
    return `acm: review ${plural(total, "thread")} waiting (${plural(e.comments, "comment")}, ${plural(e.editRequests, "edit request")}) - run acm threads`;
  }
  const flat = e.anchor?.replace(/\s+/g, " ").trim();
  const anchor = flat ? ` "${flat.length > ANCHOR_MAX ? `${flat.slice(0, ANCHOR_MAX - 1)}…` : flat}"` : "";
  return `acm: ${e.event} #${e.threadId} ${e.author || "(no name)"}${anchor}`;
}

/** Threads that are the agent's turn, split into edit requests and everything else. */
export function waitingCounts(summary: ThreadSummary[]): WaitingCounts {
  const waiting = summary.filter((t) => t.awaitingAgent);
  const editRequests = waiting.filter((t) => t.editRequested).length;
  return { comments: waiting.length - editRequests, editRequests };
}

// A waiting thread's state: its anchored span, who wrote the latest comment and
// what that comment says, plus an index among threads matching in all three. A
// reply or an edit to that comment makes a new state (so the thread is reported
// again; a repeat beats a miss), and the span keeps two threads with the same
// words apart ("tighten?" then "please suggest an edit" on two spans).
// NOT the comment's id: ids carry an occurrence index over byte-identical markup
// document-wide, so resolving one of two identical edit requests renumbers the
// other, and its sent state (which decides whether the agent may answer it) would
// be lost. The index below only moves when a thread matching in span, author and
// words is removed.
export function threadStateKeys(summary: ThreadSummary[]): string[] {
  const seen = new Map<string, number>();
  return summary.map((t) => {
    const signature = `${t.anchor ?? ""}\u0001${t.lastAuthor}\u0001${t.lastBody}`;
    const n = seen.get(signature) ?? 0;
    seen.set(signature, n + 1);
    return `${signature}\u0001${n}`;
  });
}

/** `acm threads` through a live editor: a waiting thread the person has not handed
 *  over yet is NOT the agent's turn — it is still being written. `sentKeys` is the
 *  editor's own list (GET /api/agent); `null` (no editor open, or one too old to
 *  answer) keeps the file-only rule, where everything waiting is the agent's turn. */
export function applySendState(
  summary: ThreadSummary[],
  sentKeys: Set<string> | null,
): ThreadSummary[] {
  if (!sentKeys) return summary;
  const keys = threadStateKeys(summary);
  return summary.map((t, i) =>
    t.awaitingAgent && !sentKeys.has(keys[i]) ? { ...t, awaitingAgent: false, awaitingSend: true } : t,
  );
}

function threadEvent(event: "comment" | "ask" | "pending", t: ThreadSummary): WakeEvent {
  return { event, threadId: t.id, author: t.lastAuthor, anchor: t.anchor };
}

export class AgentWake {
  /** Waiting thread states already seen, so each is reported once. */
  private known: Set<string>;
  /** Waiting thread states handed to the agent (a line went out for them). */
  private sent = new Set<string>();

  /** Threads already waiting when the editor starts are known, not new. */
  constructor(initial: ThreadSummary[]) {
    const keys = threadStateKeys(initial);
    this.known = new Set(keys.filter((_, i) => initial[i].awaitingAgent));
  }

  /** Forget states no longer waiting, so the same words on another thread after a
   *  resolve (say "please suggest an edit") don't match a retired state and stay
   *  silent. */
  private prune(summary: ThreadSummary[], keys: string[]) {
    const live = new Set(keys.filter((_, i) => summary[i].awaitingAgent));
    for (const set of [this.known, this.sent]) for (const key of set) if (!live.has(key)) set.delete(key);
  }

  /** Lines for threads that became the agent's turn since the last look. */
  detect(summary: ThreadSummary[], notifyEachComment: boolean): WakeEvent[] {
    const keys = threadStateKeys(summary);
    this.prune(summary, keys);
    const events: WakeEvent[] = [];
    for (const [i, t] of summary.entries()) {
      if (!t.awaitingAgent) continue;
      const key = keys[i];
      if (this.known.has(key)) continue;
      this.known.add(key);
      // Notify-each off (the default): nothing reaches the agent until the person
      // presses Send — an edit request waits with the comments and is counted in it.
      if (!notifyEachComment) continue;
      events.push(threadEvent(t.editRequested ? "ask" : "comment", t));
      this.sent.add(key);
    }
    return events;
  }

  /** Send to agent: hand over, as one line, everything waiting that no line has
   *  sent yet (the count the page's Send button shows). */
  review(summary: ThreadSummary[]): { event: "review" } & WaitingCounts {
    const keys = threadStateKeys(summary);
    this.prune(summary, keys);
    const unsent = summary.filter((t, i) => {
      if (!t.awaitingAgent || this.sent.has(keys[i])) return false;
      this.known.add(keys[i]);
      this.sent.add(keys[i]);
      return true;
    });
    return { event: "review", ...waitingCounts(unsent) };
  }

  /** Threads waiting on the agent that no line has handed over yet. */
  toSend(summary: ThreadSummary[]): WaitingCounts {
    const keys = threadStateKeys(summary);
    return waitingCounts(summary.filter((_, i) => !this.sent.has(keys[i])));
  }

  /** Handed-over threads the agent has not answered yet. */
  pending(summary: ThreadSummary[]): ThreadSummary[] {
    const keys = threadStateKeys(summary);
    return summary.filter((t, i) => t.awaitingAgent && this.sent.has(keys[i]));
  }

  /** The state keys of those threads, for `acm threads` to tell handed-over work
   *  from a comment the person is still writing. Sent state lives here only, so an
   *  editor restart empties it: the person presses Send again. */
  sentKeys(summary: ThreadSummary[]): string[] {
    const keys = threadStateKeys(summary);
    return keys.filter((key, i) => summary[i].awaitingAgent && this.sent.has(key));
  }

  /** `pending` as wake lines, for a `--wait` that starts after the hand-over. */
  pendingEvents(summary: ThreadSummary[]): WakeEvent[] {
    return this.pending(summary).map((t) => threadEvent("pending", t));
  }
}

/** The person's name and the notify-each setting, from settings.json's `settings`. */
export function wakeSettings(config: Record<string, unknown>): { humanAuthor: string; notifyEachComment: boolean } {
  const settings = (config.settings ?? {}) as { author?: unknown; notifyEachComment?: unknown };
  // An empty Author is a real choice: the editor then writes comments with no name.
  const author = typeof settings.author === "string" ? settings.author.trim() : "You";
  return { humanAuthor: author, notifyEachComment: settings.notifyEachComment === true };
}
