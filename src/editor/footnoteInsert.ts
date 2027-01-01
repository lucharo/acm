// ── Insert footnote (#102) ────────────────────────────────────────────────────
// One command writes both halves of a Markdown footnote: `[^n]` at the cursor and an
// empty `[^n]: ` among the notes, with the cursor there to type. While that note is
// being written a "Back to text" button sits after it, and Esc does the same.
// Reached from the palette, the toolbar and `/footnote` + Enter.

import { ChangeSet, Prec, StateEffect, StateField } from "@codemirror/state";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap } from "@codemirror/view";
import type { DecorationSet } from "@codemirror/view";
import { anchorHighlightFor, criticAwareLiteralRanges, groupCards, scanTokens, writtenParts } from "../lib/criticmarkup";
import { blankRanges, footnoteDefinitions, type FootnoteSource } from "../lib/footnoteDefinitions";
import { positionInRanges, type SourceRange } from "../lib/markdownLiteralRanges";
import { isComment, type CritToken } from "../lib/types";
import { unfoldDetailsAt, unfoldDetailsEffects } from "./detailsFold";
import { tokensInLine } from "./footnotes";
import { findMathRanges } from "./math";

const SLASH = "/footnote";

export interface FootnoteEdit {
  changes: { from: number; to: number; insert: string }[];
  /** Just after the new mark, and just after the new note's label, once applied. */
  mark: number;
  note: number;
}

interface Reading {
  notes: FootnoteSource[];
  /** Code, link addresses, HTML tags and escaped characters. A `[^1]` in them is no mark. */
  literals: SourceRange[];
  maths: { from: number; to: number }[];
  /** CriticMarkup outside them. */
  tokens: CritToken[];
}

/** The whole document and not just what the editor has parsed so far. The text and each
 *  note are read on their own, as the print view reads them. */
function read(content: string): Reading {
  const notes = footnoteDefinitions(content);
  const { literals, maths } = readPart(blankRanges(content, notes));
  for (const { lines } of notes) {
    const starts: number[] = []; // of each line, in the note's own text
    let text = "";
    for (const line of lines) {
      if (starts.length > 0) text += "\n";
      starts.push(text.length);
      text += line.text;
    }
    const inDocument = (pos: number, end = false) => {
      const i = Math.max(0, starts.findLastIndex((start) => (end ? start < pos : start <= pos)));
      return lines[i].from + pos - starts[i];
    };
    const note = readPart(text);
    for (const r of note.literals) {
      literals.push({ from: inDocument(r.from), to: inDocument(r.to, true), block: r.block, widenFrom: r.widenFrom === undefined ? undefined : inDocument(r.widenFrom) });
    }
    for (const r of note.maths) maths.push({ from: inDocument(r.from), to: inDocument(r.to, true) });
  }
  const tokens = scanTokens(content).filter((t) => !positionInRanges(t.from, literals));
  return { notes, literals, maths, tokens };
}

/** The `![description` of each image, which is plain text. */
function imageDescriptions(text: string, literals: readonly SourceRange[]): SourceRange[] {
  return literals.flatMap((r) => (r.widenFrom !== undefined && text[r.widenFrom] === "!" ? [{ from: r.widenFrom, to: r.from }] : []));
}

function readPart(text: string): Pick<Reading, "literals" | "maths"> {
  const literals = criticAwareLiteralRanges(text, { linkTargets: true });
  const comments = scanTokens(text).filter((t) => isComment(t) && !positionInRanges(t.from, literals));
  // A dollar sign in code, a link's title, an image's description or a comment does not start or end an equation. The delimiters stay:
  // blanks alone at the start of a line would read as indented code.
  const words = comments.map((t) => ({ from: t.from + 3, to: t.to - 3 }));
  const described = imageDescriptions(text, literals);
  const dollars = [...text.matchAll(/\$/g)]
    .map((m) => ({ from: m.index, to: m.index + 1 }))
    .filter((d) => positionInRanges(d.from, literals) || positionInRanges(d.from, described));
  const maths = findMathRanges(blankRanges(text, [...words, ...dollars])).map(({ from, to }) => ({ from, to }));
  return { literals, maths };
}

