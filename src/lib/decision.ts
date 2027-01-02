// Canonical audit model for review decisions. Both the browser and CLI emit this
// exact shape; the server persists it outside the published Markdown document.

import type { CommentThread, CommentToken, SuggestionToken } from "./types";
import { textChangeHunks } from "./merge";
import {
  groupCards,
  hashId,
  acceptedMarkdown,
  commentKey,
  groupThreads,
  inLiteral,
  resolveAnchorEdit,
  scanTokens,
  suggestionGroupId,
  suggestionGroupEdits,
  suggestionReplacement,
  suggestionThreadEdit,
  threadAnchorHighlightFor,
} from "./criticmarkup";

export const DECISION_ACTIONS = ["accept", "reject", "resolve", "delete", "apply", "apply-resolve"] as const;
export type DecisionAction = (typeof DECISION_ACTIONS)[number];

export const DECISION_SOURCES = ["gui", "cli"] as const;
export type DecisionSource = (typeof DECISION_SOURCES)[number];

export const DECISION_TARGET_KINDS = ["comment", "thread", "suggestion", "group"] as const;
export type DecisionTargetKind = (typeof DECISION_TARGET_KINDS)[number];

export interface DecisionTarget {
  kind: DecisionTargetKind;
  /** Stable content-derived identity used by the review surface. */
  id: string;
  threadId?: string;
  commentId?: string;
  groupId?: string;
  memberIds?: string[];
  /** Complete edit range in the document before the decision lands. */
  beforeFrom?: number;
  beforeTo?: number;
  /** Resulting accepted/rejected text range after the decision lands. */
  afterFrom?: number;
  afterTo?: number;
}

/** A comment as it read when a decision took it out of the document. */
export interface DecisionComment {
  author: string | null;
  body: string;
}

/**
 * One append-only record of a successful review decision. Text fields are
 * explicit `null` when they do not apply, so JSONL remains inspectable and every
 * producer emits the same complete shape.
 */
export interface DecisionEvent {
  id: string;
  timestamp: string;
  action: DecisionAction;
  actor: string;
  source: DecisionSource;
  target: DecisionTarget;
  anchor: string;
  originalText: string | null;
  proposedText: string | null;
  resultingText: string | null;
  /** Author of a structured suggestion. The reviewer remains `actor`. */
  proposer?: string | null;
  /** Every comment this decision took out of the document, in order. */
  comments?: DecisionComment[];
  /** Comments it took to another thread, which are still in the document. */
  moved?: DecisionComment[];
  /** For a comment on no highlighted text (`anchor` is ""): the paragraph it stood in. */
  paragraph?: string;
  /** For a comment of a thread that stays: all that were in it, as `threadOrder` names them,
   *  and which of them each of `comments` is. */
  thread?: string[];
  turns?: number[];
  /** For a comment on a tracked change: the change, as the document has it. */
  change?: string;
  /** How many other threads like it were open after it: with these comments on the same
   *  words, or with what is left of them where it would be put back. Set when the write is committed, from the text that is on disk then. */
  alike?: number;
}

/** Pending audit changes emitted alongside one editor document transaction. */
export interface DecisionQueueUpdate {
  enqueue: DecisionEvent[];
  cancel: DecisionEvent[];
}

export interface DecisionAuditReceipt {
  status: "persisted";
  decisionEventIds: string[];
}

export type DecisionEventDraft = Omit<DecisionEvent, "id" | "timestamp">;

const ACTIONS = new Set<string>(DECISION_ACTIONS);
const SOURCES = new Set<string>(DECISION_SOURCES);
const TARGET_KINDS = new Set<string>(DECISION_TARGET_KINDS);

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function nullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isDecisionTarget(value: unknown): value is DecisionTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const target = value as Record<string, unknown>;
  const validRange = (from: unknown, to: unknown) =>
    (from === undefined && to === undefined) ||
    (Number.isInteger(from) && Number.isInteger(to) && Number(from) >= 0 && Number(to) >= Number(from));
  return (
    typeof target.kind === "string" &&
    TARGET_KINDS.has(target.kind) &&
    typeof target.id === "string" &&
    target.id.length > 0 &&
    optionalString(target.threadId) &&
    optionalString(target.commentId) &&
    optionalString(target.groupId) &&
    (target.memberIds === undefined ||
      (Array.isArray(target.memberIds) && target.memberIds.every((id) => typeof id === "string" && id.length > 0))) &&
    validRange(target.beforeFrom, target.beforeTo) &&
    validRange(target.afterFrom, target.afterTo)
  );
}

