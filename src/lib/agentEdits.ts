// ── Agent edit verbs (pure core) ───────────────────────────────────────────────
// The logic behind the `acm` CLI verbs, kept I/O-free so it's unit-testable: each
// function takes the document text + args and returns the new text (or a summary),
// throwing on an ambiguous/missing target. Anchoring is by UNIQUE TEXT MATCH (not
// raw offsets) so it survives edits and fails safe — nothing applies unless exactly
// one thread/span matches. The CLI layer adds read → snapshot → write → verify.

import {
  scanTokens,
  spanCommentEdit,
  writtenParts,
  groupThreads,
  groupCards,
  formatComment,
  canonicalizeCommentMarker,
  suggestionThreadEdit,
  resolveAnchorEdit,
  suggestionReplacement,
  suggestionGroupId,
  applicableSuggestionIds,
  anchorHighlightFor,
  applySuggestion,
  threadAnchorHighlightFor,
  wrappableSpan,
  suggestionGroupEdits,
  applyRangedEdits,
  unsafeSuggestion,
  validateMarkup,
  inLiteral,
} from "./criticmarkup";
import { changedSpans, textChangeHunks } from "./merge";
import { canMarkSeen, isCardSeen } from "./seenState";
import type { CommentToken, CommentThread, MarkupDiagnosticKind, SuggestionToken } from "./criticmarkup";
import { isComment, isSuggestion } from "./types";
import { groupTalk, groupThread, liveComments, noteGroupId, threadEditRequested, withNoteGroup } from "./commentGroups";

/** Raised when a phrase/span matches zero or more than one target — the caller
 *  must resolve the ambiguity rather than guess. */
export class AmbiguityError extends Error {}

export interface RangedEdit {
  from: number;
  to: number;
  insert: string;
  /** Where in `insert` the thread that ended at `to` now ends, when the edit moved one. */
  threadEnd?: number;
}

function applyEdit(content: string, e: RangedEdit): string {
  return content.slice(0, e.from) + e.insert + content.slice(e.to);
}

/** The thread `phrase` names by an id as `acm threads` prints it (`#1x2y3z`, or the id
 *  of any comment in it), or undefined: a phrase that only looks like an id is text. */
function threadById(threads: readonly CommentThread[], phrase: string): CommentThread | undefined {
  const id = /^#(\S+)$/.exec(phrase)?.[1];
  return id === undefined ? undefined : threads.find((th) => th.comments.some((c) => c.id === id));
}

/** The single thread `phrase` names by id, or some of whose comment bodies contain it.
 *  Throws unless exactly one matches. */
export function findThread(content: string, phrase: string): CommentThread {
  const comments = scanTokens(content).filter((t): t is CommentToken => t.type === "comment");
  const threads = groupThreads(comments, content);
  const named = threadById(threads, phrase);
  if (named) return named;
  const hits = threads.filter((th) => th.comments.some((c) => c.body.includes(phrase)));
  if (hits.length !== 1) {
    throw new AmbiguityError(`"${phrase.slice(0, 48)}" matched ${hits.length} threads (need exactly 1)${whichIds(hits.map((th) => th.id))}`);
  }
  return hits[0];
}

/** The end of an ambiguity message: the matches by id, so the caller can name one. */
export function whichIds(ids: readonly string[]): string {
  if (ids.length < 2) return "";
  const shown = ids.slice(0, 6).map((id) => `#${id}`).join(", ");
  return `: ${shown}${ids.length > 6 ? ", …" : ""}. Use the #id in place of the text`;
}

/** A suggestion still waiting for the person: a SUGGEST card, or inline markup. */
export type Pending = CommentToken | SuggestionToken;

const proposed = (p: Pending): string => {
  if (p.type === "comment") return p.body;
  return p.type === "substitute" ? p.newText : p.type === "insert" ? p.inner : "";
};

/** The one pending suggestion `phrase` names: by the `#id` of the suggestion or of the
 *  thread on it, else by its proposed wording, else by the text it changes (which is how
 *  a deletion, with no wording, is named). */
