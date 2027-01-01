// ── Past threads (#108) ────────────────────────────────────────────────────────
// The discussions that are no longer in the document, read from its decision log: what each
// was about and every comment in it. Used by `acm threads --resolved` and the editor's
// Resolved list, which can put one back.

import { acceptedMarkdown, commentKey, formatComment, inLiteral, scanTokens, spanCommentEdit, suggestionReplacement, wrappableSpan } from "./criticmarkup";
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

const isApplied = ({ action }: DecisionEvent) => action === "accept" || action === "apply" || action === "apply-resolve";

/** What would be put back: the conversation, without the one suggestion the decision applied. */
function talkOf(event: DecisionEvent, comments: readonly DecisionComment[]): DecisionComment[] {
  const applied = isApplied(event)
    ? comments.findIndex(
        ({ author, body }) =>
          suggestionReplacement(body) === (event.proposedText ?? event.resultingText) &&
          (event.proposer === undefined || author === event.proposer), // two can suggest the same
      )
    : -1;
  return comments.filter((_, i) => i !== applied);
}

/** The text of a document as it is searched for a place: what comments say is not in it. */
const withoutComments = (content: string) => content.replace(/\{>>[\s\S]*?<<\}/g, "");

/** Whether a thread stands by itself, as one put at the end of the document does. */
const isAlone = (content: string, { from, to }: { from: number; to: number }) =>
  /(^|\n[^\S\n]*\n)\s*$/.test(content.slice(0, from)) && /^[^\S\n]*($|\n\s*($|\n))/.test(content.slice(to));

/** Which open threads are a past one put back where its own words no longer are: on what
 *  they became, or by itself. One in another paragraph was always there. */
function isElsewhere({ event }: Left, talk: readonly DecisionComment[], content: string) {
  const about = eventPlace(event);
  const gone = !withoutComments(content).includes(about);
  return ({ thread, anchor, place }: ReturnType<typeof threadPlaces>[number]) =>
    talk.length > 0 &&
    place !== about &&
    (anchor ? anchor === event.resultingText : gone && isAlone(content, thread)) &&
    without(talk, commentKey, thread.comments.map(commentKey)).length === 0;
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
    const { event, comments } = like[0];
    const talk = talkOf(event, comments);
    const inPlace = (one: (typeof open)[number]) => threadsLike([one], eventPlace(event), comments) > 0;
    const elsewhere = isElsewhere(like[0], talk, content);
    const openNow = threadsLike(open, eventPlace(event), comments) + open.filter(elsewhere).length;
    const back = Math.max(0, openNow - Math.min(...left));
    for (let n = 0; n < back; n += 1) {
      let at = open.findIndex(inPlace);
      const held = at < 0 ? talk : comments;
      if (at < 0) at = open.findIndex(elsewhere);
      if (at < 0) break;
      const { thread } = open[at];
      open[at] = { ...open[at], thread: { ...thread, comments: without(thread.comments, commentKey, held.map(commentKey)) } };
    }
    // There were never more of them than this, however often one was resolved, undone and asked again.
    const most = Math.max(...left) + 1;
    for (const thread of like.slice(back, back + Math.max(0, most - openNow))) gone.add(thread);
  }
  return threads.filter((thread) => gone.has(thread));
}

/** Whether anything of it is left to put back: an applied suggestion alone is in the text. */
export const canPutBack = (event: DecisionEvent): boolean => talkOf(event, commentsOf(event)).length > 0;

/** Whether the text it was about has gone, with what that text became. */
export function textIsGone(content: string, event: DecisionEvent): boolean {
  const text = withoutComments(content);
  return !text.includes(eventPlace(event)) && !(event.anchor && event.resultingText?.trim() && text.includes(event.resultingText));
}

/** The edit that puts a past thread back on its text, or null when nothing of it is left to
 *  put back. Of several places with that text it takes the one nearest to where it was, also
 *  when another thread is there now. `atEnd`: the text has gone, so the thread goes at the end
 *  of the document, on no text. `key` is its first comment's. */