function isDecisionComment(value: unknown): value is DecisionComment {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const comment = value as Record<string, unknown>;
  return nullableString(comment.author) && typeof comment.body === "string";
}

/** Exactly what createDecisionEvent stamps. Date.parse alone also takes "foo 12"
 * and 31 February, neither of which any ACM producer can have written. */
function isCanonicalTimestamp(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}

export function isDecisionEvent(value: unknown): value is DecisionEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  return (
    typeof event.id === "string" &&
    event.id.trim().length > 0 &&
    isCanonicalTimestamp(event.timestamp) &&
    typeof event.action === "string" &&
    ACTIONS.has(event.action) &&
    typeof event.actor === "string" &&
    event.actor.trim().length > 0 &&
    typeof event.source === "string" &&
    SOURCES.has(event.source) &&
    isDecisionTarget(event.target) &&
    typeof event.anchor === "string" &&
    nullableString(event.originalText) &&
    nullableString(event.proposedText) &&
    nullableString(event.resultingText) &&
    (event.proposer === undefined ||
      event.proposer === null ||
      (typeof event.proposer === "string" && event.proposer.trim().length > 0)) &&
    (event.comments === undefined || (Array.isArray(event.comments) && event.comments.every(isDecisionComment))) &&
    (event.moved === undefined || (Array.isArray(event.moved) && event.moved.every(isDecisionComment))) &&
    optionalString(event.paragraph) &&
    (event.turns === undefined || (Array.isArray(event.turns) && event.turns.every((one) => Number.isInteger(one)))) &&
    optionalString(event.change) &&
    (event.thread === undefined || (Array.isArray(event.thread) && event.thread.every((one) => typeof one === "string"))) &&
    (event.alike === undefined || typeof event.alike === "number")
  );
}

function defaultDecisionActor(source: DecisionSource): string {
  return source === "gui" ? "You" : "acm-cli";
}

/** Read an event already written by an earlier ACM version. New submissions
 * remain strict, but legacy whitespace-only actors are recoverable because the
 * source still provides an inspectable fallback identity. */
export function parsePersistedDecisionEvent(value: unknown): DecisionEvent | null {
  if (isDecisionEvent(value)) return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const event = value as Record<string, unknown>;
  if (
    typeof event.actor !== "string" ||
    event.actor.trim().length > 0 ||
    (event.source !== "gui" && event.source !== "cli")
  ) {
    return null;
  }
  const normalized = { ...event, actor: defaultDecisionActor(event.source) };
  return isDecisionEvent(normalized) ? normalized : null;
}

export function createDecisionEvent(draft: DecisionEventDraft): DecisionEvent {
  const actor = draft.actor.trim() || defaultDecisionActor(draft.source);
  return {
    id: globalThis.crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    ...draft,
    actor,
  };
}

const isCommentToken = (token: { type: string }): token is CommentToken => token.type === "comment";

/** The comments in the document that `edit` leaves out of what it writes back: `decided`,
 * the suggestion the decision is on, and any other that is gone. Of several that read the
 * same it is the later ones that stay, since Apply drops only the edit requests before
 * the suggestion. */
function commentsTakenOut(
  content: string,
  edit: { from: number; to: number; insert: string },
  decided?: CommentToken,
): CommentToken[] {
  const kept = scanTokens(edit.insert).filter(isCommentToken).map((comment) => comment.raw);
  return scanTokens(content)
    .filter(isCommentToken)
    .filter((comment) => comment.from >= edit.from && comment.to <= edit.to)
    .reverse()
    .filter((comment) => {
      if (comment.from === decided?.from) return true;
      const index = kept.indexOf(comment.raw);
      if (index >= 0) kept.splice(index, 1);
      return index < 0;
    })
    .reverse();
}

