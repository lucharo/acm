// ── Pending suggestions, from the shell (pure core) ───────────────────────────
// What `acm suggest --after | --edit | --direct` do to a document: add text, reword a
// suggestion that is still waiting, and make an edit the person has already agreed to. Like lib/agentEdits, every target is a
// unique text match (or a `#id`), and anything else throws before a byte changes.

import {
  anchorThreadEnd,
  applyRangedEdits,
  formatComment,
  groupThreads,
  inLiteral,
  scanTokens,
  suggestionProposalEdit,
  suggestionGroupId,
  threadAnchorHighlightFor,
  widenToLiterals,
  wrappableSpan,
} from "./criticmarkup";
import { markdownBlockEnd } from "./markdownLiteralRanges";
import { AmbiguityError, assertSuggestionGroupId, findPending, refuseBuried, splice } from "./agentEdits";
import type { RangedEdit } from "./agentEdits";
import { threadEditRequested } from "./commentGroups";
import { isComment } from "./types";
import type { CommentThread, CommentToken, CritToken, HighlightToken } from "./types";

const HL = 3; // the length of `{==` and of `==}`
const DELIMITER = /\{(\+\+|--|~~|==|>>)|(\+\+|--|~~|==|<<)\}/;
const quote = (text: string) => `"${text.replace(/\s+/g, " ").slice(0, 48)}"`;

/** The document's real markup: an example inside code is text, so it is left out. */
function markupOf(content: string): CritToken[] {
  return scanTokens(content).filter((t) => !inLiteral(content, t.from));
}

function threadsOf(content: string, tokens: readonly CritToken[]): CommentThread[] {
  return groupThreads(tokens.filter(isComment), content);
}

interface Spot {
  from: number;
  to: number;
  /** The commented span this text is in, if any. */
  anchor: HighlightToken | null;
}

/** The one place `span` occurs in the document's own words: plain prose, or the text
 *  of a commented span. Text in a comment or a pending suggestion does not count. */
function proseSpot(content: string, span: string, tokens: readonly CritToken[]): Spot {
  // Blank text can be the gap that holds a comment to its span.
  if (!span.trim()) throw new AmbiguityError("the text to find is blank");
  const spots: Spot[] = [];
  for (let from = span ? content.indexOf(span) : -1; from >= 0; from = content.indexOf(span, from + 1)) {
    const to = from + span.length;
    let anchor: HighlightToken | null = null;
    const clean = tokens.every((t) => {
      if (t.to <= from || t.from >= to) return true;
      if (t.type !== "highlight" || from < t.from + HL || to > t.to - HL) return false;
      anchor = t;
      return true;
    });
    if (clean) spots.push({ from, to, anchor });
  }
  if (spots.length !== 1) {
    throw new AmbiguityError(`${quote(span)} occurs ${spots.length} times in the text (need exactly 1)`);
  }
  return spots[0];
}

/** Where text added right after `spot` goes: past the comments on it, which would
 *  otherwise attach to the added text instead. */
function afterComments(content: string, spot: Spot, tokens: readonly CritToken[], threads: readonly CommentThread[]): number {
  if (spot.anchor) return anchorThreadEnd(content, spot.anchor.to, tokens);
  const next = threads.find((th) => th.from >= spot.to);
  return next && /^[ \t]*$/.test(content.slice(spot.to, next.from)) ? next.to : spot.to;
}

/** The end of the line `at` is on, never inside markup. */
function lineEnd(content: string, at: number, tokens: readonly CritToken[]): number {
  for (const m of content.matchAll(/\r?\n/g)) {
    if (m.index >= at && !tokens.some((t) => t.from < m.index && m.index < t.to)) return m.index;
  }
  return content.length;
}

/** The end of the paragraph, heading, table or whole list `at` is in. Markup is read as
 *  plain words, so what a comment or a suggestion holds never looks like a block. */