export function findPending(content: string, phrase: string): Pending {
  const tokens = scanTokens(content);
  const threads = groupThreads(tokens.filter(isComment), content);
  const pending = tokens.filter(
    (t): t is Pending =>
      (t.type === "comment" ? suggestionReplacement(t.body) !== null : isSuggestion(t)) &&
      !inLiteral(content, t.from), // an example in code is text, never a suggestion
  );
  const own = pending.find((p) => `#${p.id}` === phrase);
  if (own) return own;

  let hits: Pending[];
  const thread = threads.find((th) => th.comments.some((c) => `#${c.id}` === phrase));
  if (thread) {
    hits = pending.filter((p) => p.type === "comment" && thread.comments.includes(p));
    if (hits.length === 0) {
      const card = groupCards(tokens, content).find(
        (c) => c.kind === "suggestion" && c.comments.some((cm) => cm.id === thread.id),
      );
      if (card?.kind === "suggestion") hits = pending.filter((p) => p.id === card.suggestion.id);
    }
  } else {
    hits = pending.filter((p) => proposed(p).includes(phrase));
    if (hits.length === 0) {
      hits = pending.filter((p) => {
        if (p.type === "delete") return p.inner.includes(phrase);
        if (p.type === "substitute") return p.oldText.includes(phrase);
        if (p.type === "insert") return false;
        const hl = threadAnchorHighlightFor(content, p, tokens, threads);
        return hl?.type === "highlight" && hl.inner.includes(phrase);
      });
    }
  }
  if (hits.length !== 1) {
    throw new AmbiguityError(
      `"${phrase.slice(0, 48)}" matched ${hits.length} suggestions (need exactly 1)${whichIds(hits.map((p) => p.id))}`,
    );
  }
  return hits[0];
}

/** Index of the sole occurrence of `span` that can be wrapped as a `{==…==}`
 *  anchor without corrupting markup (same wrappableSpan gate as the UI composer:
 *  clean prose OR complete tracked changes wholly inside the span). Throws unless
 *  exactly one wrappable occurrence exists. */
function uniqueProseIndex(content: string, span: string): number {
  const idxs: number[] = [];
  for (let i = content.indexOf(span); i >= 0; i = content.indexOf(span, i + 1)) idxs.push(i);
  const clean = idxs.filter((i) => wrappableSpan(content, i, i + span.length));
  if (clean.length !== 1) {
    throw new AmbiguityError(
      `"${span.slice(0, 48)}" occurs ${clean.length} times as a wrappable span (need exactly 1)`,
    );
  }
  return clean[0];
}

/** Append `marker` (raw CriticMarkup the agent composed) at the end of the thread
 *  matched by `phrase`, so it threads + inherits the anchor. Idempotent: null when that
 *  thread already carries the exact marker. (Only that thread: a short marker such as an
 *  empty deletion `SUGGEST:` legitimately repeats on other threads, #47.) */
export function appendEdit(content: string, phrase: string, reply: string): RangedEdit | null {
  const th = findThread(content, phrase);
  const marker = forWholeGroup(th, reply);
  if (th.comments.some((c) => c.raw === marker)) return null;
  return { from: th.to, to: th.to, insert: marker };
}

export function appendToThread(content: string, phrase: string, marker: string): { content: string; skipped: boolean } {
  const edit = appendEdit(content, phrase, marker);
  return { content: edit ? applyEdit(content, edit) : content, skipped: edit === null };
}

/** A reply to what was said about a whole group (#97) is about the group too: it takes
 *  the same `NOTE[g:id]` tag, so the editor shows it on the group's card and not on the
 *  one edit whose thread holds it. A suggestion, a tagged reply or anything that is not just one comment stays as written. */
function forWholeGroup(thread: CommentThread, marker: string): string {
  const group = repliesToGroup(thread);
  const said = commentsOf(marker)[0];
  if (!group || said?.raw !== marker || noteGroupId(said.body) || suggestionReplacement(said.body) !== null) return marker;
  return formatComment(said.author ?? "", withNoteGroup(group, said.body));
}

/** Reply to the thread matched by `phrase` with a plain comment by `author`, or null when
 *  it is there already. A `text` that is itself one whole comment marker
 *  (`{>>@claude: SUGGEST: <<}`) is written as that comment, canonicalised, rather than
 *  escaped into the body of a new one (#47). */
