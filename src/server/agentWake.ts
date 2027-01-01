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

/** The name a listener sent for itself, as one short line; "" when it sent none
 *  (an older acm) or it does not decode. */
export function listenerName(header: string | null): string {
  try {
    return decodeURIComponent(header ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  } catch {
    return "";
  }
}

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

// A thread's state is its span and everything said on it (`contentKey`), so a reply
// or an edit is a new state. Comment ids are not used: they number byte-identical
// comments document-wide, so removing one "please suggest an edit" renumbers the
// rest. Threads alike in every word and span share a state, and are counted.
const stateKey = (t: ThreadSummary) => `${t.anchor ?? ""}\u0001${t.contentKey}`;

/** The waiting threads in document order, each with its state and its place (from 1)
 *  among the waiting threads in that same state. */
function waitingStates(summary: ThreadSummary[]): { t: ThreadSummary; key: string; nth: number }[] {
  const counts = new Map<string, number>();
  return summary
    .filter((t) => t.awaitingAgent)
    .map((t) => {
      const key = stateKey(t);
      const nth = (counts.get(key) ?? 0) + 1;
      counts.set(key, nth);
      return { t, key, nth };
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
  return summary.map((t) =>
    t.awaitingAgent && !sentKeys.has(stateKey(t)) ? { ...t, awaitingAgent: false, awaitingSend: true } : t,
  );
}

function threadEvent(event: "comment" | "ask" | "pending", t: ThreadSummary): WakeEvent {
  return { event, threadId: t.id, author: t.lastAuthor, anchor: t.anchor };
}

/** Read what `content()` holds, again if a write lands meanwhile. A look at an older
 *  document that finishes after a newer Send would take that Send for answered. */
export async function readLatest<T>(content: () => string, read: (content: string) => Promise<T>): Promise<T> {
  for (;;) {
    const before = content();
    const result = await read(before);
    if (content() === before) return result;
  }
}

export class AgentWake {
  /** How many threads wait in each state, at the last look. */
  private waiting = new Map<string, number>();
  /** How many of them have been seen, so each is reported once. */
  private known = new Map<string, number>();
  /** How many of them were handed to the agent (a line went out for them). */
  private sent = new Map<string, number>();

  /** Threads already waiting when the editor starts are known, not new. */
  constructor(initial: ThreadSummary[]) {
    this.look(initial);
    this.known = new Map(this.waiting);
  }

  /** Take in the document as it is now, and forget what no longer waits. Only detect
   *  and review do: a status read may hold older content than the last Send. When one of
   *  several identical threads goes, nothing says which, so it counts as a sent one. */
  private look(summary: ThreadSummary[]) {
    const states = waitingStates(summary);
    const now = new Map<string, number>();
    for (const { key, nth } of states) now.set(key, nth);
    for (const [key, before] of this.waiting) {
      const gone = Math.max(0, before - (now.get(key) ?? 0));
      this.sent.set(key, Math.max(0, (this.sent.get(key) ?? 0) - gone));
      this.known.set(key, Math.min(this.known.get(key) ?? 0, now.get(key) ?? 0));
      if (!now.has(key)) for (const counts of [this.sent, this.known]) counts.delete(key);
    }
    this.waiting = now;
    return states;
  }

  /** Handed over. While only some of several identical threads are, nothing says which,
   *  so all of them wait for the next Send rather than reach the agent unsent. */
  private split(summary: ThreadSummary[]): { sent: ThreadSummary[]; unsent: ThreadSummary[] } {
    const states = waitingStates(summary);
    const count = new Map(states.map(({ key, nth }) => [key, nth])); // the last nth is the total
    const isSent = (key: string) => (this.sent.get(key) ?? 0) >= (count.get(key) ?? 0);
    return {
      sent: states.filter((s) => isSent(s.key)).map((s) => s.t),
      unsent: states.filter((s) => !isSent(s.key)).map((s) => s.t),
    };
  }

  /** Lines for threads that became the agent's turn since the last look. */
  detect(summary: ThreadSummary[], notifyEachComment: boolean): WakeEvent[] {
    const events: WakeEvent[] = [];
    for (const { t, key, nth } of this.look(summary)) {
      if (nth <= (this.known.get(key) ?? 0)) continue;
      this.known.set(key, nth);
      // Notify-each off (the default): nothing reaches the agent until the person
      // presses Send — an edit request waits with the comments and is counted in it.
      if (!notifyEachComment) continue;
      events.push(threadEvent(t.editRequested ? "ask" : "comment", t));
      this.sent.set(key, (this.sent.get(key) ?? 0) + 1);
    }
    return events;
  }

  /** Send to agent: hand over, as one line, everything waiting that no line has
   *  sent yet (the count the page's Send button shows). */
  review(summary: ThreadSummary[]): { event: "review" } & WaitingCounts {
    this.look(summary);
    const unsent = this.toSend(summary);
    this.known = new Map(this.waiting);
    this.sent = new Map(this.waiting);
    return { event: "review", ...unsent };
  }

  /** Threads waiting on the agent that no line has handed over yet. */
  toSend(summary: ThreadSummary[]): WaitingCounts {
    return waitingCounts(this.split(summary).unsent);
  }

  /** Handed-over threads the agent has not answered yet. */
  pending(summary: ThreadSummary[]): ThreadSummary[] {
    return this.split(summary).sent;
  }

  /** Those threads as keys, for `acm threads` to tell handed-over work from a comment
   *  the person is still writing. Sent state lives here only, so an editor restart
   *  empties it: the person presses Send again. */
  sentKeys(summary: ThreadSummary[]): string[] {
    return [...new Set(this.split(summary).sent.map(stateKey))];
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
