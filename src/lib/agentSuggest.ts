// ── Pending suggestions, from the shell (pure core) ───────────────────────────
// What `acm suggest --after | --edit | --direct` do to a document: add text, reword a
// suggestion that is still waiting, and make an edit the person has already agreed to. Like lib/agentEdits, every target is a
// unique text match (or a `#id`), and anything else throws before a byte changes.

import {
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
import { AmbiguityError, assertSuggestionGroupId, findPending } from "./agentEdits";
import { threadEditRequested } from "./commentGroups";
import { isComment } from "./types";
import type { CommentThread, CommentToken, CritToken, HighlightToken } from "./types";

export interface RangedEdit {
  from: number;
  to: number;
  insert: string;
}

const HL = 3; // the length of `{==` and of `==}`
const DELIMITER = /\{(\+\+|--|~~|==|>>)|(\+\+|--|~~|==|<<)\}/;
const quote = (text: string) => `"${text.replace(/\s+/g, " ").slice(0, 48)}"`;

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

/** Where the comments that start at `at` end, or `at` when none do. */
function afterThread(at: number, threads: readonly CommentThread[]): number {
  return threads.find((th) => th.from === at)?.to ?? at;
}

/** The end of the line `at` is on, or with `block` the end of its paragraph or list (a
 *  heading is a block of its own). Never inside markup or a fenced code block. */
function endOf(content: string, at: number, block: boolean, tokens: readonly CritToken[]): number {
  const lineStart = content.lastIndexOf("\n", at - 1) + 1;
  const heading = /^ {0,3}#{1,6}[ \t]/.test(content.slice(lineStart, at));
  const end = block && !heading ? /\r?\n[ \t]*(?=\r?\n|$)/g : /\r?\n/g;
  end.lastIndex = at;
  for (let m = end.exec(content); m; m = end.exec(content)) {
    const i = m.index;
    if (!tokens.some((t) => t.from < i && i < t.to) && !inLiteral(content, i)) return i;
  }
  return content.length;
}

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
  if (DELIMITER.test(span) || !wrappableSpan(content, from, to)) {
    throw new AmbiguityError(
      `${quote(span)} already has markup in it, so text can't be suggested after it. ` +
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
  if (group !== undefined) assertSuggestionGroupId(group);
  if (!text.trim()) throw new Error("there is no text to add");
  if (DELIMITER.test(text)) throw new Error("the text to add contains CriticMarkup delimiters");
  const tokens = scanTokens(content);
  const threads = threadsOf(content, tokens);
  const found = proseSpot(content, span, tokens);
  // Words in a code span or a link: the addition goes after the whole of it.
  const spot = found.anchor ? found : { ...widenToLiterals(content, found.from, found.to), anchor: null };
  if (inLiteral(content, spot.to - 1) && inLiteral(content, spot.to)) {
    throw new AmbiguityError(`${quote(span)} is in a code block, where a suggestion would show as code`);
  }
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
    const at = afterThread(anchor ? anchor.to : spot.to, threads);
    if (group !== undefined) return additionCard(content, spot.from, at, text, author, group, tokens, threads);
    return { from: at, to: at, insert: `{++${text}++}` };
  }

  const nl = content.includes("\r\n") ? "\r\n" : "\n";
  const body = text.slice(lead.length).trimEnd().replace(/\r?\n/g, nl);
  const block = breaks > 1;
  const end = endOf(content, spot.anchor ? spot.anchor.to : spot.to, block, tokens);
  // A heading with its text right under it: keep the new block apart from that text.
  const gap = block && !/^(?:\r?\n[ \t]*(?:\r?\n|$)|$)/.test(content.slice(end)) ? nl : "";
  if (!block || group !== undefined) {
    return additionCard(content, spot.from, end, (block ? nl + nl : nl) + body + gap, author, group, tokens, threads);
  }
  return { from: end, to: end, insert: `${nl}${nl}{++${body}++}${gap}` };
}

/** A warning when an addition inside a sentence runs into the words beside it, or null. */
export function gluedAdditionWarning(content: string, edit: RangedEdit): string | null {
  const added = /^\{\+\+([\s\S]*)\+\+\}$/.exec(edit.insert)?.[1];
  if (added === undefined) return null;
  const word = /[\p{L}\p{N}]/u;
  const before = word.test(content[edit.from - 1] ?? "") && word.test(added[0]);
  const after = word.test(content[edit.from] ?? "") && word.test(added.at(-1)!);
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
  const target = findPending(content, phrase);
  if (target.type === "comment") {
    if (target.author !== author) {
      throw new Error(
        `that suggestion is ${target.author ? `@${target.author}'s` : "unsigned"}, not @${author}'s: ` +
          `answer it with one of your own instead`,
      );
    }
    const group = suggestionGroupId(target.body);
    const insert = formatComment(author, `${group ? `SUGGEST[g:${group}]` : "SUGGEST"}: ${wording}`);
    const thread = threadsOf(content, scanTokens(content)).find((th) => th.comments.some((c) => c.id === target.id))!;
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
    return { edits: [{ from: target.from, to: target.to, insert: `{++${wording.replace(/^(?:[ \t]*\r?\n)+|\s+$/g, "")}++}` }], lastWord: null };
  }
  const edit = suggestionProposalEdit(target, wording);
  if (!edit.ok) throw new Error("that wording can't go in this suggestion: it holds a blank line or CriticMarkup delimiters");
  return { edits: [edit.change], lastWord: null };
}

/** Change the unique `span` at once, with no suggestion: for text the person has already
 *  agreed to, such as a new picture's path. The comment on a commented span stays. */
export function directEdit(content: string, span: string, text: string): RangedEdit {
  if (DELIMITER.test(text)) throw new Error("the new text contains CriticMarkup delimiters");
  const { from, to, anchor } = proseSpot(content, span, scanTokens(content));
  if (anchor) {
    const inner = content.slice(anchor.from + HL, from) + text + content.slice(to, anchor.to - HL);
    if (!inner.trim() || /\r?\n[ \t]*\r?\n/.test(inner)) {
      throw new Error(
        `${quote(span)} has a comment on it, which needs one paragraph of text to stay on: resolve its thread first`,
      );
    }
  }
  return { from, to, insert: text };
}