export function replyEdit(content: string, phrase: string, author: string, text: string): RangedEdit | null {
  const raw = text.trim();
  const marker =
    raw.startsWith("{>>") && raw.endsWith("<<}") && raw.indexOf("<<}") === raw.length - 3
      ? canonicalizeCommentMarker(raw)
      : formatComment(author, text);
  return appendEdit(content, phrase, marker);
}

export function addComment(content: string, phrase: string, author: string, text: string): string {
  const edit = replyEdit(content, phrase, author, text);
  return edit ? applyEdit(content, edit) : content;
}

/** Refuse a group id the SUGGEST grammar can't read back (#105): the id must
 *  round-trip through the parser, or the card isn't a suggestion at all. */
export function assertSuggestionGroupId(group: string): void {
  if (suggestionGroupId(`SUGGEST[g:${group}]: x`) !== group) {
    throw new Error(`invalid group id "${group}" (no spaces or "]")`);
  }
}

/** Anchor a new SUGGEST: to the unique prose `span` — wraps it as
 *  `{==span==}{>>@author: SUGGEST: replacement<<}`. With `group`, the suggestion
 *  is tagged `SUGGEST[g:<group>]:` so the whole set can be accepted as one unit. */
export function suggestionEdit(
  content: string,
  span: string,
  author: string,
  replacement: string,
  group?: string,
): RangedEdit {
  if (group) assertSuggestionGroupId(group);
  const at = uniqueProseIndex(content, span);
  const prefix = group ? `SUGGEST[g:${group}]: ` : "SUGGEST: ";
  return spanCommentEdit(content, at, at + span.length, formatComment(author, prefix + replacement));
}

export function addSuggestion(content: string, span: string, author: string, replacement: string, group?: string): string {
  return applyEdit(content, suggestionEdit(content, span, author, replacement, group));
}

/** Anchor a new comment on the unique prose `span` — wraps it as
 *  `{==span==}{>>@author: text<<}` (a new thread, not a reply). With `group`, the
 *  body is tagged `NOTE[g:<group>]: text` so related notes travel as one set (#77). */
export function anchoredCommentEdit(
  content: string,
  span: string,
  author: string,
  text: string,
  group?: string,
): RangedEdit {
  if (group !== undefined && !/^[^\]\s]+$/.test(group)) {
    throw new Error(`invalid group id "${group}" (no spaces or "]")`);
  }
  const at = uniqueProseIndex(content, span);
  const comment = formatComment(author, group ? `NOTE[g:${group}]: ${text}` : text);
  return spanCommentEdit(content, at, at + span.length, comment);
}

export function addAnchoredComment(content: string, span: string, author: string, text: string, group?: string): string {
  return applyEdit(content, anchoredCommentEdit(content, span, author, text, group));
}

/** What a reply to group `group` as a whole (#97) is in the file. */
export function groupReplyMarker(group: string, author: string, text: string): string {
  return formatComment(author, withNoteGroup(group, text));
}

/** Put `marker`, a reply to the whole group, in the thread that holds what was said about
 *  it; null when it is there already. Undefined when the document has no such group. */
export function groupReplyEdit(content: string, group: string, marker: string): RangedEdit | null | undefined {
  const thread = groupThread(groupThreads(liveComments(content), content), group);
  if (!thread) return undefined;
  if (thread.comments.some((c) => c.raw === marker)) return null;
  return { from: thread.to, to: thread.to, insert: marker };
}

/** The group a reply to this comment should answer as a whole: the comment is itself
 *  about the group, and not one edit of it. */
function repliesToGroup(thread: CommentThread): string | null {
  const last = thread.comments[thread.comments.length - 1];
  const group = last ? noteGroupId(last.body) : null;
  return group && groupTalk([thread], group).some((c) => c.id === last.id) ? group : null;
}

export interface SuggestionAt {
  from: number;
  to: number;
  replacement: string;
}

/** Wrap each exact `[from,to)` span as a `SUGGEST[g:<group>]:` card (one group, so
 *  the set can be applied as one unit). Spans that can't be wrapped cleanly (inside
 *  an existing anchor or comment, cutting markup) are skipped and returned. Spans
 *  must not overlap. */
