// ── Past threads (#108) ────────────────────────────────────────────────────────
// The discussions that are no longer in the document, read from its decision log: what each
// was about and every comment in it. Used by `acm threads --resolved`.

import { commentKey, scanTokens } from "./criticmarkup";
import { eventPlace, threadPlaces, type DecisionAction, type DecisionComment, type DecisionEvent } from "./decision";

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
 *  many threads hold the same few words ("please suggest an edit"). */
function reopened(content: string): (event: DecisionEvent, comments: DecisionComment[]) => boolean {
  const open = threadPlaces(content).map(({ thread, place }) => ({ place, keys: thread.comments.map(commentKey) }));
  return (event, comments) =>
    open.some(({ place, keys }) => place === eventPlace(event) && comments.every((c) => keys.includes(commentKey(c))));
}

/** Whether another event already tells what became of these comments. A removal seen from
 *  outside can be a decision's own write: an editor that is just starting sees both. */
function toldElsewhere(events: readonly DecisionEvent[], event: DecisionEvent): boolean {
  if (event.action !== "delete") return false;
  const place = eventPlace(event);
  const keys = commentsOf(event).map(commentKey);
  return events.some((other) => {
    if (other.action === "delete" || eventPlace(other) !== place) return false;
    const told = commentsOf(other).map(commentKey);
    return keys.every((key) => told.includes(key));
  });
}

/** Newest first. A thread that is back in the document (undone, or put back) is not past;
 *  `search` keeps those that hold every word, in the text, a comment, a name or the date. */
export function pastThreads(events: readonly DecisionEvent[], content: string, search: readonly string[] = []): PastThread[] {
  const isOpen = reopened(content);
  const words = search.flatMap((text) => text.toLowerCase().split(/\s+/)).filter(Boolean);
  return events
    .flatMap((event) => {
      const comments = commentsOf(event);
      if (comments.length === 0 || isOpen(event, comments) || toldElsewhere(events, event)) return [];
      const about = eventPlace(event);
      return [{ id: event.id, time: event.timestamp, action: event.action, by: event.actor, about, comments }];
    })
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
