// ── Past threads (#108) ────────────────────────────────────────────────────────
// The discussions that are no longer in the document, read from its decision log: what each
// was about and every comment in it. Used by `acm threads --resolved` and the editor's
// Resolved list, which can put one back.

import { acceptedMarkdown, commentKey, type CommentToken, formatComment, groupCards, inLiteral, scanTokens, spanCommentEdit, wrappableSpan } from "./criticmarkup";
import type { CommentThread } from "./types";
import { threadOrder, eventPlace, isApplied, isElsewhere, likeKey, OUTSIDE_EDIT, talkOf, openLike, standsIn, threadPlaces, threadsLike, timesIn, without, type DecisionAction, type DecisionComment, type DecisionEvent } from "./decision";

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
    const { event, comments } = like[0];
    // Open after each one went, without the longer ones that say as much and went since.
    const left = like.map((thread) => {
      const since = threads.slice(0, threads.indexOf(thread)).filter((later) => gone.has(later) && !like.includes(later) && eventPlace(later.event) === eventPlace(event));
      return Math.max(0, (thread.event.alike ?? 0) - since.reduce((sum, later) => sum + timesIn(later, comments), 0));
    });
    const talk = talkOf(event, comments);
    const inPlace = (said: readonly DecisionComment[]) => (one: (typeof open)[number]) => said.length > 0 && threadsLike([one], eventPlace(event), said) > 0;
    const elsewhere = isElsewhere(event, talk, content);
    const openNow = openLike(open, event, comments, content);
    // Not more than there are: another one that is back on no text is that of other words.
    const back = Math.min(like.length, Math.max(0, openNow - Math.min(...left)));
    for (let n = 0; n < back; n += 1) {
      let at = open.findIndex(inPlace(comments));
      const held = at < 0 ? talk : comments;
      if (at < 0) at = open.findIndex(inPlace(talk));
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
  return !standsIn(content, eventPlace(event)) && !(event.anchor && event.resultingText?.trim() && standsIn(content, event.resultingText));
}

/** The edit that puts a past thread back on its text, or null when nothing of it is left to
 *  put back. Of several places with that text it takes the one nearest to where it was, also
 *  when another thread is there now. `atEnd`: the text has gone, so the thread goes at the end
 *  of the document, on no text. `at` is where its first comment then starts. */