export function putBackEdit(
  content: string,
  event: DecisionEvent,
): { from: number; to: number; insert: string; atEnd: boolean; key: string } | null {
  const talk = talkOf(event, commentsOf(event));
  if (talk.length === 0) return null;
  const marker = talk.map((comment) => formatComment(comment.author ?? "", comment.body)).join("");
  const key = commentKey(talk[0]);
  const was = event.target.beforeFrom ?? 0;
  const nearest = (a: number, b: number) => Math.abs(a - was) - Math.abs(b - was);
  const add = (at: number) => ({ from: at, to: at, insert: marker, atEnd: false, key });

  const became = event.resultingText ?? "";
  for (const text of event.anchor ? (isApplied(event) ? [became, event.anchor] : [event.anchor, became]) : []) {
    if (!text.trim()) continue;
    const places: number[] = [];
    for (let at = content.indexOf(text); at >= 0; at = content.indexOf(text, at + 1)) places.push(at);
    const open = threadPlaces(content).filter(({ anchor }) => anchor === text);
    for (const at of places.sort(nearest)) {
      const end = at + text.length;
      if (wrappableSpan(content, at, end)) return { ...spanCommentEdit(content, at, end, marker), atEnd: false, key };
      if (!content.startsWith("{==", at - 3) || !content.startsWith("==}", end)) continue;
      const there = open.find(({ thread }) => thread.from >= end + 3); // on that very text
      if (there && !content.slice(end + 3, there.thread.from).trim()) return add(there.thread.to);
    }
  }
  if (!event.anchor && event.paragraph) {
    const ends = [...content.matchAll(/[^\n][^]*?(?=\n[^\S\n]*\n|$(?![^]))/g)]
      .filter(([raw]) => {
        const read = acceptedMarkdown(raw);
        return read.ok && read.markdown.trim() === event.paragraph;
      })
      .map(({ 0: raw, index }) => index + raw.trimEnd().length)
      .filter((end) => !inLiteral(content, end - 1) && !scanTokens(content).some((token) => token.from < end && end < token.to));
    if (ends.length > 0) return add(ends.sort(nearest)[0]);
  }
  const end = content.trimEnd().length;
  return { from: end, to: end, insert: `\n\n${marker}`, atEnd: true, key };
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

/** Those of `threads` that hold every word of `search`, in the text, a comment, a name or the date. */
export function searchPastThreads<T extends PastThread>(threads: readonly T[], search: readonly string[]): T[] {
  const words = search.flatMap((text) => text.toLowerCase().split(/\s+/)).filter(Boolean);
  return threads.filter((thread) => {
    const text = [thread.time, thread.by, thread.about, ...thread.comments.flatMap((c) => [c.author ?? "", c.body])]
      .join("\n")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** A past thread with the record it was read from: what `putBackEdit` needs. */
export interface PastThreadEvent {
  thread: PastThread;
  event: DecisionEvent;
}

/** Newest first. A thread that is back in the document (undone, or put back) is not past. */
export function pastThreads(events: readonly DecisionEvent[], content: string, search: readonly string[] = []): PastThread[] {
  return searchPastThreads(pastThreadEvents(events, content).map(({ thread }) => thread), search);
}

export function pastThreadEvents(events: readonly DecisionEvent[], content: string): PastThreadEvent[] {
  const threads = events
    .map((event) => ({ event, comments: commentsOf(event) }))
    .filter(({ comments }) => comments.length > 0)
    .reverse()
    // A record that was written late, after a failed attempt, still goes where it belongs.
    .sort((a, b) => b.event.timestamp.localeCompare(a.event.timestamp));
  const repeated = repeats(threads);
  return stillGone(threads.filter(({ event }) => !repeated.has(event)), content).map(({ event, comments }) => ({
    thread: { id: event.id, time: event.timestamp, action: event.action, by: event.actor, about: eventPlace(event), comments },
    event,
  }));
}

export const DONE: Record<DecisionAction, string> = {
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