export function addSuggestionsAt(
  content: string,
  spans: readonly SuggestionAt[],
  author: string,
  group: string,
): { content: string; skipped: SuggestionAt[] } {
  assertSuggestionGroupId(group);
  const skipped: SuggestionAt[] = [];
  const wrappable = spans.filter((s) => {
    const ok = wrappableSpan(content, s.from, s.to);
    if (!ok) skipped.push(s);
    return ok;
  });
  let out = content;
  // Right to left, so earlier offsets stay valid as we splice.
  for (const s of [...wrappable].sort((a, b) => b.from - a.from)) {
    out = applyEdit(out, spanCommentEdit(out, s.from, s.to, formatComment(author, `SUGGEST[g:${group}]: ${s.replacement}`)));
  }
  return { content: out, skipped };
}

/** `content` with `edits` made (in document order, none overlapping), and where each one's
 *  text starts in the result. */
export function splice(content: string, edits: readonly RangedEdit[]): { text: string; starts: number[] } {
  let text = "";
  let at = 0;
  const starts: number[] = [];
  for (const edit of edits) {
    text += content.slice(at, edit.from);
    starts.push(text.length);
    text += edit.insert;
    at = edit.to;
  }
  return { text: text + content.slice(at), starts };
}

export interface MarkupFaults {
  /** Edits whose own comment or suggestion would end up inside code. */
  own: number[];
  /** A comment or suggestion already in the document would. */
  old: boolean;
  /** Plain text would become markup, or a span would close early or late. */
  formed: boolean;
}

/** What `edits` (as for {@link splice}) would do to markup beside what they say. Tracked by
 *  position, since the same words can stand in a comment and in a quoted copy of it: every
 *  piece of markup in the result must be one the document had, in its place, or lie whole
 *  inside one edit's text. An example in code is only text, before and after. */
export function markupFaults(content: string, edits: readonly RangedEdit[]): MarkupFaults {
  const { text, starts } = splice(content, edits);
  const real = (source: string) => scanTokens(source).filter((t) => !inLiteral(source, t.from));
  const before = new Map(real(content).map((t) => [t.from, t]));
  const after = new Map(real(text).map((t) => [t.from, t]));
  const growth = (upTo: (e: RangedEdit) => boolean) =>
    edits.reduce((sum, e) => (upTo(e) ? sum + e.insert.length - (e.to - e.from) : sum), 0);
  const writer = (at: number) => edits.findIndex((e, i) => starts[i] <= at && at < starts[i] + e.insert.length);

  const own = edits.flatMap(({ insert }, i) => (real(insert).some((t) => !after.has(starts[i] + t.from)) ? [i] : []));

  let old = false;
  const kept = new Map<number, number>(); // where each piece the document had starts and ends now
  for (const t of before.values()) {
    const i = edits.findIndex((e) => e.from <= t.from && t.from < e.to);
    if (i < 0) {
      const from = t.from + growth((e) => e.to <= t.from);
      kept.set(from, t.to + growth((e) => e.from < t.to));
      if (after.get(from)?.type !== t.type) old = true;
      continue;
    }
    // A decision keeps the replies on a card: they follow its text, with only replies after.
    const at = t.type === "comment" ? edits[i].insert.lastIndexOf(t.raw) : -1;
    const isKept = at >= 0 && /^(?:\{>>(?:(?!<<\})[\s\S])*<<\})*$/.test(edits[i].insert.slice(at + t.raw.length));
    if (isKept && !after.has(starts[i] + at)) old = true;
  }
  const formed = [...after.values()].some((t) => {
    const i = writer(t.from);
    return i >= 0 ? t.to > starts[i] + edits[i].insert.length : kept.get(t.from) !== t.to;
  });
  return { own, old, formed };
}

/** `edits` in document order, refused when they would hide, break or form any markup. */
export function refuseFaults(content: string, edits: readonly RangedEdit[]): RangedEdit[] {
  const ordered = [...edits].sort((a, b) => a.from - b.from);
  const { own, old, formed } = markupFaults(content, ordered);
  if (own.length > 0 || old) {
    throw new AmbiguityError("that would put a comment or suggestion inside a code block, break it, or join it to the one beside it");
  }
  if (formed) throw new AmbiguityError("that would turn plain text into markup, or break the markup around it");
  return ordered;
}