export function putBackEdit(
  content: string,
  event: DecisionEvent,
  decided: readonly DecisionEvent[] = [], // all there were, which tell the order in a thread
): { from: number; to: number; insert: string; atEnd: boolean; at: number } | null {
  const talk = talkOf(event, commentsOf(event));
  if (talk.length === 0) return null;
  const marker = talk.map((comment) => formatComment(comment.author ?? "", comment.body)).join("");
  const put = (edit: { from: number; to: number; insert: string }, atEnd = false) => ({ ...edit, atEnd, at: edit.from + edit.insert.lastIndexOf(marker) });
  const was = event.target.beforeFrom ?? 0;
  const add = (at: number) => put({ from: at, to: at, insert: marker });
  // Each comment of a thread goes back in its turn: a request that was answered stays before its
  // answer. Any decision on that thread that names two says which of them came first.
  const said = commentsOf(event);
  const unnamed = threadOrder(talk);
  const names = talk.map((comment, i) => event.thread?.[event.turns?.[said.indexOf(comment)] ?? -1] ?? unnamed[i]);
  const orders = [event, ...decided].flatMap(({ thread }) => (thread ? [thread] : []));
  const join = (comments: readonly CommentToken[]) => {
    const there = threadOrder(comments);
    const spot = (name: string) => {
      const order = (other: string) => {
        const both = orders.find((one) => one.includes(name) && one.includes(other));
        return both ? both.indexOf(other) - both.indexOf(name) : 0;
      };
      const before = there.findLastIndex((other) => order(other) < 0);
      const after = there.findIndex((other) => order(other) > 0);
      return before >= 0 ? comments[before].to : after >= 0 ? comments[after].from : comments.at(-1)!.to;
    };
    const spots = names.map(spot);
    const [from, to] = [Math.min(...spots), Math.max(...spots)];
    let insert = "";
    let done = from;
    const inOrder = talk.map((comment, i) => ({ comment, spot: spots[i] })).sort((x, y) => x.spot - y.spot);
    for (const { comment, spot: next } of inOrder) {
      insert += content.slice(done, next) + formatComment(comment.author ?? "", comment.body);
      done = next;
    }
    return { from, to, insert, atEnd: false, at: from };
  };

  const became = event.resultingText ?? "";
  for (const text of event.anchor ? (isApplied(event) ? [became, event.anchor] : [event.anchor, became]) : []) {
    if (!text.trim()) continue;
    const places: number[] = [];
    for (let at = content.indexOf(text); at >= 0; at = content.indexOf(text, at + 1)) places.push(at);
    const open = threadPlaces(content).filter(({ anchor }) => anchor === text);
    // A reply went from behind the others, which may be long: a place reaches to its thread's end.
    const away = (at: number) => {
      const on = open.find(({ thread }) => thread.from >= at && !content.slice(at + text.length + 3, thread.from).trim());
      return Math.max(0, at - was, was - (on?.thread.to ?? at));
    };
    for (const at of places.sort((a, b) => away(a) - away(b))) {
      const end = at + text.length;
      if (wrappableSpan(content, at, end)) return put(spanCommentEdit(content, at, end, marker));
      if (inLiteral(content, at)) continue; // an example in code
      if (!content.startsWith("{==", at - 3) || !content.startsWith("==}", end)) continue;
      const there = open.find(({ thread }) => thread.from >= end + 3); // on that very text
      if (there && !content.slice(end + 3, there.thread.from).trim()) return join(there.thread.comments);
      if (!content.startsWith("==}", end + 3)) return add(end + 3); // its highlight is there without it
    }
  }
  if (event.change) {
    const [card] = groupCards(scanTokens(content), content)
      .flatMap((one) => (one.kind === "suggestion" && one.suggestion.raw === event.change && !inLiteral(content, one.suggestion.from) ? [one] : []))
      .sort((a, b) => Math.abs(a.suggestion.to - was) - Math.abs(b.suggestion.to - was));
    if (card) return card.comments.length > 0 ? join(card.comments) : add(card.suggestion.to);
  }
  if (!event.anchor && event.paragraph) {
    const paragraphs = [...content.matchAll(/[^\n][^]*?(?=\n[^\S\n]*\n|$(?![^]))/g)]
      .filter(([raw]) => {
        const read = acceptedMarkdown(raw);
        return read.ok && read.markdown.trim() === event.paragraph;
      })
      .map(({ 0: raw, index }) => ({ from: index, to: index + raw.trimEnd().length }))
      .filter(({ to }) => !inLiteral(content, to - 1) && !scanTokens(content).some((token) => token.from < to && to < token.to));
    const away = ({ from, to }: { from: number; to: number }) => Math.max(0, from - was, was - to);
    const [there] = paragraphs.sort((a, b) => away(a) - away(b));
    const others = !event.thread || !there ? undefined : threadPlaces(content).filter(({ anchor, thread }) => !anchor && there.from <= thread.from && thread.to <= there.to).sort((a, b) => away(a.thread) - away(b.thread))[0];
    if (others) return join(others.thread.comments);
    // After it, or before it when it stood there.
    if (there) return add(there.from === was && !inLiteral(content, was) ? was : there.to);
  }
  const end = content.trimEnd().length;
  const last = `${content.slice(0, end)}\n\n${marker}`;
  if (!inLiteral(last, end + 2)) return put({ from: end, to: end, insert: `\n\n${marker}` }, true);
  // A code block that never closes takes all that follows: it goes before that.
  let at = end;
  while (at > 0 && inLiteral(content, at - 1)) at -= 1;
  at = content.lastIndexOf("\n", at - 1) + 1;
  return put({ from: at, to: at, insert: `${at > 0 && !/\n[^\S\n]*\n$/.test(content.slice(0, at)) ? "\n" : ""}${marker}\n\n` }, true);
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
