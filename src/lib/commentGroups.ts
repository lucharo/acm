// ── Grouped notes (#77) and edit requests (#76) ──────────────────────────────
// Both are conventions INSIDE a comment body, like `SUGGEST[g:id]:` (ADR 0003), so
// the file stays plain CriticMarkup and an older ACM shows them as ordinary text.
//
//   NOTE[g:facts]: Source: the 2024 annual report.   a plain note in group "facts"
//   please suggest an edit                            a request for an agent's SUGGEST

import {
  anchorHighlightFor,
  commentKey,
  groupThreads,
  inLiteral,
  isEditRequestBody,
  resolveAnchorEdit,
  scanTokens,
  suggestionGroupId,
  suggestionReplacement,
} from "./criticmarkup";
import type { DecisionEvent } from "./decision";
import { isComment, type CommentThread, type CommentToken, type CritToken } from "./types";

// Same id grammar as SUGGEST[g:id]; exactly one optional space after the colon,
// everything after it is the note.
const NOTE_PREFIX = /^\s*NOTE\[g:([^\]\s]+)\]: ?([\s\S]*)$/;

/** The group a plain note belongs to (`NOTE[g:facts]: …` → "facts"), else null. */
export function noteGroupId(body: string): string | null {
  return body.match(NOTE_PREFIX)?.[1] ?? null;
}

/** A note's text without its group tag; any other body is returned unchanged. */
export function noteText(body: string): string {
  const m = body.match(NOTE_PREFIX);
  return m ? m[2] : body;
}

/** Re-attach a note's group tag after its text was edited. */
export function withNoteGroup(groupId: string | null, text: string): string {
  return groupId ? `NOTE[g:${groupId}]: ${text}` : text;
}

/** What is said about a group as a whole (#97), its reason and the answers to it: a
 *  `NOTE[g:id]` in a thread that already holds one of the group's edits or notes. The
 *  first note of a group in a thread of its own is a member, not talk. */
export function groupTalk<T extends Pick<CommentThread, "comments">>(threads: readonly T[], groupId: string): CommentToken[] {
  return threads.flatMap(({ comments }) => {
    const notes = comments.filter((c) => noteGroupId(c.body) === groupId);
    return holdsEditOf(comments, groupId) ? notes : notes.slice(1);
  });
}

function holdsEditOf(comments: readonly CommentToken[], groupId: string): boolean {
  return comments.some((c) => suggestionGroupId(c.body) === groupId);
}

/** The thread a reply to the whole group goes in: the one already holding its talk,
 *  else the group's first. Null when the group has no member. */
export function groupThread<T extends Pick<CommentThread, "comments">>(threads: readonly T[], groupId: string): T | null {
  return (
    threads.find((thread) => groupTalk([thread], groupId).length > 0) ??
    threads.find(({ comments }) => comments.some((c) => suggestionGroupId(c.body) === groupId || noteGroupId(c.body) === groupId)) ??
    null
  );
}

/** The comments of a document, without those an example in code shows. */
export const liveComments = (content: string): CommentToken[] =>
  scanTokens(content).filter((token): token is CommentToken => isComment(token) && !inLiteral(content, token.from));

/** `threadEnd`: where a thread that the edit moves ends in `insert` (`spanCommentEdit`). */
type RangedEdit = { from: number; to: number; insert: string; threadEnd?: number };

/** The groups a comment's thread stands for, by the edits and notes in it. */
export function groupIdsOf(comments: readonly Pick<CommentToken, "body">[]): string[] {
  return [...new Set(comments.flatMap((c) => suggestionGroupId(c.body) ?? noteGroupId(c.body) ?? []))];
}

/** `plans` that decide some of a group, with what was said about the whole of it kept (#97):
 *  it stands in the thread of one member, and would go with that one, or stay behind alone
 *  and read as a note of the group. It moves to a member that none of the plans decides;
 *  when there is none, the discussion goes as the edits say. Each plan's decisions are told
 *  where their result now is, and say of the moved comments that they moved, not that they went. */
