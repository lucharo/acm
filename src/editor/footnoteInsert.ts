// ── Insert footnote (#102) ────────────────────────────────────────────────────
// One command writes both halves of a Markdown footnote: `[^n]` at the cursor and an
// empty `[^n]: ` among the notes, with the cursor there to type. While that note is
// being written a "Back to text" button sits after it, and Esc does the same.
// Reached from the palette, the toolbar and `/footnote` + Enter.

import { ensureSyntaxTree } from "@codemirror/language";
import { Prec, StateEffect, StateField } from "@codemirror/state";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap } from "@codemirror/view";
import type { DecorationSet } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import { scanTokens } from "../lib/criticmarkup";
import { isComment } from "../lib/types";
import { unfoldDetailsAt } from "./detailsFold";
import { tokensInLine } from "./footnotes";
import { isInsideCode } from "./tableInsert";

const SLASH = "/footnote";

export interface FootnoteEdit {
  changes: { from: number; to: number; insert: string }[];
  /** Just after the new mark, and just after the new note's label, once applied. */
  mark: number;
  note: number;
}

/** Where a mark can go for a cursor at `at`: past a mark it touches, never inside
 *  markup delimiters, and after a comment thread rather than between the thread and
 *  the text it is about. Null inside code, a comment or a note. */
function markPosition(state: EditorState, tree: Tree, at: number): number | null {
  const line = state.doc.lineAt(at);
  if (isInsideCode(state, at, tree) || tokensInLine(line.text, line.from).some((t) => t.kind === "def")) return null;
  let pos = at;
  const tokens = scanTokens(state.doc.toString());
  for (const t of tokens) {
    if (pos <= t.from || pos >= t.to) continue;
    if (isComment(t)) return null;
    if (pos < t.from + 3) pos = t.from;
    else if (pos > t.to - 3) pos = t.to;
  }
  for (const t of tokens) {
    if (isComment(t) && t.from === pos && tokens.some((before) => before.to === pos)) pos = t.to;
  }
  const mark = tokensInLine(line.text, line.from).find((t) => pos > t.from && pos < t.to);
  return mark ? mark.to : pos;
}

/** Where the note goes and the line breaks around it: before the next note when that is
 *  written out, else at the end. Notes with blank lines between them stay so. */
function notePosition(doc: Text, nextLabel: number | null): { at: number; before: string; after: string } {
  const isNote = (n: number) => n > 0 && tokensInLine(doc.line(n).text, 0).some((t) => t.kind === "def");
  const isBlank = (n: number) => doc.line(n).text.trim() === "";
  let spaced = false;
  for (let n = 3; n <= doc.lines && !spaced; n += 1) spaced = isNote(n) && isBlank(n - 1) && isNote(n - 2);
  const between = spaced ? "\n\n" : "\n";
  if (nextLabel !== null) return { at: doc.lineAt(nextLabel).from, before: "", after: between };
  let last = doc.lines;
  while (last > 1 && isBlank(last)) last -= 1;
  return { at: doc.line(last).to, before: isNote(last) ? between : "\n\n", after: "" };
}

/** The edit that adds a footnote at the cursor (the end of a selection), or null where
 *  a mark cannot go. The new number follows the last numbered mark before it; when that
 *  number is taken, it and every higher one move up by one, marks and notes alike, so
 *  numbers in reading order stay so. Named notes (`[^why]`) are left alone. */
export function footnoteEdit(state: EditorState, replaceFrom = state.selection.main.to): FootnoteEdit | null {
  const { doc } = state;
  const cursor = state.selection.main.to;
  // The whole document, not just what the editor has parsed so far: marks in code
  // further down must be known as code before anything is renumbered.
  const tree = ensureSyntaxTree(state, doc.length, 1000);
  if (!tree) return null;
  const at = markPosition(state, tree, cursor);
  if (at === null) return null;
  const from = replaceFrom < cursor ? replaceFrom : at;

  const comments = scanTokens(doc.toString()).filter(isComment);
  const numbered = [];
  for (let n = 1; n <= doc.lines; n += 1) {
    const line = doc.line(n);
    for (const t of tokensInLine(line.text, line.from)) {
      // `[^01]` is a name of its own, and `\[^1]` is not a mark.
      if (!/^(0|[1-9]\d*)$/.test(t.id) || isInsideCode(state, t.from + 1, tree)) continue;
      if (/(^|[^\\])(\\\\)*\\$/.test(line.text.slice(0, t.from - line.from))) continue;
      if (comments.some((c) => t.from >= c.from && t.to <= c.to)) continue;
      numbered.push({ ...t, number: Number(t.id) });
    }
  }
  const number = 1 + Math.max(0, ...numbered.filter((t) => t.kind === "ref" && t.to <= from).map((t) => t.number));
  const shifted = numbered.some((t) => t.number === number) ? numbered.filter((t) => t.number >= number) : [];

  const nextNote = numbered
    .filter((t) => t.kind === "def" && t.number >= number)
    .sort((a, b) => a.number - b.number)[0];
  const place = notePosition(doc, nextNote?.from ?? null);
  const mark = `[^${number}]`;
  const label = `${place.before}${mark}: `;
  const markChange = { from, to: Math.max(at, from), insert: mark };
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
  return { changes, mark: landing(markChange) + mark.length, note: landing(noteChange) + label.length };
}

// ── The way back ──────────────────────────────────────────────────────────────
const setReturn = StateEffect.define<{ mark: number; note: number } | null>();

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
    const line = tr.state.doc.lineAt(next.note);
    const written = line.text.slice(0, next.note - line.from).endsWith("]: "); // gone after an undo
    return written && head >= next.note && head <= line.to ? next : null;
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
    effects: [setReturn.of(null), EditorView.scrollIntoView(target.mark, { y: "center" })],
  });
  view.focus();
  return true;
}

/** Add a footnote at the cursor and go to its note. False where a mark cannot go. */
export function insertFootnote(view: EditorView, replaceFrom?: number): boolean {
  const edit = footnoteEdit(view.state, replaceFrom);
  if (!edit) return false;
  // Not an "input" event: the edit is checked here as a whole, and the guard for typing
  // near a folded section would drop only the parts of it inside one.
  view.dispatch({ changes: edit.changes, userEvent: "insert.footnote" });
  unfoldDetailsAt(view, edit.note);
  view.dispatch({
    selection: { anchor: edit.note },
    effects: [
      setReturn.of({ mark: edit.mark, note: edit.note }),
      EditorView.scrollIntoView(edit.note, { y: "center" }),
    ],
  });
  return true;
}

/** Enter right after a typed `/footnote`: the mark takes the command's place, against
 *  the word before it. */
function insertFromSlash(view: EditorView): boolean {
  const { main } = view.state.selection;
  if (!main.empty) return false;
  const line = view.state.doc.lineAt(main.head);
  const typed = line.text.slice(0, main.head - line.from).match(/(?:^|[ \t]+)\/footnote$/);
  if (!typed || !typed[0].endsWith(SLASH)) return false;
  return insertFootnote(view, main.head - typed[0].length);
}

export const footnoteInsert: Extension = [
  returnField,
  // Before the list, checklist and quote handling of Enter, which would continue the line.
  Prec.highest(keymap.of([
    { key: "Enter", run: insertFromSlash },
    { key: "Escape", run: returnToMark },
  ])),
];