/** Accept or reject EVERY member of suggestion group `groupId` in one write.
 *  Throws when the group has no applyable members. Members that can't resolve
 *  (or would contradict an earlier member on the same thread) are skipped. */
export function groupDecisionEdits(
  content: string,
  groupId: string,
  mode: "accept" | "reject",
): { edits: RangedEdit[]; skipped: number } {
  const { edits, skipped, unanchored } = suggestionGroupEdits(content, groupId, mode);
  if (unanchored > 0) {
    throw new AmbiguityError(
      `group "${groupId}": ${unanchored} member${unanchored === 1 ? " has" : "s have"} no anchored span (or an unsafe replacement), so nothing was applied — a group applies all or nothing`,
    );
  }
  if (edits.length === 0) {
    throw new AmbiguityError(`group "${groupId}" has no applyable suggestions`);
  }
  refuseFaults(content, edits);
  return { edits, skipped };
}

export function resolveSuggestionGroup(
  content: string,
  groupId: string,
  mode: "accept" | "reject",
): { content: string; applied: number; skipped: number } {
  const { edits, skipped } = groupDecisionEdits(content, groupId, mode);
  return { content: applyRangedEdits(content, edits), applied: edits.length, skipped };
}

/** Accept (keep replacement) or reject (keep span) the suggestion matched by `phrase`:
 *  a SUGGEST card, or inline markup as its card's ✓ and ✗ decide it. */
export function decisionEdit(content: string, phrase: string, mode: "accept" | "reject"): RangedEdit {
  const c = findPending(content, phrase);
  if (c.type !== "comment") {
    return refuseFaults(content, [{ from: c.from, to: c.to, insert: applySuggestion(c.raw, mode) }])[0];
  }
  const edit = suggestionThreadEdit(content, c, mode);
  if (!edit) {
    const repl = suggestionReplacement(c.body);
    if (mode === "accept" && repl !== null && unsafeSuggestion(content, c)) {
      throw new AmbiguityError(
        `"${phrase.slice(0, 48)}": its replacement contains CriticMarkup delimiters, so accepting it would break the markup`,
      );
    }
    throw new AmbiguityError(`"${phrase.slice(0, 48)}" is not an anchored suggestion`);
  }
  refuseFaults(content, [edit]);
  return edit;
}

export function resolveSuggestion(content: string, phrase: string, mode: "accept" | "reject"): string {
  return applyEdit(content, decisionEdit(content, phrase, mode));
}

/** Strip the whole thread matched by `phrase` (anchor + all comments), keeping the
 *  span prose. */
export function resolveEdit(content: string, phrase: string): RangedEdit {
  const th = findThread(content, phrase);
  return resolveAnchorEdit(content, th.from, th.to);
}

export function resolveThread(content: string, phrase: string): string {
  return applyEdit(content, resolveEdit(content, phrase));
}

/** The ranges of `base` a write to `content` is guarded for while the person types. Each
 *  changed place is its own, but the two ends of one card wrapped around several lines, or
 *  taken off them, are one: the lines between are the text that card is about. */
export function guardedSpans(base: string, content: string): { from: number; to: number }[] {
  const places = changedSpans(base, content);
  if (places.length < 2) return places;
  const DELIMITER = 3; // `{==`, `==}` and every other pair
  const joins = [
    ...scanTokens(base).map((token) => ({ token, ranges: places as { from: number; to: number }[] })),
    ...scanTokens(content).map((token) => ({ token, ranges: places.map((p) => p.now) })),
  ].flatMap(({ token, ranges }) => {
    const touching = (from: number, to: number) => ranges.findIndex((x) => x.from <= to && from <= x.to);
    // A replacement written as two halves is one card, and each half has ends of its own.
    return [token, ...writtenParts(token)].flatMap(({ from, to }) => {
      const first = touching(from, from + DELIMITER);
      const last = touching(to - DELIMITER, to);
      return first >= 0 && last > first ? [{ from: places[first].from, to: places[last].to }] : [];
    });
  });
  return [...places, ...joins];
}

