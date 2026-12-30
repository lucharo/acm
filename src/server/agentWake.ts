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

// The anchored span, the thread (its opening comment's id) and its latest comment's
// id. Comment ids hash their bytes, so a reply or an edit makes a new state, and
// the span keeps two threads with the same words apart ("tighten?" then "please
// suggest an edit" on two spans). Editing the opening comment also makes a new
// state, so it can report the thread again; a repeat beats a miss.
export const threadStateKey = (t: ThreadSummary) => `${t.anchor ?? ""}\u0001${t.id}/${t.lastCommentId}`;
const stateKey = threadStateKey;

// What the thread says now: its span, who wrote the latest comment and the words
// of it. Ids carry an occurrence index over byte-identical markup document-wide,
// so removing one of two identical comments renumbers the other and changes its
// key; the signature does not, which is how a renumbered thread is recognised as
// one already handed over (see prune).
const signature = (t: ThreadSummary) => `${t.anchor ?? ""}\u0001${t.lastAuthor}\u0001${t.lastBody}`;

/** `acm threads` through a live editor: a waiting thread the person has not handed
 *  over yet is NOT the agent's turn — it is still being written. `sentKeys` is the
 *  editor's own list (GET /api/agent); `null` (no editor open, or one too old to
 *  answer) keeps the file-only rule, where everything waiting is the agent's turn. */
export function applySendState(
  summary: ThreadSummary[],
  sentKeys: Set<string> | null,
): ThreadSummary[] {
  if (!sentKeys) return summary;
  return summary.map((t) =>
    t.awaitingAgent && !sentKeys.has(stateKey(t)) ? { ...t, awaitingAgent: false, awaitingSend: true } : t,
  );
}

function threadEvent(event: "comment" | "ask" | "pending", t: ThreadSummary): WakeEvent {
  return { event, threadId: t.id, author: t.lastAuthor, anchor: t.anchor };
}

/** What a tracked state belongs to: the thread it is on, how long it was, and what it says. */
interface TrackedState {
  threadId: string;
  count: number;
  signature: string;
}
const trackedState = (t: ThreadSummary): TrackedState => ({ threadId: t.id, count: t.count, signature: signature(t) });

export class AgentWake {
  /** Waiting thread states already seen, so each is reported once. */
  private known: Map<string, TrackedState>;
  /** Waiting thread states handed to the agent (a line went out for them). */
  private sent = new Map<string, TrackedState>();

  /** Threads already waiting when the editor starts are known, not new. */
  constructor(initial: ThreadSummary[]) {
    this.known = new Map(initial.filter((t) => t.awaitingAgent).map((t) => [stateKey(t), trackedState(t)]));
  }

  /** Forget states no longer waiting, so the same words on another thread after a
   *  resolve (say "please suggest an edit") don't match a retired state and stay
   *  silent — then re-adopt the ones that only LOOK retired. Removing one of two
   *  byte-identical comments renumbers the other's id, which changes its key; the
   *  thread it was on is then gone from the document altogether. So a handed-over
   *  state whose THREAD has vanished, matched by span, author and words to a
   *  waiting thread under a key never seen before, is that thread renumbered, and
   *  keeps its sent state.
   *  A thread that still exists only ever passes its state to itself: same length
   *  and same last words mean its LAST comment was renumbered (every "please suggest
   *  an edit" is identical, so resolving one renumbers the rest), while a reply or
   *  an edit makes a new state. It never donates to another thread, so an unsent
   *  thread that says the same words as a sent one cannot be drained.
   *  One case content-derived ids still cannot tell apart: resolving one of two
   *  byte-identical point comments leaves the other under the resolved one's key.
   *  That is how ids have always aliased here; it also decides `pending` and the
   *  Send count, and closing it needs ids that are not derived from the markup alone. */
  private prune(summary: ThreadSummary[]) {
    const live = new Map<string, ThreadSummary>();
    for (const t of summary) if (t.awaitingAgent) live.set(stateKey(t), t);
    const threads = new Map(summary.map((t) => [t.id, t]));
    const renumbered: string[] = [];
    for (const [key, state] of this.sent) {
      if (live.has(key)) continue;
      this.sent.delete(key);
      const same = threads.get(state.threadId);
      if (!same) renumbered.push(state.signature);
      else if (same.awaitingAgent && same.count === state.count && signature(same) === state.signature) {
        this.known.set(stateKey(same), trackedState(same));
        this.sent.set(stateKey(same), trackedState(same));
      }
    }
    for (const key of [...this.known.keys()]) if (!live.has(key)) this.known.delete(key);
    if (renumbered.length === 0) return;
    for (const [key, t] of live) {
      if (this.known.has(key)) continue; // seen under this key: genuinely its own state
      const at = renumbered.indexOf(signature(t));
      if (at === -1) continue;
      renumbered.splice(at, 1);
      this.known.set(key, trackedState(t));
      this.sent.set(key, trackedState(t));
    }
  }

  /** Lines for threads that became the agent's turn since the last look. */
  detect(summary: ThreadSummary[], notifyEachComment: boolean): WakeEvent[] {
    this.prune(summary);
    const events: WakeEvent[] = [];
    for (const t of summary) {
      if (!t.awaitingAgent) continue;
      const key = stateKey(t);
      if (this.known.has(key)) continue;
      this.known.set(key, trackedState(t));
      // Notify-each off (the default): nothing reaches the agent until the person
      // presses Send — an edit request waits with the comments and is counted in it.
      if (!notifyEachComment) continue;
      events.push(threadEvent(t.editRequested ? "ask" : "comment", t));
      this.sent.set(key, trackedState(t));
    }
    return events;
  }

  /** Send to agent: hand over, as one line, everything waiting that no line has
   *  sent yet (the count the page's Send button shows). */
  review(summary: ThreadSummary[]): { event: "review" } & WaitingCounts {
    this.prune(summary);
    const unsent = summary.filter((t) => t.awaitingAgent && !this.sent.has(stateKey(t)));
    for (const t of unsent) {
      this.known.set(stateKey(t), trackedState(t));
      this.sent.set(stateKey(t), trackedState(t));
    }
    return { event: "review", ...waitingCounts(unsent) };
  }

  /** Threads waiting on the agent that no line has handed over yet. */
  toSend(summary: ThreadSummary[]): WaitingCounts {
    return waitingCounts(summary.filter((t) => !this.sent.has(stateKey(t))));
  }

  /** Handed-over threads the agent has not answered yet. */
  pending(summary: ThreadSummary[]): ThreadSummary[] {
    return summary.filter((t) => t.awaitingAgent && this.sent.has(stateKey(t)));
  }

  /** The state keys of those threads, for `acm threads` to tell handed-over work
   *  from a comment the person is still writing. Sent state lives here only, so an
   *  editor restart empties it: the person presses Send again. Prunes first, so a
   *  thread renumbered by a resolve is recognised before the listing reads it. */
  sentKeys(summary: ThreadSummary[]): string[] {
    this.prune(summary);
    return this.pending(summary).map(stateKey);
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