function blockEnd(content: string, at: number, tokens: readonly CritToken[]): number {
  let masked = "";
  for (const t of tokens) {
    if (t.type === "highlight" || t.from < masked.length) continue;
    masked += content.slice(masked.length, t.from) + "x".repeat(t.to - t.from);
  }
  let end = markdownBlockEnd(masked + content.slice(masked.length), at);
  if (content[end - 1] === "\r") end -= 1; // the parser counts a CRLF's \r as text
  return end + /^[ \t]*/.exec(content.slice(end))![0].length;
}

// What a line starts with before its words: quote marks, a list marker, a checkbox.
const LINE_PREFIX = /^[ \t]*(?:>[ \t]?)*(?:(?:[-*+]|\d+[.)])[ \t]+)?(?:\[[ xX]\][ \t]+)?/;

/** Refuses text that opens a code block and never closes it: accepted, it would turn what
 *  follows it into code. */
function assertCodeCloses(text: string): void {
  const probe = `${text}\n\nx`;
  if (inLiteral(probe, probe.length - 1)) throw new Error("the new text opens a code block and never closes it");
}

/** `body` as an added block. A code block at either end keeps its fence on a line of its
 *  own: a marker beside the fence would leave it open, or never open it. */
function addedBlock(body: string, nl: string): string {
  return `{++${FENCE.test(body) ? nl : ""}${body}${endsInFence(body) ? nl : ""}++}`;
}

const FENCE = /^[ \t]*(`{3,}|~{3,})/;
const endsInFence = (body: string) => FENCE.test(body.slice(body.lastIndexOf("\n") + 1));
/** What a card's wording needs after it, so that a comment kept beside it when it is
 *  accepted does not land on the line that closes its code block. */
const fenceTail = (wording: string, content: string) =>
  endsInFence(wording) ? (content.includes("\r\n") ? "\r\n" : "\n") : "";

/** Suggest replacing `[from,to)`, or the commented span whose thread ends at `to`, with
 *  itself plus `added`: an addition that can join a group, and leaves the file exactly as
 *  it was when rejected. */
function additionCard(
  content: string,
  from: number,
  to: number,
  added: string,
  author: string,
  group: string | undefined,
  tokens: readonly CritToken[],
  threads: readonly CommentThread[],
): RangedEdit {
  const prefix = group ? `SUGGEST[g:${group}]: ` : "SUGGEST: ";
  const thread = threads.find((th) => th.to === to);
  if (thread) {
    const hl = threadAnchorHighlightFor(content, thread.comments[0], [...tokens]);
    if (hl?.type === "highlight") {
      return { from: to, to, insert: formatComment(author, prefix + hl.inner + added) };
    }
  }
  const span = content.slice(from, to);
  // Markers shown in code count too: a card whose wording holds any can't be accepted.
  if (DELIMITER.test(span) || !wrappableSpan(content, from, to)) {
    throw new AmbiguityError(
      `${quote(span)} has markup or code in it, so text can't be suggested after it. ` +
        `Reply in its thread with "SUGGEST: <the whole new wording>" instead`,
    );
  }
  return { from, to, insert: `{==${span}==}${formatComment(author, prefix + span + added)}` };
}

/**
 * Suggest adding `text` after the unique `span`. The line breaks it starts with say
 * where: none adds it to the sentence, right after `span`; one gives it a line of its
 * own after `span`'s line (a list item); two, a block of its own after `span`'s
 * paragraph. Written as `{++…++}`, except a line or anything in a `group`: those are a
 * SUGGEST card on the text before them, since `{++…++}` can't carry a group, and
 * rejecting one on a line of its own leaves a gap in the list.
 */
export function additionEdit(content: string, span: string, author: string, text: string, group?: string): RangedEdit {
  return refuseBuried(content, [placeAddition(content, span, author, text, group)])[0];
}