/** The `taken` comments as the log keeps them, with their places in a `thread` that stays. */
function takenRecord(taken: readonly CommentToken[], thread?: CommentThread): Pick<DecisionEvent, "comments" | "thread" | "turns"> {
  if (taken.length === 0) return {};
  const turns = taken.map(({ from }) => thread?.comments.findIndex((comment) => comment.from === from) ?? -1);
  const stays = thread && taken.length < thread.comments.length && !turns.includes(-1);
  return {
    comments: taken.map(({ author, body }) => ({ author, body })),
    ...(stays ? { thread: threadOrder(thread.comments), turns } : {}),
  };
}

/** The paragraph around `[from, to)` as a reader would see it, without that range and
 * without review markup. A comment on a line of its own belongs to the paragraph above. */
function paragraphAround(content: string, from: number, to: number): string {
  const paragraphs = (part: string) => part.split(/\n[^\S\n]*\n/);
  const read = (part: string) => {
    const accepted = acceptedMarkdown(part);
    if (accepted.ok) return paragraphs(accepted.markdown);
    // Broken markup somewhere: read paragraph by paragraph, so it spoils only its own.
    return paragraphs(part).map((paragraph) => {
      const alone = acceptedMarkdown(paragraph);
      return alone.ok ? alone.markdown : paragraph.replace(/\{>>[\s\S]*?<<\}/g, "");
    });
  };
  const above = read(content.slice(0, from));
  const below = read(content.slice(to));
  const around = `${above.at(-1)}${below[0]}`.trim();
  const filled = (paragraph: string) => paragraph.trim() !== "";
  return around || (above.findLast(filled) ?? below.find(filled) ?? "").trim();
}

function mapPositionThroughDocumentChange(
  before: string,
  after: string,
  position: number,
  association: -1 | 1,
): number | null {
  if (!Number.isInteger(position) || position < 0 || position > before.length) return null;
  let offset = 0;
  for (const hunk of textChangeHunks(before, after)) {
    if (hunk.beforeFrom === hunk.beforeTo && position === hunk.beforeFrom) {
      return association < 0 ? hunk.afterFrom : hunk.afterTo;
    }
    if (position <= hunk.beforeFrom) return position + offset;
    if (position < hunk.beforeTo) {
      return association < 0 ? hunk.afterFrom : hunk.afterTo;
    }
    if (position === hunk.beforeTo) return hunk.afterTo;
    offset = hunk.afterTo - hunk.beforeTo;
  }
  return position + offset;
}

function mapTargetRange(
  event: DecisionEvent,
  before: string,
  after: string,
  prefix: "before" | "after",
): DecisionEvent {
  const fromKey = `${prefix}From` as "beforeFrom" | "afterFrom";
  const toKey = `${prefix}To` as "beforeTo" | "afterTo";
  const from = event.target[fromKey];
  const to = event.target[toKey];
  if (from === undefined || to === undefined) return event;
  const mappedFrom = mapPositionThroughDocumentChange(before, after, from, 1);
  const mappedTo = from === to
    ? mappedFrom
    : mapPositionThroughDocumentChange(before, after, to, -1);
  if (mappedFrom === null || mappedTo === null) {
    const { [fromKey]: _from, [toKey]: _to, ...target } = event.target;
    return { ...event, target };
  }
  const normalizedTo = Math.max(mappedFrom, mappedTo);
  if (mappedFrom === from && normalizedTo === to) return event;
  return {
    ...event,
    target: { ...event.target, [fromKey]: mappedFrom, [toKey]: normalizedTo },
  };
}

/** Carry pending result coordinates through edits made before the debounced save. */
export function rebaseDecisionEventsAfterChange(
  events: readonly DecisionEvent[],
  before: string,
  after: string,
): DecisionEvent[] {
  if (before === after) return events as DecisionEvent[];
  return events.map((event) => mapTargetRange(event, before, after, "after"));
}

/** Each event with how many threads like the one it took were open after it. `after` is the
 *  text the write left: of events that took like threads in one write, the first had the
 *  others still to come, and those of `last` come after them all. */