export function keepGroupTalk<P extends { edits: RangedEdit[]; events: DecisionEvent[] }>(content: string, plans: readonly P[]): P[] {
  const threads = groupThreads(liveComments(content), content);
  const edits = plans.flatMap((plan, index) => plan.edits.map((old) => ({ index, old, edit: { ...old }, unwrapped: false, repeated: false, talk: [] as CommentToken[] })));
  const covering = (thread: CommentThread) => edits.find(({ old }) => old.from <= thread.from && thread.to <= old.to);
  /** The edit that covers a thread, or ends with it: nothing can be added after that one. */
  const changing = (thread: CommentThread) =>
    covering(thread) ?? edits.find(({ old }) => old.from < old.to && old.to === thread.to);
  const moved: { index: number; edit: RangedEdit | null }[] = []; // null: it went in an edit that is there
  for (const thread of threads) {
    const taken = covering(thread);
    if (!taken) continue;
    for (const group of groupIdsOf(thread.comments)) {
      const talk = groupTalk([thread], group);
      const about = new Set(groupTalk(threads, group).map((c) => c.raw));
      const isMember = (c: CommentToken) => groupIdsOf([c])[0] === group && !about.has(c.raw);
      const holdsMember = (text: string) => liveComments(text).some(isMember);
      // A reply to the group that the same write adds there goes along.
      const replies = edits.filter(
        ({ old }) => old.from === old.to && old.from === thread.to && groupIdsOf(liveComments(old.insert))[0] === group && groupTalk([{ comments: [...thread.comments, ...liveComments(old.insert)] }], group).length > talk.length,
      );
      if (talk.length + replies.length === 0 || holdsMember(taken.edit.insert)) continue;
      // Else one that is changed too, and still holds one of the group's edits after that.
      const others = threads.filter((t) => t !== thread && groupIdsOf(t.comments).includes(group));
      const heir = others.find((t) => !changing(t));
      const partly = heir ? undefined : others.flatMap((t) => {
        const e = changing(t)!;
        const outside = t.comments.some((c) => isMember(c) && (c.to <= e.old.from || c.from >= e.old.to));
        return e !== taken && (outside || holdsMember(e.edit.insert)) ? [e] : [];
      })[0];
      // Else an edit or a note the same write adds to the group. A reply is no new note.
      const added = (e: (typeof edits)[number]) =>
        e !== taken && e.old.insert.endsWith("<<}") && liveComments(e.old.insert).some(
          (c) =>
            (suggestionGroupId(c.body) === group || (noteGroupId(c.body) === group && !about.has(c.raw) && (e.old.from < e.old.to || !content.slice(0, e.old.from).endsWith("<<}")))),
        );
      const last = partly ?? (heir ? undefined : edits.find(added));
      if (!heir && !last) continue;
      const before = taken.edit.insert;
      for (const { raw } of talk) {
        // The comment itself, not an example in the new wording that reads the same.
        const there = liveComments(taken.edit.insert).findLast((c) => c.raw === raw);
        if (there) taken.edit.insert = taken.edit.insert.slice(0, there.from) + taken.edit.insert.slice(there.to);
      }
      // Nothing else was said there: the words need no highlight any more.
      const bare = taken.edit.insert !== before && /^\{==([\s\S]*)==\}$/.exec(taken.edit.insert);
      if (bare && !bare[1].includes("==}")) {
        taken.edit.insert = bare[1];
        taken.unwrapped = true;
      }
      taken.talk.push(...talk);
      // The same reply twice is written once, and the later one is left without an edit.
      const said = [...talk.map((c) => c.raw), ...new Set(replies.map(({ old }) => old.insert))].join("");
      for (const [i, reply] of replies.entries()) {
        reply.edit.insert = "";
        reply.repeated = replies.findIndex(({ old }) => old.insert === reply.old.insert) < i;
      }
      if (last) {
        const { edit } = last;
        const end = (partly && edit.threadEnd) ?? edit.insert.length;
        edit.insert = edit.insert.slice(0, end) + said + edit.insert.slice(end);
        if (edit.threadEnd !== undefined && end <= edit.threadEnd) edit.threadEnd += said.length;
      }
      // What two threads leave to the same one goes there in one piece, in their order.
      const there = heir && moved.find(({ edit }) => edit?.from === heir.to)?.edit;
      if (there) there.insert += said;
      moved.push({ index: taken.index, edit: heir && !there ? { from: heir.to, to: heir.to, insert: said } : null });
    }
  }
  if (moved.length === 0) return [...plans];
  return plans.map((plan, index) => {
    const mine = edits.filter((e) => e.index === index);
    const added = moved.flatMap((m) => (m.index === index && m.edit ? [m.edit] : []));
    return {
      ...plan,
      edits: [...mine.filter((e) => !e.repeated).map((e) => e.edit), ...added].sort((a, b) => a.from - b.from),
      events: plan.events.map((event) => {
        // A resolved thread is named, not placed.
        const thread = threads.find((t) => t.id === event.target.threadId);
        const { beforeFrom = thread?.from ?? 0, beforeTo = thread?.to ?? 0, afterFrom, afterTo } = event.target;
        const own = mine.find(({ old }) => old.from <= beforeFrom && beforeTo <= old.to);
        const before = mine.filter(({ old }) => old.to <= beforeFrom);
        const shift =
          before.reduce((sum, { old, edit }) => sum + edit.insert.length - old.insert.length, 0) +
          added.filter((edit) => edit.to <= beforeFrom).reduce((sum, edit) => sum + edit.insert.length, 0) -
          (own?.unwrapped ? 3 : 0);
        const stays = (own?.talk ?? []).map(commentKey);
        const comments = event.comments?.filter((comment) => {
          const at = stays.indexOf(commentKey(comment));
          if (at >= 0) stays.splice(at, 1);
          return at < 0;
        });
        const { comments: _, ...rest } = event;
        return {
          ...rest,
          target: {
            ...event.target,
            ...(afterFrom === undefined ? {} : { afterFrom: afterFrom + shift }),
            ...(afterTo === undefined ? {} : { afterTo: afterTo + shift }),
          },
          ...(comments?.length ? { comments } : {}),
          ...(own?.talk.length ? { moved: own.talk.map(({ author, body }) => ({ author, body })) } : {}),
        };
      }),
    };
  });
}