function placeAddition(content: string, span: string, author: string, text: string, group?: string): RangedEdit {
  if (group !== undefined) assertSuggestionGroupId(group);
  if (!text.trim()) throw new Error("there is no text to add");
  if (DELIMITER.test(text)) throw new Error("the text to add contains CriticMarkup delimiters");
  assertCodeCloses(text);
  const tokens = markupOf(content);
  const threads = threadsOf(content, tokens);
  const found = proseSpot(content, span, tokens);
  // Words in a code span or a link: the addition goes after the whole of it.
  const spot = found.anchor ? found : { ...widenToLiterals(content, found.from, found.to), anchor: null };
  const lead = /^(?:[ \t]*\r?\n)*/.exec(text)![0];
  const breaks = lead.split("\n").length - 1;

  if (breaks === 0) {
    if (text.includes("\n")) {
      throw new Error(
        "the text to add has line breaks in it: start it with one for a line of its own, or two for a paragraph of its own",
      );
    }
    const { anchor } = spot;
    if (anchor && spot.to !== anchor.to - HL) {
      throw new AmbiguityError(
        `${quote(span)} is inside a commented span, where an addition would break the comment. ` +
          `Reply in its thread with "SUGGEST: <the whole new wording>" instead`,
      );
    }
    const at = afterComments(content, spot, tokens, threads);
    if (group !== undefined) return additionCard(content, spot.from, at, text, author, group, tokens, threads);
    return { from: at, to: at, insert: `{++${text}++}` };
  }

  const nl = content.includes("\r\n") ? "\r\n" : "\n";
  const body = text.slice(lead.length).trimEnd().replace(/\r?\n/g, nl);
  const block = breaks > 1;
  const last = spot.from + content.slice(spot.from, spot.to).trimEnd().length - 1;
  const end = block ? blockEnd(content, last, tokens) : lineEnd(content, last + 1, tokens);
  // A heading with its text right under it: keep the new block apart from that text.
  const gap = block && !/^(?:\r?\n[ \t]*(?:\r?\n|$)|$)/.test(content.slice(end)) ? nl : "";
  if (!block || group !== undefined) {
    // The card goes on the last line's words, not on everything from `span` down.
    const line = content.lastIndexOf("\n", end - 1) + 1;
    const words = line + LINE_PREFIX.exec(content.slice(line, end))![0].length;
    // Accepted, the comments the card keeps come right after it: not on the fence's line.
    const tail = gap || fenceTail(body, content);
    return additionCard(content, Math.max(spot.from, words), end, (block ? nl + nl : nl) + body + tail, author, group, tokens, threads);
  }
  return { from: end, to: end, insert: `${nl}${nl}${addedBlock(body, nl)}${gap}` };
}

/** A warning when an addition inside a sentence runs into the words beside it, or null. */
export function gluedAdditionWarning(content: string, span: string, text: string, edit: RangedEdit): string | null {
  const word = /[\p{L}\p{N}]/u;
  const last = content[edit.to - 1] ?? "";
  const before = word.test(last === "}" ? span.at(-1)! : last) && word.test(text[0]);
  const after = word.test(content[edit.to] ?? "") && word.test(text.at(-1)!);
  if (!before && !after) return null;
  return `the added text has no space between it and the word ${before ? "before" : "after"} it`;
}

/**
 * Reword the pending suggestion `phrase` names, in place, so its thread stays. When the
 * person has asked for an edit since, the reworded card moves below their request, or
 * the thread would still read as waiting for one. `lastWord` is whoever else wrote the
 * thread's latest comment and so still waits for an answer.
 */
export function rewordEdits(
  content: string,
  phrase: string,
  author: string,
  wording: string,
): { edits: RangedEdit[]; lastWord: string | null } {
  const { edits, lastWord } = planReword(content, phrase, author, wording);
  return { edits: refuseBuried(content, edits), lastWord };
}