function withLikeThreads(events: readonly DecisionEvent[], after: string, last: readonly DecisionEvent[] = []): DecisionEvent[] {
  if (!events.some((event) => event.comments?.length)) return [...events];
  const open = threadPlaces(after);
  const later = new Map<string, number>();
  for (const event of last) {
    const key = likeKey(event, event.comments ?? []);
    later.set(key, (later.get(key) ?? 0) + 1);
  }
  return [...events].reverse().map((event) => {
    if (!event.comments?.length) return event;
    const { alike: _, ...rest } = event;
    const key = likeKey(event, event.comments);
    const alike = openLike(open, event, event.comments, after) + (later.get(key) ?? 0);
    later.set(key, (later.get(key) ?? 0) + 1);
    return alike ? { ...rest, alike } : rest;
  }).reverse();
}

/** The same for two events that took threads that say the same in the same place. */
export const likeKey = (event: DecisionEvent, comments: readonly DecisionComment[]): string =>
  JSON.stringify([eventPlace(event), ...comments.map(commentKey).sort()]);

/** Rebase transaction-time coordinates onto the exact snapshots committed by the server. */
export function rebaseDecisionEventsForCommit(
  events: readonly DecisionEvent[],
  documents: { base: string; mine: string; theirs: string; committed: string },
): DecisionEvent[] {
  const afterRebased = rebaseDecisionEventsAfterChange(
    withLikeThreads(events, documents.committed),
    documents.mine,
    documents.committed,
  );
  return afterRebased.map((event) =>
    mapTargetRange(event, documents.base, documents.theirs, "before")
  );
}

/** A write is audit-complete only when the server explicitly acknowledges the
 * exact event ids it was asked to persist. This prevents a newer GUI/CLI from
 * silently trusting an older server that accepted the document but ignored the
 * decisionEvents field. */
export function decisionEventsAcknowledged(
  events: readonly DecisionEvent[],
  audit: { status?: unknown; decisionEventIds?: unknown } | null | undefined,
): boolean {
  if (events.length === 0) return true;
  return (
    audit?.status === "persisted" &&
    Array.isArray(audit.decisionEventIds) &&
    audit.decisionEventIds.length === events.length &&
    audit.decisionEventIds.every((id, index) => id === events[index].id)
  );
}

/** Build the shared event for native CriticMarkup insert/delete/substitute. */
export function inlineSuggestionDecision(
  token: SuggestionToken,
  mode: "accept" | "reject",
  actor: string,
  source: DecisionSource,
): DecisionEvent {
  let originalText: string;
  let proposedText: string;
  if (token.type === "insert") {
    originalText = "";
    proposedText = token.inner;
  } else if (token.type === "delete") {
    originalText = token.inner;
    proposedText = "";
  } else {
    originalText = token.oldText;
    proposedText = token.newText;
  }
  return createDecisionEvent({
    action: mode,
    actor,
    source,
    target: {
      kind: "suggestion",
      id: token.id,
      beforeFrom: token.from,
      beforeTo: token.to,
      afterFrom: token.from,
      afterTo: token.from + (mode === "accept" ? proposedText.length : originalText.length),
    },
    anchor: originalText || proposedText,
    originalText,
    proposedText,
    resultingText: mode === "accept" ? proposedText : originalText,
  });
}

/** Build the shared event for a SUGGEST-card decision, or null if its anchor no
 * longer resolves. `action` distinguishes CLI Accept from GUI Apply. */
export function structuredSuggestionDecision(
  content: string,
  comment: CommentToken,
  mode: "accept" | "reject",
  action: "accept" | "reject" | "apply" | "apply-resolve",
  actor: string,
  source: DecisionSource,
): DecisionEvent | null {
  const proposedText = suggestionReplacement(comment.body);
  if (proposedText === null) return null;
  const tokens = scanTokens(content);
  const comments = tokens.filter((token): token is CommentToken => token.type === "comment");
  const threads = groupThreads(comments, content);
  const thread = threads.find((candidate) => candidate.comments.some((item) => item.id === comment.id));
  const highlight = threadAnchorHighlightFor(content, comment, tokens, threads);
  if (!thread || !highlight || highlight.type !== "highlight") return null;
  const groupId = suggestionGroupId(comment.body);
  const discussion = action === "apply-resolve" ? "resolve-thread" : "keep-discussion";
  const edit = suggestionThreadEdit(content, comment, mode, discussion);
  if (!edit) return null;
  const resultingText = mode === "accept" ? proposedText : highlight.inner;
  const taken = takenRecord(commentsTakenOut(content, edit, comment), thread);
  const resultOffset = resultingText.length === 0 ? 0 : edit.insert.indexOf(resultingText);
  if (resultOffset < 0) return null;
  return createDecisionEvent({
    action,
    actor,
    source,
    target: {
      kind: "suggestion",
      id: comment.id,
      threadId: thread.id,
      ...(groupId ? { groupId } : {}),
      beforeFrom: edit.from,
      beforeTo: edit.to,
      afterFrom: edit.from + resultOffset,
      afterTo: edit.from + resultOffset + resultingText.length,
    },
    anchor: highlight.inner,
    originalText: highlight.inner,
    proposedText,
    resultingText,
    proposer: comment.author,
    ...taken,
  });
}