export interface ThreadSummary {
  id: string;
  from: number;
  to: number;
  anchor: string | null; // the highlighted span this thread is about, if any
  authors: string[];
  count: number; // messages in the thread
  applicable: boolean; // has an applyable SUGGEST
  seen: boolean | null; // marked seen in the GUI; null = no seen state (a suggestion the person has not commented on)
  onSuggestion: boolean; // the thread sits on an inline `{++/--/~~}` suggestion
  editRequested: boolean; // the human asked for an edit ("please suggest an edit") with no SUGGEST since
  lastAuthor: string; // who wrote the thread's latest comment ("" when it has no author name)
  lastCommentId: string; // the latest comment's id: changes when it is edited or a reply lands
  contentKey: string; // every comment's author and words: the thread's state, whatever its ids are
  awaitingAgent: boolean; // the person (the editor's author name) has the last word: the agent's turn (#31)
  awaitingSend?: boolean; // the person has the last word but has not pressed Send: not the agent's turn yet
  preview: string; // first comment, trimmed
  group: string | null; // the review group this thread's edit or note belongs to
  aboutGroup: boolean; // its last comment is about that whole group, and so is a reply to it
  comments: { author: string | null; body: string }[]; // the whole conversation, in full
}

/** Read/verify surface: every thread with its anchor span, authors, count, and
 *  whether it carries an applyable suggestion. Drives `acm threads [--json]`.
 *  `seenKeys` is the human's persisted per-document seen-set (content keys via
 *  commentKey, from ~/.config/acm/settings.json); a thread counts as seen only when EVERY
 *  comment in it is — the same rule the GUI uses. A thread on a raw `{++/--/~~}`
 *  suggestion has a seen state only once the person has commented there; until then
 *  the GUI offers no Mark seen → `seen: null`, so the unseen count can't drift from
 *  the GUI's counter. `humanAuthor` is the person's name (the editor's
 *  `author` setting): a thread whose latest comment is theirs is the agent's turn. */