/** Where a mark can go for a cursor at `at`: past a mark, an equation or a link whose text
 *  it is in (a mark there would end the link), never inside markup delimiters, and after a
 *  whole comment thread rather than between the thread and the text it is about. Null inside
 *  code or a link's address, a comment or a note. */
function markPosition(state: EditorState, { notes, literals, maths, tokens }: Reading, at: number): number | null {
  const line = state.doc.lineAt(at);
  // Right beside inline code is fine; right beside a code block is still its last line.
  if (literals.some((r) => (r.block ? at >= r.from && at <= r.to : at > r.from && at < r.to))) return null;
  if (notes.some((n) => line.from >= n.from && line.from < n.to)) return null;
  // Out of every link it is in: an image can sit in a link's text.
  const links = literals.filter((r) => r.widenFrom !== undefined && at > r.widenFrom && at <= r.from);
  const equations = maths.filter((r) => at > r.from && at < r.to);
  let pos = Math.max(at, ...[...links, ...equations].map((r) => r.to));
  const content = state.doc.toString();
  for (const t of tokens) {
    if (pos <= t.from || pos >= t.to) continue;
    if (isComment(t)) return null;
    if (pos < t.from + 3) pos = t.from;
    else if (pos > t.to - 3) pos = t.to;
    const [, second] = writtenParts(t);
    if (second) {
      // Between the halves of a replacement: into its new wording, which accepting it keeps.
      if (Math.abs(pos - second.from) < 3) pos = second.from + (content.startsWith("{++", t.from) ? -3 : 3);
    } else if (t.type === "substitute" && content.slice(pos - 1, pos + 1) === "~>") pos -= 1; // in its arrow
  }
  for (const t of tokens) {
    if (!isComment(t) || t.from < pos) continue;
    const anchor = anchorHighlightFor(content, t, tokens);
    const touches = t.from === pos && tokens.some((before) => before.to === pos);
    if (touches || (anchor && anchor.to <= pos)) pos = t.to;
  }
  for (const card of groupCards(tokens, content)) {
    // Text can take a mark inside a suggestion, but not between it and its replies.
    const start = card.kind === "suggestion" ? card.suggestion.to - 1 : card.from;
    if (pos > start && pos < card.to) pos = card.to;
  }
  const mark = tokensInLine(line.text, line.from).find((t) => pos > t.from && pos < t.to);
  return mark ? mark.to : pos;
}

/** Where the note goes and the line breaks around it: before the next note when that is
 *  written out, else at the end. Notes with blank lines between them stay so. */
function notePosition(doc: Text, notes: readonly FootnoteSource[], nextLabel: number | null): { at: number; before: string; after: string } {
  const labels = new Set(notes.map((note) => note.from));
  const isNote = (n: number) => n > 0 && labels.has(doc.line(n).from);
  const isBlank = (n: number) => doc.line(n).text.trim() === "";
  let spaced = false;
  for (let n = 3; n <= doc.lines && !spaced; n += 1) spaced = isNote(n) && isBlank(n - 1) && isNote(n - 2);
  const between = spaced ? "\n\n" : "\n";
  if (nextLabel !== null) {
    // With the next note's indent, which keeps both in the list item they are written in.
    const line = doc.lineAt(nextLabel);
    return { at: line.from, before: line.text.slice(0, nextLabel - line.from), after: between };
  }
  let last = doc.lines;
  while (last > 1 && isBlank(last)) last -= 1;
  return { at: doc.line(last).to, before: isNote(last) ? between : "\n\n", after: "" };
}

/** The space to try before and after a mark, in turn. */
const SPACES = [["", ""], [" ", ""], ["", " "]] as const;

/** The edit that adds a footnote at the cursor (the end of a selection), or null where
 *  a mark cannot go. The new number follows the last numbered mark before it; when that
 *  number is taken, it and every higher one move up by one, marks and notes alike, so
 *  numbers in reading order stay so. Named notes (`[^why]`) are left alone. */