/** Events for exactly the group members that the shared edit planner will apply;
 * overlapping/unresolvable members are omitted alongside their skipped edits.
 * `unticked` leaves those member ids out of both (#25), as in suggestionGroupEdits. */
export function structuredSuggestionGroupDecisions(
  content: string,
  groupId: string,
  mode: "accept" | "reject",
  action: "accept" | "reject" | "apply" | "apply-resolve",
  actor: string,
  source: DecisionSource,
  unticked?: ReadonlySet<string>,
): DecisionEvent[] {
  const discussion = action === "apply-resolve" ? "resolve-thread" : "keep-discussion";
  const { edits } = suggestionGroupEdits(content, groupId, mode, discussion, unticked);
  const comments = scanTokens(content).filter(
    (token): token is CommentToken => token.type === "comment",
  );
  const remainingEdits = [...edits];
  return comments
    .filter((comment) => suggestionGroupId(comment.body) === groupId && !unticked?.has(comment.id))
    .flatMap((comment) => {
      const edit = suggestionThreadEdit(content, comment, mode, discussion);
      if (!edit) return [];
      const editIndex = remainingEdits.findIndex(
        (candidate) =>
          candidate.from === edit.from &&
          candidate.to === edit.to &&
          candidate.insert === edit.insert,
      );
      if (editIndex < 0) return [];
      remainingEdits.splice(editIndex, 1);
      const event = structuredSuggestionDecision(content, comment, mode, action, actor, source);
      if (!event || event.target.groupId !== groupId) return [];
      const shift = edits
        .filter((candidate) => candidate.to <= edit.from)
        .reduce((total, candidate) => total + candidate.insert.length - (candidate.to - candidate.from), 0);
      const localFrom = (event.target.afterFrom ?? edit.from) - edit.from;
      const localTo = (event.target.afterTo ?? edit.from) - edit.from;
      return [{
        ...event,
        target: {
          ...event.target,
          afterFrom: edit.from + shift + localFrom,
          afterTo: edit.from + shift + localTo,
        },
      }];
    });
}

/** The shared part of taking comments out of `[from, to)`: what they were about, what
 * they said, and the source before and after. */
function removalRecord(
  content: string,
  anchor: string,
  edit: { from: number; to: number; insert: string },
  thread?: CommentThread,
  comments: readonly CommentToken[] = commentsTakenOut(content, edit),
): Omit<DecisionEventDraft, "action" | "actor" | "source" | "target"> {
  const paragraph = anchor ? "" : paragraphAround(content, edit.from, edit.to);
  const change = anchor ? undefined : groupCards(scanTokens(content), content).find((card) =>
    card.kind === "suggestion" && card.comments.some(({ from }) => comments.some((comment) => comment.from === from)),
  );
  return {
    anchor,
    originalText: content.slice(edit.from, edit.to),
    proposedText: null,
    resultingText: edit.insert,
    ...takenRecord(comments, thread),
    ...(change?.kind === "suggestion" ? { change: change.suggestion.raw } : {}),
    ...(paragraph ? { paragraph } : {}),
  };
}

