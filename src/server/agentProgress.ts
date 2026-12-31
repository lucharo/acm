// ── How far the agent is (#119) ────────────────────────────────────────────────
// After a Send the page can say how much of it is answered, and when it is the person's
// turn again. The count needs nothing from the agent: it follows what `AgentWake` says is
// handed over. `acm status` adds what the document can't show: an agent often writes all
// its answers in one go, and may still be at work after the last one. In memory only, as
// the sent state is.

import type { AgentProgress } from "../lib/types";

export const STATUS_NOTE_MAX = 80;

export class ProgressTracker {
  private now: AgentProgress | null = null;
  /** The threads waiting on the agent at the last look, by id. */
  private pending: string[] = [];
  /** The agent said it is working: its last answer is then not the end. */
  private agentSaysWorking = false;

  constructor(private readonly clock: () => Date = () => new Date()) {}

  current(): AgentProgress | null {
    return this.now;
  }

  /** Work was handed over; the threads `pending` now wait on the agent. It joins the round
   *  while some of that still waits, and starts a new one after: an agent that forgot to
   *  say it was ready is not "working" for ever. */
  handedOver(pending: string[]): void {
    const underWay = this.pending.length > 0 ? this.now : null;
    const answered = underWay?.answered ?? 0;
    this.set({ state: "working", sent: answered + pending.length, answered, by: underWay?.by ?? null, note: underWay?.note ?? null });
    if (!underWay) this.agentSaysWorking = false;
    this.pending = pending;
  }

  /** The document changed: `pending` threads wait on the agent, and `unsent` ones wait for
   *  a Send. A thread the person writes in again goes from the first to the second: it is
   *  no longer part of the round, not answered. */
  look(pending: string[], unsent: string[]): void {
    const gone = this.pending.filter((id) => !pending.includes(id));
    const takenBack = gone.filter((id) => unsent.includes(id)).length;
    this.pending = pending;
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