/** `plan`, which deletes one comment: when that was its thread's last edit or note of a group,
 *  what the thread still says about the whole group moves on, as when the edit is decided. */
export function deleteFromGroup(content: string, plan: { edit: RangedEdit; event: DecisionEvent }): { edits: RangedEdit[]; event: DecisionEvent } {
  const { edit, event } = plan;
  const thread = groupThreads(liveComments(content), content).find((t) => t.from <= edit.from && edit.to <= t.to);
  if (!thread) return { edits: [edit], event };
  const insert = content.slice(thread.from, edit.from) + edit.insert + content.slice(edit.to, thread.to);
  const talk = groupIdsOf(thread.comments).flatMap((group) => groupTalk([thread], group));
  // With nothing else said there, the words need no highlight any more.
  const all = thread.comments.every((c) => (edit.from <= c.from && c.to <= edit.to) || talk.includes(c));
  const whole = all ? resolveAnchorEdit(content, thread.from, thread.to) : { from: thread.from, to: thread.to, insert };
  const [kept] = keepGroupTalk(content, [{ edits: [whole], events: [event] }]);
  return kept.events[0].moved ? { edits: kept.edits, event: kept.events[0] } : { edits: [edit], event };
}

/** A group's id as a heading: `one-name` reads "One name". */
export function groupTitle(groupId: string): string {
  const words = groupId.replace(/[-_]+/g, " ").trim() || groupId;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A review group as one card sees it: its id and how many edits and notes share it. */
export interface ReviewGroupInfo {
  id: string;
  edits: number;
  notes: number;
}

/** One grouped note, flattened for the group surface: the thread it opens (Resolve
 *  all strips it) and the span it is about (the row's jump target). */
export interface GroupNoteMember {
  commentId: string;
  threadId: string;
  threadFrom: number;
  threadTo: number;
  anchorFrom: number;
  anchorTo: number;
  anchorText: string | null; // null → a point note with no highlighted span
  author: string | null;
  text: string;
}

/** groupId → its notes in document order. A thread counts once per group, at its
 *  first tagged comment, and not at all when it holds one of the group's edits: a note
 *  there is about the whole group (see {@link groupTalk}). */
export function noteGroupMembers(
  content: string,
  tokens: CritToken[] = scanTokens(content),
  threads?: CommentThread[],
): Map<string, GroupNoteMember[]> {
  const comments = tokens.filter((t): t is CommentToken => t.type === "comment");
  const allThreads = threads ?? groupThreads(comments, content);
  const out = new Map<string, GroupNoteMember[]>();
  for (const thread of [...allThreads].sort((a, b) => a.from - b.from)) {
    if (inLiteral(content, thread.from)) continue; // an example in code
    const seen = new Set<string>();
    for (const comment of thread.comments) {
      const groupId = noteGroupId(comment.body);
      if (!groupId || seen.has(groupId) || holdsEditOf(thread.comments, groupId)) continue;
      seen.add(groupId);
      const hl = anchorHighlightFor(content, thread.comments[0], tokens);
      const anchored = hl?.type === "highlight" ? hl : null;
      const list = out.get(groupId) ?? [];
      list.push({
        commentId: comment.id,
        threadId: thread.id,
        threadFrom: thread.from,
        threadTo: thread.to,
        anchorFrom: anchored ? anchored.from + 3 : thread.from,
        anchorTo: anchored ? anchored.to - 3 : thread.to,
        anchorText: anchored ? anchored.inner : null,
        author: comment.author,
        text: noteText(comment.body),
      });
      out.set(groupId, list);
    }
  }
  return out;
}

/** Resolve every note thread of `groupId` as one batch of ranged edits in original
 *  coordinates (one transaction, one undo). `threads` are the resolved threads, for
 *  the decision log. A thread whose resolve range overlaps an earlier one is left
 *  open and counted in `skipped`. `unticked` (#25) holds the group's row ids left
 *  out: those notes stay open. */
export function noteGroupResolveEdits(
  content: string,
  groupId: string,
  unticked?: ReadonlySet<string>,
): {
  edits: { from: number; to: number; insert: string }[];
  threads: CommentThread[];
  skipped: number;
} {
  const tokens = scanTokens(content);
  const comments = tokens.filter((t): t is CommentToken => t.type === "comment");
  const threads = groupThreads(comments, content);
  const members = (noteGroupMembers(content, tokens, threads).get(groupId) ?? []).filter(
    (m) => !unticked?.has(m.commentId),
  );
  const planned = members
    .map((m) => {
      const thread = threads.find((t) => t.id === m.threadId)!;
      return { thread, edit: resolveAnchorEdit(content, thread.from, thread.to) };
    })
    .sort((a, b) => a.edit.from - b.edit.from);
  const kept: typeof planned = [];
  let skipped = 0;
  for (const p of planned) {
    const prev = kept[kept.length - 1];
    if (prev && p.edit.from < prev.edit.to) skipped += 1;
    else kept.push(p);
  }
  return { edits: kept.map((p) => p.edit), threads: kept.map((p) => p.thread), skipped };
}

// ── Edit requests (#76) ───────────────────────────────────────────────────────

export { EDIT_REQUEST_TEXT } from "./criticmarkup";

/** A thread is waiting on an agent's edit when it holds an edit request with no
 *  SUGGEST after it. A SUGGEST answers the request; a later request re-opens it. */
export function threadEditRequested(thread: Pick<CommentThread, "comments">): boolean {
  let waiting = false;
  for (const comment of thread.comments) {
    if (suggestionReplacement(comment.body) !== null) waiting = false;
    else if (isEditRequestBody(comment.body)) waiting = true;
  }
  return waiting;
}
