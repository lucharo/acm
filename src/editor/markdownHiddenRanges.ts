// ── Shared hidden-range geometry for Markdown preview & editing ───────────────
// Single source of truth used by markdownPreview.ts (visual hiding),
// markdownEditing.ts (atomic ranges, Backspace unwrap, partial-edit guard),
// and formatting.ts (active underline state). Zero circular dependencies.

import { syntaxTree } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";

import { standaloneInsertionTokensField } from "./standaloneInsertion";
import { taskInfoForListItem } from "./taskList";

const UNDERLINE_OPEN = /^<u>$/;
const UNDERLINE_CLOSE = /^<\/u>$/;

interface UnderlineTag {
  from: number;
  to: number;
  open: boolean;
  scope: string;
}

export interface UnderlineSpan {
  open: { from: number; to: number };
  close: { from: number; to: number };
}

function isHorizontalSpace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

/** Hide range for an ATX heading's opening (`# `) or closing (` #`) HeaderMark.
 *  Opening marks require a trailing space/tab so typing `#` / `##` live stays
 *  visible until the space turns the line into a heading. */
export function atxHeaderMarkHideRange(
  doc: Text,
  headerNode: SyntaxNode | null,
  markNode: SyntaxNode,
): { from: number; to: number; isPrefix: boolean } | null {
  if (!headerNode || !headerNode.name.startsWith("ATXHeading")) return null;
  if (markNode.from === headerNode.from) {
    const line = doc.lineAt(markNode.from);
    if (markNode.to >= line.to) return null;
    const next = doc.sliceString(markNode.to, markNode.to + 1);
    if (!isHorizontalSpace(next)) return null;
    return { from: markNode.from, to: markNode.to + 1, isPrefix: true };
  }
  // Closing ATX hash run (`# Title #`): include the single leading space.
  if (markNode.to === headerNode.to && markNode.from > headerNode.from) {
    const prev = doc.sliceString(markNode.from - 1, markNode.from);
    return {
      from: isHorizontalSpace(prev) ? markNode.from - 1 : markNode.from,
      to: markNode.to,
      isPrefix: false,
    };
  }
  return { from: markNode.from, to: markNode.to, isPrefix: false };
}

/** Replace range for an unordered bullet prefix (`- `, `* `, `+ `), excluding
 *  GFM task items (handled by TaskMarker). Requires a trailing space/tab on the
 *  same line so typing bare `-` (e.g. before `---`) stays visibly raw. */
export function bulletListMarkHideRange(
  doc: Text,
  listMarkNode: SyntaxNode,
): { from: number; to: number } | null {
  if (listMarkNode.from === listMarkNode.to) return null;
  if (taskInfoForListItem(doc, listMarkNode.parent)) return null;
  const mark = doc.sliceString(listMarkNode.from, listMarkNode.to);
  if (!/^[-*+]$/.test(mark)) return null;
  const line = doc.lineAt(listMarkNode.from);
  if (listMarkNode.to >= line.to) return null;
  const next = doc.sliceString(listMarkNode.to, listMarkNode.to + 1);
  if (!isHorizontalSpace(next)) return null;
  return { from: listMarkNode.from, to: listMarkNode.to + 1 };
}

/** Hide range for a blockquote marker (`>` plus its optional single space/tab). */
export function quoteMarkHideRange(
  doc: Text,
  quoteMarkNode: SyntaxNode,
): { from: number; to: number } | null {
  if (quoteMarkNode.from === quoteMarkNode.to) return null;
  const line = doc.lineAt(quoteMarkNode.from);
  const next =
    quoteMarkNode.to < line.to ? doc.sliceString(quoteMarkNode.to, quoteMarkNode.to + 1) : "";
  return {
    from: quoteMarkNode.from,
    to: isHorizontalSpace(next) ? quoteMarkNode.to + 1 : quoteMarkNode.to,
  };
}

/** The document range from the start of the top-level block holding `from` to
 *  the end of the one holding `to`, so a pair is never split by the viewport. */
function enclosingBlocks(
  state: EditorState,
  from: number,
  to: number,
): { from: number; to: number } {
  const tree = syntaxTree(state);
  const top = (pos: number, side: -1 | 1) => {
    let node = tree.resolve(pos, side);
    while (node.parent && node.parent.parent) node = node.parent;
    return node.parent ? node : null;
  };
  return { from: top(from, 1)?.from ?? from, to: top(to, -1)?.to ?? to };
}

/** Matched non-empty `<u>`…`</u>` pairs in the blocks touching `visibleRanges`.
 *  Skips what the preview never styles (tables, code, standalone insertions) and
 *  skips empty `<u></u>` pairs so they can never turn into invisible cursor traps. */
export function underlineSpansInRanges(
  state: EditorState,
  visibleRanges: readonly { from: number; to: number }[],
): UnderlineSpan[] {
  const standaloneInsertions = state.field(standaloneInsertionTokensField, false) ?? [];
  const tags = new Map<number, UnderlineTag>();
  for (const visible of visibleRanges) {
    const range = enclosingBlocks(state, visible.from, visible.to);
    syntaxTree(state).iterate({
      from: range.from,
      to: range.to,
      enter: (node) => {
        const name = node.name;
        if (name === "Table" || name === "FencedCode" || name === "CodeBlock") return false;
        if (standaloneInsertions.some((ins) => ins.from <= node.from && node.to <= ins.to)) {
          return false;
        }
        if (name !== "HTMLTag") return;
        const text = state.doc.sliceString(node.from, node.to);
        const open = UNDERLINE_OPEN.test(text);
        if (!open && !UNDERLINE_CLOSE.test(text)) return;
        let scope = node.node.parent;
        while (scope && scope.name === "CMHighlight") scope = scope.parent;
        tags.set(node.from, {
          from: node.from,
          to: node.to,
          open,
          scope: scope ? `${scope.name}@${scope.from}` : "",
        });
      },
    });
  }
  const spans: UnderlineSpan[] = [];
  const openByScope = new Map<string, UnderlineTag[]>();
  for (const tag of [...tags.values()].sort((a, b) => a.from - b.from)) {
    const stack = openByScope.get(tag.scope) ?? [];
    openByScope.set(tag.scope, stack);
    if (tag.open) {
      stack.push(tag);
    } else {
      const open = stack.pop();
      if (open && tag.from > open.to) {
        spans.push({
          open: { from: open.from, to: open.to },
          close: { from: tag.from, to: tag.to },
        });
      }
    }
  }
  return spans;
}

/** Return the inline destination `URL` child of an `Image` node (`![alt](url)`),
 *  requiring it to sit after the opening destination `(` LinkMark so a URL
 *  inside the alt text (`![https://example.com](pic.png)` or a reference image
 *  `![https://example.com][ref]`) is never mistaken for the image destination. */
export function imageDestinationUrlNode(doc: Text, imgNode: SyntaxNode): SyntaxNode | null {
  const marks = imgNode.getChildren("LinkMark");
  if (marks.length < 3) return null;
  const openParen = marks[2]!;
  if (doc.sliceString(openParen.from, openParen.to) !== "(") return null;
  return imgNode.getChildren("URL").find((u) => u.from >= openParen.to) ?? null;
}