export function footnoteEdit(
  state: EditorState,
  spaces: readonly (readonly [string, string])[] = SPACES,
): FootnoteEdit | null {
  const { doc } = state;
  const cursor = state.selection.main.to;
  const reading = read(doc.toString());
  const at = markPosition(state, reading, cursor);
  if (at === null) return null;
  const { notes, literals, maths } = reading;
  const comments = reading.tokens.filter(isComment);
  const labels = new Set(notes.map((note) => doc.lineAt(note.from).number));
  const described = imageDescriptions(doc.toString(), literals);
  const numbered = [];
  for (let n = 1; n <= doc.lines; n += 1) {
    const line = doc.line(n);
    for (const t of tokensInLine(line.text, line.from)) {
      // `[^01]` is a name of its own, and so is a number too long to count on from.
      if (!/^(0|[1-9]\d{0,8})$/.test(t.id) || [literals, maths, described].some((ranges) => positionInRanges(t.from, ranges))) continue;
      if (comments.some((c) => t.from >= c.from && t.to <= c.to)) continue;
      numbered.push({ ...t, kind: t.kind === "def" && labels.has(n) ? "def" : "ref", number: Number(t.id) });
    }
  }
  const number = 1 + Math.max(0, ...numbered.filter((t) => t.kind === "ref" && t.to <= at).map((t) => t.number));
  const shifted = numbered.some((t) => t.number === number) ? numbered.filter((t) => t.number >= number) : [];

  const nextNote = numbered
    .filter((t) => t.kind === "def" && t.number >= number)
    .sort((a, b) => a.number - b.number)[0];
  const place = notePosition(doc, notes, nextNote?.from ?? null);
  const [[before, behind], ...otherSpaces] = spaces;
  const mark = `${before}[^${number}]`;
  const label = `${place.before}[^${number}]: `;
  const markChange = { from: at, to: at, insert: mark + behind };
  const noteChange = { from: place.at, to: place.at, insert: label + place.after };
  // In document order, the mark before the note where they meet, so each position
  // after the edit is its place now plus what the changes before it add.
  const changes = [
    markChange,
    noteChange,
    ...shifted.map((t) => ({ from: t.from, to: t.to, insert: `[^${t.number + 1}]` })),
  ].sort((a, b) => a.from - b.from);
  const landing = (change: (typeof changes)[number]) =>
    changes
      .slice(0, changes.indexOf(change))
      .reduce((pos, c) => pos + c.insert.length - (c.to - c.from), change.from);
  const edit = { changes, mark: landing(markChange) + mark.length, note: landing(noteChange) + label.length };
  const after = read(ChangeSet.of(changes, doc.length).apply(doc).toString()).literals;
  // A bare web address runs on through a mark right after it, a backslash before one takes
  // its bracket as text, `[text]` that is a link would take the mark as its target, and a
  // link right after the mark would take it as its text.
  const swallowed = [edit.mark - 1, edit.mark - `[^${number}]`.length].some((pos) => positionInRanges(pos, after));
  const afterShortLink = literals.some(
    (r) => r.widenFrom !== undefined && r.to === at && doc.sliceString(r.to - 1, r.to) === "]" && !doc.sliceString(r.from, r.to).includes("]["),
  );
  if (swallowed || (afterShortLink && !before)) return otherSpaces.length > 0 ? footnoteEdit(state, otherSpaces) : null;
  // A document that ends in an unfinished code block has no place for a note at its end.
  return positionInRanges(edit.note - 3, after) ? null : edit;
}

// ── The way back ──────────────────────────────────────────────────────────────
const setReturn = StateEffect.define<{ mark: number; note: number } | null>({
  map: (value, changes) => value && { mark: changes.mapPos(value.mark), note: changes.mapPos(value.note) },
});

class BackWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM(view: EditorView) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-footnote-back";
    button.textContent = "↩ Back to text";
    button.title = "Back to where you were writing (Esc)";
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => returnToMark(view));
    return button;
  }
  ignoreEvent() {
    return true;
  }
}
const backWidget = Decoration.widget({ widget: new BackWidget(), side: 1 });

/** The new note while the cursor is still in it, and the mark to go back to. */
const returnField = StateField.define<{ mark: number; note: number } | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setReturn)) return effect.value;
    if (!value) return null;
    const next = { mark: tr.changes.mapPos(value.mark, -1), note: tr.changes.mapPos(value.note, -1) };
    const { head } = tr.state.selection.main;
    if (head < next.note) return null;
    // Also gone once an undo has taken the note away.
    const note = footnoteDefinitions(tr.state.doc.toString()).find((n) => n.from < next.note && next.note <= n.lines[0].from);
    return note && head <= tr.state.doc.lineAt(note.lines.at(-1)!.from).to ? next : null;
  },
  provide: (field) =>
    EditorView.decorations.from(field, (value) => (view): DecorationSet =>
      value ? Decoration.set([backWidget.range(view.state.doc.lineAt(value.note).to)]) : Decoration.none,
    ),
});

function returnToMark(view: EditorView): boolean {
  const target = view.state.field(returnField, false);
  if (!target) return false;
  view.dispatch({
    selection: { anchor: target.mark },
    effects: [setReturn.of(null), ...unfoldDetailsEffects(view.state, target.mark), EditorView.scrollIntoView(target.mark, { y: "center" })],
  });
  view.focus();
  return true;
}

/** Add a footnote at the cursor and go to its note, taking away a command typed from
 *  `commandFrom` to the cursor. False where a mark cannot go. */
export function insertFootnote(view: EditorView, commandFrom?: number): boolean {
  const { to: cursor } = view.state.selection.main;
  // The text is read as it is without the command, which could be in a link's text.
  const typed = view.state.changes(commandFrom === undefined ? [] : { from: commandFrom, to: cursor });
  const { state } = view.state.update({
    changes: typed,
    selection: { anchor: commandFrom ?? cursor },
    filter: false,
  });
  const edit = footnoteEdit(state);
  if (!edit) return false;
  const changes = typed.compose(ChangeSet.of(edit.changes, state.doc.length));
  // Not an "input" event: the edit is checked here as a whole, and the guard for typing
  // near a folded section would drop only the parts of it inside one.
  view.dispatch({ changes, effects: setReturn.of(edit), userEvent: "insert.footnote" });
  // Read back, since the editor may have renumbered a list in the same step.
  const placed = view.state.field(returnField);
  if (!placed) return true;
  unfoldDetailsAt(view, placed.note);
  view.dispatch({
    selection: { anchor: placed.note },
    effects: [setReturn.of(placed), EditorView.scrollIntoView(placed.note, { y: "center" })],
  });
  return true;
}

// The list, checklist, quote and heading marks a line opens with, and their spaces.
const LINE_PREFIX = /^[ \t]*(?:(?:[-*+]|(?:\d+|[a-zA-Z]|[ivxlcdm]+|[IVXLCDM]+)[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+|>[ \t]*)*$/;

/** Enter right after a typed `/footnote`: the mark takes the command's place, against
 *  the word before it when there is one. */
function insertFromSlash(view: EditorView): boolean {
  const { main } = view.state.selection;
  if (!main.empty) return false;
  const line = view.state.doc.lineAt(main.head);
  const typed = line.text.slice(0, main.head - line.from);
  if (!typed.endsWith(SLASH)) return false;
  const before = typed.slice(0, -SLASH.length);
  if (LINE_PREFIX.test(before)) return insertFootnote(view, line.from + before.length);
  return /[ \t]$/.test(before) && insertFootnote(view, line.from + before.trimEnd().length);
}

export const footnoteInsert: Extension = [
  returnField,
  // Before the list, checklist and quote handling of Enter, which would continue the line.
  Prec.highest(keymap.of([
    { key: "Enter", run: insertFromSlash },
    { key: "Escape", run: returnToMark },
  ])),
];