export function threadsSummary(
  content: string,
  seenKeys: Set<string> = new Set(),
  humanAuthor = "You",
): ThreadSummary[] {
  const tokens = scanTokens(content);
  const comments = tokens.filter((t): t is CommentToken => t.type === "comment");
  const applicable = applicableSuggestionIds(content, tokens);
  // The GUI's card for each comment (a suggestion's card claims the comments next to
  // it), so both read the same seen state. A thread here can hold comments of two cards
  // there, across an empty `{====}` anchor: it is seen only when both are.
  const cardOf = new Map(
    groupCards(tokens, content).flatMap((card) => card.comments.map((c) => [c.id, card] as const)),
  );
  return groupThreads(comments, content).map((th) => {
    // Same gap-tolerant adjacency rule as the sidebar/apply path — a stray space
    // between span and comment must not report `anchor: null` on an applyable
    // suggestion (they previously disagreed: strict equality here, ANCHOR_GAP there).
    const hl = anchorHighlightFor(content, th.comments[0], tokens);
    const last = th.comments[th.comments.length - 1];
    const lastAuthor = last?.author ?? "";
    const cards = [...new Set(th.comments.flatMap((c) => cardOf.get(c.id) ?? []))];
    const markable = cards.filter((card) => canMarkSeen(card, humanAuthor));
    return {
      id: th.id,
      from: th.from,
      to: th.to,
      anchor: hl && hl.type === "highlight" ? hl.inner : null,
      authors: [...new Set(th.comments.map((c) => c.author ?? "?"))],
      count: th.comments.length,
      applicable: th.comments.some((c) => applicable.has(c.id)),
      seen: markable.length ? markable.every((card) => isCardSeen(card, seenKeys, humanAuthor)) : null,
      onSuggestion: cards[0]?.kind === "suggestion",
      editRequested: threadEditRequested(th),
      lastAuthor,
      lastCommentId: last?.id ?? th.id,
      contentKey: JSON.stringify(th.comments.map((c) => [c.author ?? "", c.body])),
      awaitingAgent: lastAuthor === humanAuthor,
      preview: (th.comments[0]?.body ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
      group: repliesToGroup(th) ?? th.comments.map((c) => suggestionGroupId(c.body) ?? noteGroupId(c.body)).find(Boolean) ?? null,
      aboutGroup: repliesToGroup(th) !== null,
      comments: th.comments.map((c) => ({ author: c.author, body: c.body })),
    };
  });
}

/** A warning for `acm suggest` when the span or the replacement starts or ends with
 *  whitespace, or null. Apply swaps the span for the replacement byte for byte, so
 *  a boundary space on one side and not the other glues or splits words (#75). */
export function suggestionWhitespaceWarning(span: string, replacement: string): string | null {
  const parts: string[] = [];
  if (/^\s/.test(span)) parts.push("the span starts with whitespace");
  if (/\s$/.test(span)) parts.push("the span ends with whitespace");
  if (/^\s/.test(replacement)) parts.push("the replacement starts with whitespace");
  if (/\s$/.test(replacement)) parts.push("the replacement ends with whitespace");
  if (parts.length === 0) return null;
  return `${parts.join(" and ")} — Apply replaces the span's whitespace with the replacement's, exactly as written; check the words on either side still read right`;
}

const SUGGEST_KINDS = new Set<MarkupDiagnosticKind>(["orphan-suggestion", "unsafe-suggestion", "mixed-suggestion"]);
// A body that opens with its own `@name:` envelope: acm writes the author prefix,
// so an agent that types it as well hides whatever follows behind a second one.
// Up to the first colon, as the comment parser reads an author (names can have spaces).
const LEADING_AUTHOR = /^@([^:\r\n]+):[ \t]*/;

/** One problem a write introduced (#27): markup the editor's "Review comments that
 *  can't display or apply" panel flags, or a comment that repeats its author prefix. */
export interface WriteProblem {
  line: number; // 1-based
  threadId: string | null; // the thread's id as `acm threads` prints it; null when not in a comment
  commentId: string | null;
  anchor: string | null; // the span the thread is anchored on; null for a point comment
  preview: string; // the comment's text, or the line's, shortened
  suggestion: boolean; // a SUGGEST that won't apply
  reason: string;
  key: string; // offset-free identity: the comment's raw bytes, else kind + line text
}

function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function bump(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/** Take one `key` from a multiset; false when none is left. */
function take(counts: Map<string, number>, key: string): boolean {
  const n = counts.get(key) ?? 0;
  if (n === 0) return false;
  counts.set(key, n - 1);
  return true;
}

function commentsOf(text: string): CommentToken[] {
  return scanTokens(text).filter((t): t is CommentToken => t.type === "comment");
}

/** The raw bytes of every comment `after` has that `before` did not. */
export function addedCommentRaws(before: string, after: string): Set<string> {
  const old = new Map<string, number>();
  for (const c of commentsOf(before)) bump(old, c.raw);
  return new Set(commentsOf(after).filter((c) => !take(old, c.raw)).map((c) => c.raw));
}

/**
 * The problems `after` has that `before` did not: what one write added, never what
 * the document already carried (#27). A problem in a comment is matched by the
 * comment's bytes, so a batch that touches several threads still recognises the
 * old ones; any other problem is matched by position, mapped across each changed
 * range of the write.
 */
export function writeProblems(before: string, after: string): WriteProblem[] {
  const hunks = textChangeHunks(before, after);
  /** Where offset `at` of `after` sat in `before`, or the changed range it is in. */
  const mapBack = (at: number): { was: number } | { hunk: number } => {
    let shift = 0;
    for (const [i, h] of hunks.entries()) {
      if (at < h.afterFrom) break;
      if (at < h.afterTo) return { hunk: i };
      shift += h.afterTo - h.afterFrom - (h.beforeTo - h.beforeFrom);
    }
    return { was: at - shift };
  };

  const oldComments = commentsOf(before);
  const oldCommentAt = new Map(oldComments.map((c) => [c.from, c]));
  // A code example is text, so it can't stand in for a comment the write added.
  const oldRaws = new Map<string, number>();
  for (const c of oldComments) if (!inLiteral(before, c.from)) bump(oldRaws, c.raw);
  const oldInComment = new Map<string, number>();
  const oldElsewhere = new Set<string>();
  // An old problem inside a changed range has no position to match; a rewrite of
  // that range (wrap, heal) keeps it, so it is matched by kind and count per range.
  const oldInChange = new Map<string, number>();
  for (const d of validateMarkup(before)) {
    const c = oldCommentAt.get(d.from);
    const hunk = hunks.findIndex((h) => d.from >= h.beforeFrom && d.from < h.beforeTo);
    if (c) bump(oldInComment, `${d.kind}\u0000${c.raw}`);
    else if (hunk >= 0) bump(oldInChange, `${hunk}\u0000${d.kind}`);
    else oldElsewhere.add(`${d.kind}@${d.from}`);
  }

  const tokens = scanTokens(after);
  const comments = tokens.filter((t): t is CommentToken => t.type === "comment");
  const commentAt = new Map(comments.map((c) => [c.from, c]));
  const threadOf = new Map(groupThreads(comments, after).flatMap((th) => th.comments.map((c) => [c, th] as const)));
  const lineAt = (at: number) => after.slice(0, at).split("\n").length;

  const found = new Map<CommentToken, { suggestion: boolean; reasons: string[] }>();
  const note = (c: CommentToken, suggestion: boolean, reason: string) => {
    const entry = found.get(c) ?? { suggestion: false, reasons: [] };
    entry.suggestion ||= suggestion;
    entry.reasons.push(reason);
    found.set(c, entry);
  };

  // A doubled `@author:` prefix, on the comments this write added.
  const hidden = new Set<CommentToken>();
  for (const c of comments) {
    if (inLiteral(after, c.from) || take(oldRaws, c.raw)) continue;
    const m = c.body.match(LEADING_AUTHOR);
    if (!m) continue;
    const name = m[1].trim();
    const own = name === c.author;
    const lead = `its text starts with "@${name}:"${own ? ", which acm already writes as the author," : ","}`;
    if (suggestionReplacement(c.body.slice(m[0].length)) !== null) {
      hidden.add(c);
      note(c, true, `${lead} so the SUGGEST: behind it is hidden and it shows as a plain note with no Apply — start the text with "SUGGEST:"`);
    } else if (own) {
      note(c, false, `${lead} so it reads "@${name}: @${name}: …" — drop the prefix from the text`);
    }
  }

  const elsewhere: WriteProblem[] = [];
  for (const d of validateMarkup(after)) {
    const c = commentAt.get(d.from);
    if (c) {
      if (take(oldInComment, `${d.kind}\u0000${c.raw}`)) continue;
      if (d.kind === "mixed-suggestion" && hidden.has(c)) continue; // the prefix reason says why
      const thread = threadOf.get(c);
      const reply = thread !== undefined && thread.comments[0] !== c;
      note(
        c,
        SUGGEST_KINDS.has(d.kind),
        d.kind === "orphan-suggestion" && reply
          ? 'the thread it joins has no {==span==}, so this SUGGEST has nothing to apply to — anchor it with `acm suggest "<span>" "<new wording>"` instead'
          : d.message,
      );
      continue;
    }
    const at = mapBack(d.from);
    if ("hunk" in at ? take(oldInChange, `${at.hunk}\u0000${d.kind}`) : oldElsewhere.has(`${d.kind}@${at.was}`)) continue;
    const lineStart = after.lastIndexOf("\n", d.from - 1) + 1;
    const lineEnd = after.indexOf("\n", d.from);
    const preview = shorten(after.slice(lineStart, lineEnd < 0 ? after.length : lineEnd), 80);
    elsewhere.push({
      line: lineAt(d.from),
      threadId: null,
      commentId: null,
      anchor: null,
      preview,
      suggestion: false,
      reason: d.message,
      key: `${d.kind}\u0000${preview}`,
    });
  }

  const inComments: WriteProblem[] = [...found].map(([c, { suggestion, reasons }]) => {
    const thread = threadOf.get(c);
    const root = thread?.comments[0] ?? c;
    const hl = anchorHighlightFor(after, root, tokens);
    const reason = reasons.join("; ");
    return {
      line: lineAt(c.from),
      threadId: thread?.id ?? c.id,
      commentId: c.id,
      anchor: hl?.type === "highlight" ? shorten(hl.inner, 40) : null,
      preview: shorten(c.body, 80),
      suggestion,
      reason,
      key: c.raw,
    };
  });
  return [...inComments, ...elsewhere].sort((a, b) => a.line - b.line);
}