/** Build the shared event for resolving a whole thread. */
export function threadResolveDecision(
  content: string,
  thread: CommentThread,
  actor: string,
  source: DecisionSource,
): DecisionEvent {
  const root = thread.comments[0];
  const tokens = scanTokens(content);
  const highlight = root ? threadAnchorHighlightFor(content, root, tokens, [thread]) : null;
  const edit = resolveAnchorEdit(content, thread.from, thread.to);
  return createDecisionEvent({
    action: "resolve",
    actor,
    source,
    target: {
      kind: "thread",
      id: thread.id,
      threadId: thread.id,
      ...(root ? { commentId: root.id } : {}),
      beforeFrom: edit.from, // where to put it back
      beforeTo: edit.to,
    },
    ...removalRecord(
      content,
      highlight?.type === "highlight" ? highlight.inner : "",
      edit,
    ),
  });
}

/** Build the event for the overview's single-comment Resolve action. */
export function commentResolveDecision(
  content: string,
  comment: CommentToken,
  actor: string,
  source: DecisionSource,
): DecisionEvent {
  return singleCommentDecision("resolve", content, comment, resolveAnchorEdit(content, comment.from, comment.to), actor, source);
}

/** The edit that deletes one comment, and its event. The last comment on a highlight
 * takes the highlight with it; any other leaves the thread as it is. */
export function commentDeletion(
  content: string,
  comment: CommentToken,
  actor: string,
  source: DecisionSource,
): { edit: { from: number; to: number; insert: string }; event: DecisionEvent } {
  const thread = groupThreads(scanTokens(content).filter(isCommentToken), content).find((candidate) =>
    candidate.comments.some((item) => item.id === comment.id),
  );
  const edit =
    thread?.comments.length === 1
      ? resolveAnchorEdit(content, thread.from, thread.to)
      : { from: comment.from, to: comment.to, insert: "" };
  return { edit, event: singleCommentDecision("delete", content, comment, edit, actor, source) };
}

function singleCommentDecision(
  action: "resolve" | "delete",
  content: string,
  comment: CommentToken,
  edit: { from: number; to: number; insert: string },
  actor: string,
  source: DecisionSource,
): DecisionEvent {
  const tokens = scanTokens(content);
  const threads = groupThreads(tokens.filter(isCommentToken), content);
  const thread = threads.find((candidate) => candidate.comments.some((item) => item.id === comment.id));
  const highlight = threadAnchorHighlightFor(content, comment, tokens, threads);
  return createDecisionEvent({
    action,
    actor,
    source,
    target: {
      kind: "comment",
      id: comment.id,
      commentId: comment.id,
      ...(thread ? { threadId: thread.id } : {}),
      beforeFrom: edit.from, // where to put it back
      beforeTo: edit.to,
    },
    ...removalRecord(content, highlight?.type === "highlight" ? highlight.inner : "", edit, thread),
  });
}

/** Who an edit made outside ACM is recorded as. */
export const OUTSIDE_EDIT = "External edit";

/** The comments of a thread by name, to keep their order without their words. */
export function threadOrder(comments: readonly { author: string | null; body: string }[]): string[] {
  const names = comments.map((comment) => hashId(commentKey(comment)));
  return names.map((name, i) => `${name}.${names.slice(0, i).filter((one) => one === name).length}`);
}

/** What is left of `items` once one of each `taken` key is taken away. */
export function without<T>(items: readonly T[], key: (item: T) => string, taken: readonly string[]): T[] {
  const left = [...taken];
  return items.filter((item) => {
    const index = left.indexOf(key(item));
    if (index >= 0) left.splice(index, 1);
    return index < 0;
  });
}

interface OpenThread {
  thread: CommentThread;
  anchor: string;
  place: string;
}

/** Each thread in `content` with the place it is about, as its event records it: the text it
 * is on, or its paragraph when it is on none. Tells apart threads that say the same. */
export function threadPlaces(content: string): OpenThread[] {
  const tokens = scanTokens(content);
  const threads = groupThreads(tokens.filter(isCommentToken), content);
  // An example in code is no thread.
  return threads.filter((thread) => !inLiteral(content, thread.from)).map((thread) => {
    const highlight = threadAnchorHighlightFor(content, thread.comments[0], tokens, threads);
    const anchor = highlight?.type === "highlight" ? highlight.inner : "";
    return { thread, anchor, place: anchor || paragraphAround(content, thread.from, thread.to) };
  });
}