function planReword(
  content: string,
  phrase: string,
  author: string,
  wording: string,
): { edits: RangedEdit[]; lastWord: string | null } {
  assertCodeCloses(wording);
  const target = findPending(content, phrase);
  if (target.type === "comment") {
    if (target.author !== author.trim()) {
      throw new Error(
        `that suggestion is ${target.author ? `@${target.author}'s` : "unsigned"}, not @${author}'s: ` +
          `answer it with one of your own instead`,
      );
    }
    const group = suggestionGroupId(target.body);
    const insert = formatComment(author, `${group ? `SUGGEST[g:${group}]` : "SUGGEST"}: ${wording}${fenceTail(wording, content)}`);
    const thread = threadsOf(content, markupOf(content)).find((th) => th.comments.some((c) => c.id === target.id))!;
    if (threadEditRequested(thread)) {
      return {
        edits: [{ from: target.from, to: target.to, insert: "" }, { from: thread.to, to: thread.to, insert }],
        lastWord: null,
      };
    }
    const last = thread.comments.at(-1)!.author;
    return { edits: [{ from: target.from, to: target.to, insert }], lastWord: last === author ? null : last };
  }
  if (target.type === "delete") {
    throw new Error(`${quote(target.inner)} is a suggested deletion, with no wording to change: reject it, then suggest again`);
  }
  if (!wording.trim()) throw new Error("there is no new wording: withdraw the suggestion with `acm reject` instead");
  // A block added on lines of its own may hold paragraphs; the shared rule is for one line.
  const alone = /(^|\n)[ \t]*$/.test(content.slice(0, target.from)) && /^[ \t]*(\r?\n|$)/.test(content.slice(target.to));
  if (target.type === "insert" && alone && !DELIMITER.test(wording)) {
    const block = addedBlock(wording.replace(/^(?:[ \t]*\r?\n)+|\s+$/g, ""), content.includes("\r\n") ? "\r\n" : "\n");
    return { edits: [{ from: target.from, to: target.to, insert: block }], lastWord: null };
  }
  const edit = suggestionProposalEdit(target, wording);
  if (!edit.ok) throw new Error("that wording can't go in this suggestion: it holds a blank line or CriticMarkup delimiters");
  return { edits: [edit.change], lastWord: null };
}

/** Refuses direct changes (in document order) that would alter any markup but the words in
 *  it: part of a marker can close a span early, a code fence can swallow what follows, and
 *  the words between two threads, or a highlight and a note, are what keeps them apart. */
export function assertMarkupKept(content: string, edits: readonly RangedEdit[]): void {
  refuseBuried(content, edits);
  const after = splice(content, edits).text;
  const tokens = markupOf(content);
  const expected = tokens.map((t) => {
    const inside = edits.filter((e) => t.from <= e.from && e.to <= t.to);
    return splice(t.raw, inside.map((e) => ({ ...e, from: e.from - t.from, to: e.to - t.from }))).text;
  });
  const actual = markupOf(after).map((t) => t.raw);
  if (actual.length !== expected.length || actual.some((raw, i) => raw !== expected[i])) {
    throw new Error("that would break the markup around it: the new text holds part of a marker, or opens a code block");
  }
  const grouping = (text: string) => {
    const markup = markupOf(text);
    return threadsOf(text, markup)
      .map((th) => `${th.comments.map((c) => c.raw).join("")} ${!!threadAnchorHighlightFor(text, th.comments[0], markup)}`)
      .join("\n");
  };
  if (grouping(after) !== grouping(content)) {
    throw new Error("that is all that keeps two comments apart, so changing it would join them: resolve one first");
  }
}

/** Change the unique `span` at once, with no suggestion: for text the person has already
 *  agreed to, such as a new picture's path. The comment on a commented span stays. */
export function directEdit(content: string, span: string, text: string): RangedEdit {
  if (DELIMITER.test(text)) throw new Error("the new text contains CriticMarkup delimiters");
  const tokens = markupOf(content);
  const { from, to, anchor } = proseSpot(content, span, tokens);
  if (anchor) {
    const inner = content.slice(anchor.from + HL, from) + text + content.slice(to, anchor.to - HL);
    if (!inner.trim() || /\r?\n[ \t]*\r?\n/.test(inner)) {
      throw new Error(
        `${quote(span)} has a comment on it, which needs one paragraph of text to stay on: resolve its thread first`,
      );
    }
  }
  const edit = { from, to, insert: text };
  assertMarkupKept(content, [edit]);
  return edit;
}
