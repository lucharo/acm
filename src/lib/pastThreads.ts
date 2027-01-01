// ── Past threads (#108) ────────────────────────────────────────────────────────
// The discussions that are no longer in the document, read from its decision log: what each
// was about and every comment in it. Used by `acm threads --resolved`.

import { commentKey, scanTokens } from "./criticmarkup";
import { eventPlace, OUTSIDE_EDIT, threadPlaces, threadsLike, type DecisionAction, type DecisionComment, type DecisionEvent } from "./decision";

export interface PastThread {
  id: string;
  time: string;
  action: DecisionAction;
  by: string;
  /** The text it was on, or the paragraph around it when it was on none. */
  about: string;
  comments: DecisionComment[];
}

/** An event from before comments were recorded still has them in the text it took out. */
function commentsOf(event: DecisionEvent): DecisionComment[] {
  if (event.comments) return event.comments;
  return scanTokens(event.originalText ?? "").flatMap((token) =>
    token.type === "comment" ? [{ author: token.author, body: token.body }] : [],
  );
}

/** Whether an event's comments are in the document again, together and in the same place:
 *  many threads hold the same few words ("please suggest an edit"), and some of those that
 *  do on the same text were open all along. */
function reopened(content: string): (event: DecisionEvent, comments: DecisionComment[]) => boolean {
  const open = threadPlaces(content);
  return (event, comments) => threadsLike(open, eventPlace(event), comments) > (event.alike ?? 0);
}

/** How long after a write an editor may still record it as an outside edit. It looks at the
 *  file every second while a page is open; asking the same again on the same text takes a
 *  person longer. A thread resolved, restored and removed again within that minute is
 *  listed once, as resolved. */
const SAME_WRITE_MS = 60_000;

/** Events that only repeat what another one tells: an editor that is just starting can see
 *  the agent's own write as an outside edit, and record its comments once more. */
function repeats(threads: readonly { event: DecisionEvent; comments: DecisionComment[] }[]): Set<DecisionEvent> {
  const told = new Map<string, number[]>();
  // With how many like it stayed open: the next one to go of two alike is another thread.
  const keys = ({ event, comments }: (typeof threads)[number]) =>
    comments.map((comment) => `${event.alike ?? 0} ${eventPlace(event)}\u0000${commentKey(comment)}`);
  const outside = (event: DecisionEvent) => event.action === "delete" && event.actor === OUTSIDE_EDIT;
  for (const thread of threads) {
    if (outside(thread.event)) continue;
    for (const key of keys(thread)) told.set(key, [...(told.get(key) ?? []), Date.parse(thread.event.timestamp)]);
  }
  const again = threads.filter((thread) => {
    const time = Date.parse(thread.event.timestamp);
    return (
      outside(thread.event) &&
      keys(thread).every((key) => told.get(key)?.some((at) => Math.abs(time - at) < SAME_WRITE_MS))
    );
  });
  return new Set(again.map((thread) => thread.event));
}

/** Newest first. A thread that is back in the document (undone, or put back) is not past;
 *  `search` keeps those that hold every word, in the text, a comment, a name or the date. */
export function pastThreads(events: readonly DecisionEvent[], content: string, search: readonly string[] = []): PastThread[] {
  const isOpen = reopened(content);
  const words = search.flatMap((text) => text.toLowerCase().split(/\s+/)).filter(Boolean);
  const threads = events
    .map((event) => ({ event, comments: commentsOf(event) }))
    .filter(({ event, comments }) => comments.length > 0 && !isOpen(event, comments));
  const repeated = repeats(threads);
  return threads
    .filter(({ event }) => !repeated.has(event))
    .map(({ event, comments }) => ({
      id: event.id,
      time: event.timestamp,
      action: event.action,
      by: event.actor,
      about: eventPlace(event),
      comments,
    }))
    .filter((thread) => {
      const text = [thread.time, thread.by, thread.about, ...thread.comments.flatMap((c) => [c.author ?? "", c.body])]
        .join("\n")
        .toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .reverse()
    // A record that was written late, after a failed attempt, still goes where it belongs.
    .sort((a, b) => b.time.localeCompare(a.time));
}

const DONE: Record<DecisionAction, string> = {
  accept: "accepted",
  reject: "rejected",
  resolve: "resolved",
  delete: "removed",
  apply: "applied",
  "apply-resolve": "applied and resolved",
};

/** One thread as `acm threads --resolved` prints it, every comment in full. */
export function formatPastThread(thread: PastThread): string {
  const about = thread.about.replace(/\s+/g, " ").trim();
  return [
    `${thread.time.slice(0, 16).replace("T", " ")} UTC  ${DONE[thread.action]} by ${thread.by}`,
    ...(about ? [`  ⟦${about}⟧`] : []),
    ...thread.comments.map((c) => `  @${c.author ?? "?"}: ${c.body.trim().replace(/\n/g, "\n    ")}`),
  ].join("\n");
}