/** How many times a thread holds all of `comments`. */
export function timesIn(thread: { comments: readonly DecisionComment[] }, comments: readonly DecisionComment[]): number {
  const keys = thread.comments.map(commentKey);
  const wanted = comments.map(commentKey);
  const count = (all: string[], key: string) => all.filter((one) => one === key).length;
  return Math.min(...wanted.map((key) => Math.floor(count(keys, key) / count(wanted, key))));
}

/** How many times the `open` threads at `place` hold all of `comments`. */
export function threadsLike(open: readonly OpenThread[], place: string, comments: readonly DecisionComment[]): number {
  return open.reduce((sum, one) => sum + (one.place === place ? timesIn(one.thread, comments) : 0), 0);
}

export const isApplied = ({ action }: DecisionEvent) => action === "accept" || action === "apply" || action === "apply-resolve";

/** What would be put back: the conversation, without the one suggestion the decision applied. */
export function talkOf(event: DecisionEvent, comments: readonly DecisionComment[]): DecisionComment[] {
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
export const withoutComments = (content: string) => content.replace(/\{>>[\s\S]*?<<\}/g, "");

/** Whether a thread stands by itself, as one put at the end of the document does. */
const isAlone = (content: string, { from, to }: { from: number; to: number }) =>
  /(^|\n[^\S\n]*\n)\s*$/.test(content.slice(0, from)) && /^[^\S\n]*($|\n\s*($|\n))/.test(content.slice(to));

/** Whether `text` stands in the document, and not only in an example in code. */
export function standsIn(content: string, text: string): boolean {
  const read = withoutComments(content);
  for (let at = read.indexOf(text); at >= 0; at = read.indexOf(text, at + 1)) {
    if (!text || !inLiteral(read, at) || !inLiteral(read, at + text.length - 1)) return true;
  }
  return false;
}

/** Which open threads are a past one put back where it could not go on its own words: on
 *  what they became, or by itself. One in another paragraph was always there. */
export function isElsewhere(event: DecisionEvent, talk: readonly DecisionComment[], content: string) {
  const about = eventPlace(event);
  return ({ thread, anchor, place }: OpenThread) =>
    talk.length > 0 &&
    place !== about &&
    (anchor ? anchor === event.resultingText : isAlone(content, thread)) &&
    timesIn(thread, talk) > 0;
}

/** How many threads like the one `event` took are in the document, on its words or where it
 *  would be put back: with all of its comments, or without the suggestion it applied. */
export function openLike(open: readonly OpenThread[], event: DecisionEvent, comments: readonly DecisionComment[], content: string): number {
  const talk = talkOf(event, comments);
  const back = open.filter(isElsewhere(event, talk, content));
  return threadsLike(open, eventPlace(event), talk.length > 0 ? talk : comments) + back.reduce((sum, { thread }) => sum + timesIn(thread, talk), 0);
}

/** The place of a recorded event, to compare with `threadPlaces`. */
export function eventPlace(event: DecisionEvent): string {
  return event.anchor || event.paragraph || "";
}

const placedKey = (comment: DecisionComment, place: string) => `${commentKey(comment)}\u0000${place}`;

/** One event per thread that lost comments between `before` and `after` with no decision
 * to show for it: an agent rewrote the file, a paragraph went with its comments. `decided`
 * are the write's own decisions. A comment whose words were changed in place is not lost. */
export function undecidedRemovals(
  before: string,
  after: string,
  decided: readonly DecisionEvent[],
  actor: string,
  source: DecisionSource,
): DecisionEvent[] {
  const live = (content: string) => scanTokens(content).filter(isCommentToken).filter((c) => !inLiteral(content, c.from));
  const was = live(before);
  const is = live(after);
  if (was.length === 0) return [];
  const threads = threadPlaces(before);
  const threadsAfter = threadPlaces(after);
  const keysById = (places: ReturnType<typeof threadPlaces>) => {
    const keys = new Map(
      places.flatMap(({ thread, place }) => thread.comments.map((c) => [c.id, placedKey(c, place)] as const)),
    );
    return (comment: CommentToken) => keys.get(comment.id) ?? "";
  };
  const wasPlaced = keysById(threads);
  const isPlaced = keysById(threadsAfter);
  if (without(was, wasPlaced, is.map(isPlaced)).length === 0) return [];
  // Of comments that say the same, those the write decided on, or that are still there, are
  // told by their place first, then by whether the write touched them.
  const hunks = textChangeHunks(before, after);
  const touched = (comment: CommentToken) =>
    hunks.some((hunk) => hunk.beforeFrom < comment.to && hunk.beforeTo > comment.from);
  const untouchedFirst = [...was.filter((comment) => !touched(comment)), ...was.filter(touched)];
  const logged = decided.flatMap((event) =>
    (event.comments ?? []).map((comment) => {
      const place = eventPlace(event);
      // Its words were here without it, or are gone after: another write had taken that comment.
      const elsewhere = place !== "" && (before.includes(place) || (!!event.anchor && !after.includes(event.resultingText ?? "")));
      return { key: commentKey(comment), placed: placedKey(comment, place), elsewhere };
    }),
  );
  const accounted: { key: string; placed: string; now?: CommentToken; elsewhere?: boolean }[] = [
    ...logged,
    ...is.map((now) => ({ key: commentKey(now), placed: isPlaced(now), now })),
  ];
  const left = without(untouchedFirst, wasPlaced, accounted.map((c) => c.placed));
  const elsewhere = without(accounted, (c) => c.placed, was.map(wasPlaced));
  const sameChange = (comment: CommentToken, now: CommentToken) =>
    hunks.some(
      (hunk) =>
        hunk.beforeFrom <= comment.to && hunk.beforeTo >= comment.from &&
        hunk.afterFrom <= now.to && hunk.afterTo >= now.from,
    );
  // The same words at another place are the same comment only if the write left it alone (its
  // text changed around it), a decision moved it, or both places changed as one. Else one went
  // and one is new.
  const moved = new Set(decided.flatMap((event) => event.moved ?? []).map(commentKey));
  let gone = left.filter((comment) => {
    const index = elsewhere.findIndex(
      ({ key, now, elsewhere }) =>
        key === commentKey(comment) && !elsewhere && (!now || !touched(comment) || moved.has(key) || sameChange(comment, now)),
    );
    if (index >= 0) elsewhere.splice(index, 1);
    return index < 0;
  });
  if (gone.length === 0) return [];
  const added = elsewhere.flatMap(({ now }) => now ?? []); // those that were not there before
  if (added.length > 0) {
    // A large change is one hunk: another comment in it is the same one, reworded, only on the
    // same words or some of them, or on none with the same words beside it.
    const sameSpot = (comment: CommentToken, now: CommentToken) =>
      before.slice(Math.max(0, comment.from - 16), comment.from) === after.slice(Math.max(0, now.from - 16), now.from) ||
      before.slice(comment.to, comment.to + 16) === after.slice(now.to, now.to + 16);
    const anchorOf = (places: ReturnType<typeof threadPlaces>, { id }: CommentToken) =>
      places.find(({ thread }) => thread.comments.some((c) => c.id === id))?.anchor ?? "";
    gone = gone.filter((comment) => {
      const anchor = anchorOf(threads, comment);
      const index = added.findIndex((candidate) => {
        if (candidate.author !== comment.author || !sameChange(comment, candidate)) return false;
        const now = anchorOf(threadsAfter, candidate);
        if (!anchor || !now) return anchor === now && sameSpot(comment, candidate);
        return anchor.includes(now) || now.includes(anchor);
      });
      if (index >= 0) added.splice(index, 1);
      return index < 0;
    });
  }
  const lost = new Set(gone.map((comment) => comment.id));
  const removals = threads.flatMap(({ thread, anchor }) => {
    const comments = thread.comments.filter((comment) => lost.has(comment.id));
    if (comments.length === 0) return [];
    const record = removalRecord(before, anchor, {
      from: thread.from,
      to: thread.to,
      insert: "",
    }, thread, comments);
    return [
      createDecisionEvent({
        action: "delete",
        actor,
        source,
        target: { kind: "thread", id: thread.id, threadId: thread.id, beforeFrom: thread.from, beforeTo: thread.to },
        ...record,
      }),
    ];
  });
  return withLikeThreads(removals, after, decided);
}
