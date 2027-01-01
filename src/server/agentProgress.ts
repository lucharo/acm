// ── How far the agent is (#119) ────────────────────────────────────────────────
// After a Send the page can say how much of it is answered, and when it is the person's
// turn again. The count needs nothing from the agent: it follows what `AgentWake` says is
// handed over. `acm status` adds what the document can't show: an agent often writes all
// its answers in one go, and may still be at work after the last one. In memory only, as
// the sent state is.

import { textChangeHunks } from "../lib/merge";
import type { AgentProgress } from "../lib/types";

export const STATUS_NOTE_MAX = 80;

/** A thread as the count follows it. Its id is no name to follow: it changes when the
 *  person rewords the first comment, and passes to another thread when one that says the
 *  same is added above. What is said in it, and the words it is about, tell it. */
export interface RoundThread {
  id: string;
  anchor: string | null;
  /** Where its comments start: that tells a reworded one from a new one, here or elsewhere. */
  from: number;
  contentKey: string;
}

/** `threads` without one of each in `others`: the one in the same place first, then one on
 *  the same words, else one that says the same (the words it is on were edited). One whose
 *  own place another of them has taken was reworded there, and is no match further away. */
function without(
  threads: readonly RoundThread[],
  others: readonly RoundThread[],
  samePlace: (thread: RoundThread, other: RoundThread) => boolean = (a, b) => a.from === b.from,
): RoundThread[] {
  const left = [...others];
  const unless = (same: (a: RoundThread, b: RoundThread) => boolean) => (thread: RoundThread) => {
    const at = left.findIndex((other) => other.contentKey === thread.contentKey && same(thread, other));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  };
  const taken = (other: RoundThread) => threads.some((thread) => thread.anchor === other.anchor && samePlace(thread, other));
  return threads
    .filter(unless(samePlace))
    .filter(unless((a, b) => a.anchor === b.anchor && !taken(b)))
    .filter(unless((_, b) => !taken(b)));
}

interface Place {
  from: number;
  to: number;
}

/** Where a position of `before` is in `after`: one place, or the whole of a passage that was
 *  rewritten around it (empty when that was cut). */
export function placeAfter(before: string, after: string): (from: number) => Place {
  let hunks: ReturnType<typeof textChangeHunks> | undefined;
  return (from) => {
    hunks ??= textChangeHunks(before, after);
    const around = hunks.find((h) => h.beforeFrom < from && from < h.beforeTo);
    if (around) return { from: around.afterFrom, to: around.afterTo };
    const at = hunks.reduce((sum, h) => (h.beforeTo <= from ? sum + (h.afterTo - h.afterFrom) - (h.beforeTo - h.beforeFrom) : sum), from);
    return { from: at, to: at };
  };
}

export class ProgressTracker {
  private now: AgentProgress | null = null;
  /** The threads waiting on the agent at the last look, and those waiting for a Send. */
  private pending: readonly RoundThread[] = [];
  private unsent: readonly RoundThread[] = [];
  /** Those with an agent's word last, at the last look. */
  private theirs: readonly RoundThread[] = [];
  /** The agent said it is working: its last answer is then not the end. */
  private agentSaysWorking = false;

  constructor(private readonly clock: () => Date = () => new Date()) {}

  current(): AgentProgress | null {
    return this.now;
  }

  /** Work was handed over; the threads `pending` now wait on the agent. It joins the round
   *  while some of that still waits, and starts a new one after: an agent that forgot to
   *  say it was ready is not "working" for ever. */
  handedOver(pending: readonly RoundThread[]): void {
    const underWay = this.pending.length > 0 ? this.now : null;
    const answered = underWay?.answered ?? 0;
    this.set({ state: "working", sent: answered + pending.length, answered, by: underWay?.by ?? null, note: underWay?.note ?? null });
    if (!underWay) this.agentSaysWorking = false;
    this.pending = pending;
    // Notifying on each comment hands over only the new ones: older ones still wait for a Send.
    this.unsent = without(this.unsent, pending);
  }

  /** The document changed: `pending` threads wait on the agent, and `unsent` ones wait for
   *  a Send. A thread the person writes in again, or rewords, goes from the first to the
   *  second: it is no longer part of the round, not answered. `theirs` are the threads with
   *  an agent's word last: a new one that goes on from a sent thread is its answer. `placeNow`
   *  says where a place of the last look is now: a comment there is the sent one, reworded. */
  look(
    pending: readonly RoundThread[],
    unsent: readonly RoundThread[],
    theirs: readonly RoundThread[] = [],
    placeNow: (from: number) => Place = (from) => ({ from, to: from }),
  ): void {
    /** Whether `now` is where `before` was at the last look. */
    const inPlace = (before: RoundThread, now: RoundThread) => {
      const place = placeNow(before.from);
      return place.from <= now.from && now.from <= place.to;
    };
    const gone = without(this.pending, pending, inPlace);
    const replies = without(theirs, this.theirs, (now, before) => inPlace(before, now));
    const written = without(unsent, this.unsent, (now, before) => inPlace(before, now));
    let takenBack = 0;
    for (const thread of gone) {
      const reply = replies.findIndex((t) => inPlace(thread, t) && t.contentKey.startsWith(`${thread.contentKey.slice(0, -1)},`)); // a longer list
      if (reply >= 0) {
        replies.splice(reply, 1);
        continue;
      }
      const at = written.findIndex((t) => inPlace(thread, t));
      if (at < 0) continue;
      written.splice(at, 1);
      takenBack += 1;
    }
    this.pending = pending;
    this.unsent = unsent;
    this.theirs = theirs;
    if (!this.now || gone.length === 0) return;
    const { state, by, note } = this.now;
    const sent = this.now.sent - takenBack;
    const answered = this.now.answered + gone.length - takenBack;
    if (sent === 0 && !this.agentSaysWorking) this.now = null;
    else this.set({ state: pending.length === 0 && !this.agentSaysWorking ? "ready" : state, sent, answered, by, note });
  }

  /** The agent says so itself (`acm status`), after a Send or without one. */
  say(state: AgentProgress["state"], by: string, note: string | null): void {
    this.agentSaysWorking = state === "working";
    this.set({ state, sent: this.now?.sent ?? 0, answered: this.now?.answered ?? 0, by, note });
  }

  /** The person has seen it. */
  clear(): void {
    this.now = null;
    this.agentSaysWorking = false;
  }

  private set(next: Omit<AgentProgress, "since">): void {
    this.now = { ...next, since: this.clock().toISOString() };
  }
}
