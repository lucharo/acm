// ── Past threads (#108) ────────────────────────────────────────────────────────
// The discussions that are no longer in the document, read from its decision log: what each
// was about and every comment in it. Used by `acm threads --resolved`.

import { commentKey, scanTokens } from "./criticmarkup";
import { eventPlace, likeKey, OUTSIDE_EDIT, threadPlaces, threadsLike, without, type DecisionAction, type DecisionComment, type DecisionEvent } from "./decision";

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

interface Left {
  event: DecisionEvent;
  comments: DecisionComment[];
}

/** `threads`, newest first, without those that are in the document again (undone, or put
 *  back): together and in the same place, since many threads hold the same few words
 *  ("please suggest an edit"). Of threads that say the same on the same text it can only
 *  tell how many are back, from how many were open after each one went. A longer thread is
 *  looked for first, and what it holds is not also a shorter one that says part of it. */
function stillGone<T extends Left>(threads: readonly T[], content: string): T[] {
  const open = threadPlaces(content);
  const alike = new Map<string, T[]>();
  for (const thread of threads) {
    const key = likeKey(thread.event, thread.comments);
    alike.set(key, [...(alike.get(key) ?? []), thread]);
  }
  const gone = new Set<T>();
  const longestFirst = [...alike.values()].sort((a, b) => b[0].comments.length - a[0].comments.length);
  for (const like of longestFirst) {
    const left = like.map(({ event }) => event.alike ?? 0); // open after each one went
    const openNow = threadsLike(open, eventPlace(like[0].event), like[0].comments);
    const back = Math.max(0, openNow - Math.min(...left));
    for (let n = 0; n < back; n += 1) {
      const at = open.findIndex((one) => threadsLike([one], eventPlace(like[0].event), like[0].comments) > 0);
      if (at < 0) break;
      const { thread } = open[at];
      open[at] = { ...open[at], thread: { ...thread, comments: without(thread.comments, commentKey, like[0].comments.map(commentKey)) } };
    }
    // There were never more of them than this, however often one was resolved and asked again.
    const most = Math.max(...left) + 1;
    for (const thread of back ? like.slice(back, back + Math.max(0, most - openNow)) : like) gone.add(thread);
  }
  return threads.filter((thread) => gone.has(thread));
}

/** How long after a write an editor may still record it as an outside edit. It looks at the
 *  file every second while a page is open; asking the same again on the same text takes a
 *  person longer. A thread resolved, restored and removed again within that minute is
 *  listed once, as resolved. */
const SAME_WRITE_MS = 60_000;

/** Events that only repeat what another one tells: an editor that is just starting can see
 *  the agent's own write as an outside edit, and record its comments once more. All of it
 *  was told then, by records that each tell only of it: a shorter thread that went by itself
 *  says part of what a longer one said, and is another thread. */
function repeats(threads: readonly Left[]): Set<DecisionEvent> {
  const outside = ({ event }: Left) => event.action === "delete" && event.actor === OUTSIDE_EDIT;
  // With how many like it stayed open: the next one to go of two alike is another thread.
  const placeOf = ({ event }: Left) => `${event.alike ?? 0} ${eventPlace(event)}`;
  const told = new Map<string, Left[]>();
  for (const thread of threads) {
    if (!outside(thread)) told.set(placeOf(thread), [...(told.get(placeOf(thread)) ?? []), thread]);
  }
  const again = threads.filter((thread) => {
    if (!outside(thread)) return false;
    const time = Date.parse(thread.event.timestamp);
    const said = thread.comments.map(commentKey);
    const parts = (told.get(placeOf(thread)) ?? []).filter(
      ({ event, comments }) =>
        Math.abs(time - Date.parse(event.timestamp)) < SAME_WRITE_MS && without(comments, commentKey, said).length === 0,
    );
    return without(thread.comments, commentKey, parts.flatMap(({ comments }) => comments.map(commentKey))).length === 0;
  });
  return new Set(again.map((thread) => thread.event));
}

/** Newest first. A thread that is back in the document (undone, or put back) is not past;
 *  `search` keeps those that hold every word, in the text, a comment, a name or the date. */
export function pastThreads(events: readonly DecisionEvent[], content: string, search: readonly string[] = []): PastThread[] {
  const words = search.flatMap((text) => text.toLowerCase().split(/\s+/)).filter(Boolean);
  const threads = events
    .map((event) => ({ event, comments: commentsOf(event) }))
    .filter(({ comments }) => comments.length > 0)
    .reverse()
    // A record that was written late, after a failed attempt, still goes where it belongs.
    .sort((a, b) => b.event.timestamp.localeCompare(a.event.timestamp));
  const repeated = repeats(threads);
  return stillGone(threads.filter(({ event }) => !repeated.has(event)), content)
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
    });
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
