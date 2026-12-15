// Block formatting for the title-bar toolbar: paragraph style (Normal / headings) and
// lists, applied to every line the selection touches. Pure helpers plus thin
// CodeMirror commands, like editor/formatting.ts for bold and italic.
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection } from "@codemirror/state";
import type { ChangeSpec, EditorState, Line, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { scanTokens } from "../lib/criticmarkup";
import { detailsFoldField, isDetailsBlockOpen } from "./detailsFold";

export type BlockStyle = 0 | 1 | 2 | 3; // 0 = normal text
export type ListKind = "bullet" | "number" | "todo";

const HEADING = /^(#{1,6})[ \t]+/;
const CLOSING_HASHES = /[ \t]+#+[ \t]*$/;
const LIST = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/;
const TASK_LINE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ xX]\][ \t]+/;
const BULLET_LINE = /^[ \t]*[-*+][ \t]+/;
const NUMBER_LINE = /^[ \t]*\d{1,9}[.)][ \t]+/;

function isListKind(text: string, kind: ListKind): boolean {
  if (kind === "todo") return TASK_LINE.test(text);
  if (TASK_LINE.test(text)) return false;
  return kind === "bullet" ? BULLET_LINE.test(text) : NUMBER_LINE.test(text);
}

interface InlineDetailsBounds {
  /** Start of raw body segment right after a preceding inline tag on this line, or null. */
  headerTo: number | null;
  /** End of raw body segment right before a following inline tag on this line, or null. */
  footerFrom: number | null;
  /** When formatting inside an inline nested `<details>` that starts mid-line,
   *  the span of whitespace immediately before the nested `<details>` opener
   *  that should become `\n\n` so the nested section starts on its own line. */
  splitBeforeOpen?: Span;
}

interface TouchedLine {
  from: number;
  text: string;
  /** The caret sits on this (empty) line: format it even though it is blank. */
  caret: boolean;
  /** Present when this line carries an inline `<details>` header and/or footer
   *  alongside editable body text (e.g. `<details open><summary>T</summary>Body</details>`). */
  inlineDetails?: InlineDetailsBounds;
}

interface Span {
  from: number;
  to: number;
}

function multiLineTokens(state: EditorState): Span[] {
  const text = state.doc.toString();
  return scanTokens(text)
    .filter((token) => text.slice(token.from, token.to).includes("\n"))
    .map(({ from, to }) => ({ from, to }));
}

const startsInside = (spans: Span[], lineFrom: number) =>
  spans.some(({ from, to }) => lineFrom > from && lineFrom < to);

/** Build a single `TouchedLine` for an editable body slice `[rawStart, rawEnd]`
 *  on `line` that carries inline `<details>` tags. */
function makeInlineDetailsTouchedLine(
  state: EditorState,
  line: Line,
  caret: boolean,
  rawStart: number,
  rawEnd: number,
  headerTo: number | null,
  footerFrom: number | null,
  splitBeforeOpen?: Span,
): TouchedLine | null {
  if (rawEnd < rawStart) return null;
  const rawBody = state.doc.sliceString(rawStart, rawEnd);
  const leadSpace = headerTo !== null ? (/^[ \t]*/.exec(rawBody)?.[0].length ?? 0) : 0;
  const trailSpace = footerFrom !== null ? (/[ \t]*$/.exec(rawBody.slice(leadSpace))?.[0].length ?? 0) : 0;
  const bodyFrom = rawStart + leadSpace;
  const bodyTo = rawEnd - trailSpace;
  return {
    from: bodyFrom,
    text: state.doc.sliceString(bodyFrom, bodyTo),
    caret,
    inlineDetails: { headerTo, footerFrom, splitBeforeOpen },
  };
}

/** Return the formattable line slice(s) for `line` under selection `[selFrom, selTo]`
 *  (clamped to `line`). Pure `<details>` wrapper lines and folded sections return `[]`.
 *  For a line sharing inline `<details>` tags, empty carets resolve the deepest
 *  enclosing body at the caret, while non-empty selections (e.g. Select All)
 *  collect every editable body segment on `line` intersecting `[selFrom, selTo]`. */
function classifyDetailsLine(
  state: EditorState,
  line: Line,
  caret: boolean,
  selFrom: number,
  selTo: number,
): TouchedLine[] {
  const foldState = state.field(detailsFoldField, false);
  if (!foldState || foldState.layouts.length === 0) {
    return [{ from: line.from, text: line.text, caret }];
  }

  const hiddenByFolded = new Set<number>();
  const openLayouts: Array<{ idx: number; layout: (typeof foldState.layouts)[number] }> = [];

  for (let idx = 0; idx < foldState.layouts.length; idx += 1) {
    const layout = foldState.layouts[idx]!;
    const { block } = layout;
    if (block.parentIndex !== null && hiddenByFolded.has(block.parentIndex)) {
      hiddenByFolded.add(idx);
      continue;
    }
    const open = isDetailsBlockOpen(foldState, block);
    if (!open) {
      hiddenByFolded.add(idx);
      if (line.from >= block.from && line.to <= block.to) return [];
      continue;
    }

    if (layout.headerIsBlock && line.from >= layout.headerRange.from && line.to <= layout.headerRange.to) {
      return [];
    }
    if (layout.footerIsBlock && line.from >= layout.footerRange.from && line.to <= layout.footerRange.to) {
      return [];
    }

    openLayouts.push({ idx, layout });
  }

  // Does any open block have an inline wrapper on this line, or does any
  // visible folded child sit inline inside an open block on this line?
  const hasInlineWrapperOnLine =
    openLayouts.some(
      ({ layout: { block, headerIsBlock, footerIsBlock } }) =>
        (!headerIsBlock && block.openTagFrom < line.to && block.headerTo > line.from) ||
        (!footerIsBlock && block.closeTagFrom < line.to && block.closeTagTo > line.from),
    ) ||
    foldState.layouts.some((layout) => {
      const { block } = layout;
      if (block.parentIndex !== null && hiddenByFolded.has(block.parentIndex)) return false;
      return !isDetailsBlockOpen(foldState, block) && !layout.foldedIsBlock && block.from < line.to && block.to > line.from;
    });
  if (!hasInlineWrapperOnLine) {
    return [{ from: line.from, text: line.text, caret }];
  }

  // Empty caret: keep exact caret-based ownership (deepest body containing caret).
  if (caret) {
    const focusPos = selFrom;
    let ownerEntry: { idx: number; layout: (typeof foldState.layouts)[number] } | null = null;
    for (const entry of openLayouts) {
      const { block } = entry.layout;
      if (block.bodyFrom <= focusPos && focusPos <= block.bodyTo) {
        if (!ownerEntry || block.depth >= ownerEntry.layout.block.depth) {
          ownerEntry = entry;
        }
      }
    }
    if (!ownerEntry) return [];

    const owner = ownerEntry.layout.block;
    let headerTo: number | null =
      !ownerEntry.layout.headerIsBlock && owner.headerTo > line.from && owner.headerTo <= line.to
        ? owner.headerTo
        : null;
    let footerFrom: number | null =
      !ownerEntry.layout.footerIsBlock && owner.closeTagFrom >= line.from && owner.closeTagFrom < line.to
        ? owner.closeTagFrom
        : null;

    // Clip against ALL direct children (both open and folded) on this line so
    // formatting sibling prose never wraps a folded child into a list or heading.
    for (const layout of foldState.layouts) {
      const child = layout.block;
      if (child.parentIndex !== ownerEntry.idx) continue;
      if (child.closeTagTo > line.from && child.closeTagTo <= focusPos) {
        headerTo = headerTo === null ? child.closeTagTo : Math.max(headerTo, child.closeTagTo);
      }
      if (child.openTagFrom < line.to && child.openTagFrom >= focusPos) {
        footerFrom = footerFrom === null ? child.openTagFrom : Math.min(footerFrom, child.openTagFrom);
      }
    }

    if (headerTo === null && footerFrom === null) {
      return [{ from: line.from, text: line.text, caret }];
    }

    let splitBeforeOpen: Span | undefined;
    if (owner.depth > 0 && owner.openTagFrom > line.from && owner.openTagFrom < line.to) {
      const before = state.doc.sliceString(line.from, owner.openTagFrom);
      const trail = /[ \t]*$/.exec(before)?.[0].length ?? 0;
      splitBeforeOpen = { from: owner.openTagFrom - trail, to: owner.openTagFrom };
    }

    const item = makeInlineDetailsTouchedLine(
      state,
      line,
      caret,
      headerTo ?? line.from,
      footerFrom ?? line.to,
      headerTo,
      footerFrom,
      splitBeforeOpen,
    );
    return item ? [item] : [];
  }

  // Non-empty selection: collect every editable body segment on `line`
  // intersecting `[selFrom, selTo]` (e.g. Select All over `<details>…</details>`
  // or a selection starting in preceding prose and extending into a body).
  const results: TouchedLine[] = [];
  for (const entry of openLayouts) {
    const { block, headerIsBlock, footerIsBlock } = entry.layout;
    const bodyLineFrom = Math.max(line.from, block.bodyFrom);
    const bodyLineTo = Math.min(line.to, block.bodyTo);
    if (bodyLineTo <= bodyLineFrom) continue;
    if (bodyLineFrom >= selTo || bodyLineTo <= selFrom) continue;

    // Partition this block's body on `line` around all direct child blocks
    // (both open and folded) so formatting never swallows a folded child.
    const childrenOnLine = foldState.layouts
      .map((l) => l.block)
      .filter((c) => c.parentIndex === entry.idx && c.openTagFrom < bodyLineTo && c.closeTagTo > bodyLineFrom)
      .sort((a, b) => a.openTagFrom - b.openTagFrom);

    const segments: Array<{
      rawStart: number;
      rawEnd: number;
      headerTo: number | null;
      footerFrom: number | null;
    }> = [];
    let segStart = bodyLineFrom;
    let segHeaderTo: number | null =
      !headerIsBlock && block.headerTo > line.from && block.headerTo <= line.to
        ? block.headerTo
        : null;

    for (const child of childrenOnLine) {
      if (child.openTagFrom > segStart) {
        segments.push({
          rawStart: segStart,
          rawEnd: child.openTagFrom,
          headerTo: segHeaderTo,
          footerFrom: child.openTagFrom,
        });
      }
      segStart = Math.min(bodyLineTo, child.closeTagTo);
      segHeaderTo = segStart > line.from ? segStart : null;
    }

    if (segStart < bodyLineTo) {
      const segFooterFrom =
        !footerIsBlock && block.closeTagFrom >= line.from && block.closeTagFrom < line.to
          ? block.closeTagFrom
          : null;
      segments.push({
        rawStart: segStart,
        rawEnd: bodyLineTo,
        headerTo: segHeaderTo,
        footerFrom: segFooterFrom,
      });
    }

    for (const seg of segments) {
      if (seg.rawStart >= selTo || seg.rawEnd <= selFrom) continue;
      const item = makeInlineDetailsTouchedLine(
        state,
        line,
        false,
        seg.rawStart,
        seg.rawEnd,
        seg.headerTo,
        seg.footerFrom,
      );
      if (item && item.text.trim() !== "") results.push(item);
    }
  }

  return results.sort((a, b) => a.from - b.from);
}

/** Lines the selection touches, except lines that start inside a multi-line
 * CriticMarkup construct (a comment body) or pure `<details>` wrapper lines:
 * a prefix there would split or corrupt the construct. */
function touchedLines(state: EditorState): TouchedLine[] {
  const lines = new Map<string, TouchedLine>();
  const inside = multiLineTokens(state);
  for (const range of state.selection.ranges) {
    const first = state.doc.lineAt(range.from).number;
    let last = state.doc.lineAt(range.to).number;
    // A selection ending at a line's start (a triple-click, Mod-L) stops at
    // the line before.
    if (!range.empty && last > first && state.doc.line(last).from === range.to) last -= 1;
    for (let n = first; n <= last; n++) {
      const line = state.doc.line(n);
      if (startsInside(inside, line.from)) continue;
      const selFrom = Math.max(line.from, Math.min(line.to, range.from));
      const selTo = Math.max(line.from, Math.min(line.to, range.to));
      for (const item of classifyDetailsLine(state, line, range.empty, selFrom, selTo)) {
        lines.set(`${n}:${item.from}`, item);
      }
    }
  }
  return [...lines.values()];
}

interface SetextHeading {
  level: 1 | 2;
  /** Where the title text starts, after any quote or list marker. */
  from: number;
  /** Where the parsed Setext heading ends (`heading.to`), never past trailing tags on the underline line. */
  to: number;
  firstLine: number;
  underlineLine: number;
  underlineFrom: number;
  underlineTo: number;
}

/** Whether `[from, to]` on one line holds only whitespace and parsed block-container
 *  markers (`ListMark` / `QuoteMark`), rejecting sibling `<details>` tags or prose. */
function isOnlyBlockContainerPrefix(doc: Text, tree: Tree, from: number, to: number): boolean {
  const marks: Array<{ from: number; to: number }> = [];
  tree.iterate({
    from,
    to,
    enter: (node) => {
      if (node.name === "QuoteMark" || node.name === "ListMark") {
        const mFrom = Math.max(from, node.from);
        const mTo = Math.min(to, node.to);
        if (mFrom < mTo) marks.push({ from: mFrom, to: mTo });
        return false;
      }
      return undefined;
    },
  });
  marks.sort((a, b) => a.from - b.from);
  let cursor = from;
  for (const m of marks) {
    if (m.from > cursor && !/^[ \t]*$/.test(doc.sliceString(cursor, m.from))) {
      return false;
    }
    cursor = Math.max(cursor, m.to);
  }
  return cursor >= to || /^[ \t]*$/.test(doc.sliceString(cursor, to));
}

/** The Setext heading whose title or underline contains `pos`. One that begins
 * or ends inside a multi-line comment is the comment's text, so it is not one. */
function setextHeadingOn(state: EditorState, tree: Tree, pos: number): SetextHeading | null {
  const { doc } = state;
  const line = doc.lineAt(pos);
  const found: SyntaxNode[] = [];
  tree.iterate({
    from: line.from,
    to: line.to,
    enter: (node) => {
      if (node.name === "SetextHeading1" || node.name === "SetextHeading2") found.push(node.node);
    },
  });
  const heading = found.find((node) => {
    if (pos >= node.from && pos <= node.to) return true;
    if (pos < node.from && doc.lineAt(node.from).number === line.number) {
      return isOnlyBlockContainerPrefix(doc, tree, pos, node.from);
    }
    if (pos > node.to && doc.lineAt(node.to).number === line.number) {
      return /^[ \t]*$/.test(doc.sliceString(node.to, pos));
    }
    return false;
  });
  const underline = heading?.getChild("HeaderMark");
  if (!heading || !underline) return null;
  const firstLine = doc.lineAt(heading.from).number;
  const underlineLine = doc.lineAt(underline.from).number;
  const tokens = multiLineTokens(state);
  if (startsInside(tokens, heading.from) || startsInside(tokens, underline.from)) return null;
  return {
    level: heading.name === "SetextHeading1" ? 1 : 2,
    from: heading.from,
    to: heading.to,
    firstLine,
    underlineLine,
    underlineFrom: underline.from,
    underlineTo: underline.to,
  };
}

/** A bound on parsing the document up to the selection, spent once per region. The
 *  50 ms default ran out on a busy machine, and a style choice then did nothing. */
const PARSE_BUDGET_MS = 1000;

/** The style of the line holding the main cursor. */
export function currentBlockStyle(state: EditorState): BlockStyle {
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  const tree = ensureSyntaxTree(state, line.to, PARSE_BUDGET_MS);
  const setext = tree && setextHeadingOn(state, tree, head);
  if (setext) return setext.level;
  const bodySlice = classifyDetailsLine(state, line, true, head, head)[0]?.text ?? line.text;
  const level = HEADING.exec(bodySlice)?.[1].length ?? 0;
  return (level > 3 ? 3 : level) as BlockStyle;
}

const formattable = ({ text, caret }: TouchedLine) => caret || text.trim() !== "";

/** Where a continuation line's text starts: past the quote markers the parser
 * read on it, since a `>` in deeper-indented paragraph text is literal. */
function continuationTextStart(tree: Tree, line: Line): number {
  let start = line.from;
  tree.iterate({
    from: line.from,
    to: line.to,
    enter: (node) => {
      if (node.name === "QuoteMark") start = Math.max(start, node.to);
    },
  });
  return start + /^[ \t]*/.exec(line.text.slice(start - line.from))![0].length;
}

/** Where the break after `line` starts: a hard break's backslash or spaces go with it. */
function lineBreakStart(tree: Tree, line: Line): number {
  let start = line.to;
  tree.iterate({
    from: line.to,
    to: line.to,
    enter: (node) => {
      if (node.name === "HardBreak") start = node.from;
    },
  });
  return start;
}

/** Drops the underline. Any other style becomes ATX, the only form with a level 3,
 * and ATX is one line, so a multi-line title is joined, unless a comment spans its
 * lines: that heading stays as it is, since ATX would split the comment across blocks. */
function setextChanges(state: EditorState, tree: Tree, heading: SetextHeading, style: BlockStyle): ChangeSpec[] {
  const { doc } = state;
  const underline = doc.line(heading.underlineLine);
  const lastTitleLine = doc.line(heading.underlineLine - 1);
  // Keep any non-whitespace content that shares the underline's physical line
  // after the parsed HeaderMark (such as a compact `</details>` footer and any
  // adjacent sibling `<details>` section) intact.
  const underlineEnd = Math.min(underline.to, Math.max(heading.to, heading.underlineTo));
  const hasTrailingOnUnderline = underline.text.slice(underlineEnd - underline.from).trim() !== "";
  const leadingOnUnderline = underline.text.slice(0, heading.underlineFrom - underline.from);
  const inlineUnderlineDeleteFrom = /^[ \t]*$/.test(leadingOnUnderline)
    ? underline.from
    : heading.underlineFrom;

  if (style === 0) {
    if (hasTrailingOnUnderline) {
      return [{ from: inlineUnderlineDeleteFrom, to: underlineEnd, insert: "" }];
    }
    const next = heading.underlineLine < doc.lines ? doc.line(heading.underlineLine + 1) : null;
    // Plain text swallows or reinterprets whatever follows it directly (a rule, an
    // indented code block), so the emptied underline stays as the paragraph boundary.
    const needsBoundary = next !== null && next.text.trim() !== "";
    return [{ from: needsBoundary ? heading.underlineFrom : lastTitleLine.to, to: underline.to, insert: "" }];
  }
  const changes: ChangeSpec[] = [
    hasTrailingOnUnderline
      ? { from: inlineUnderlineDeleteFrom, to: underlineEnd, insert: "" }
      : { from: lastTitleLine.to, to: underline.to, insert: "" },
    { from: heading.from, insert: `${"#".repeat(style)} ` },
  ];
  const tokens = multiLineTokens(state);
  for (let n = heading.firstLine + 1; n < heading.underlineLine; n++) {
    const line = doc.line(n);
    if (startsInside(tokens, line.from)) return [];
    changes.push({ from: lineBreakStart(tree, doc.line(n - 1)), to: continuationTextStart(tree, line), insert: " " });
  }
  // Unescaped, a trailing hash run would read as the ATX closing marker.
  const closing = CLOSING_HASHES.exec(lastTitleLine.text);
  if (closing) changes.push({ from: lastTitleLine.from + closing.index + closing[0].indexOf("#"), insert: "\\" });
  return changes;
}

export function blockStyleChanges(state: EditorState, style: BlockStyle): ChangeSpec[] {
  const touched = touchedLines(state).filter(formattable);
  const last = touched.at(-1);
  const tree = last ? ensureSyntaxTree(state, last.from + last.text.length, PARSE_BUDGET_MS) : null;
  if (!tree) return [];
  const handled = new Set<number>();
  return touched.flatMap(({ from, text, inlineDetails }) => {
    const setext = setextHeadingOn(state, tree, from);
    if (setext) {
      if (handled.has(setext.from)) return [];
      handled.add(setext.from);
      return setextChanges(state, tree, setext, style);
    }
    if (inlineDetails) {
      const opening = HEADING.exec(text);
      const closing = opening ? CLOSING_HASHES.exec(text) : null;
      if (style === 0 && !opening) return [];
      const prefix = style === 0 ? "" : `${"#".repeat(style)} `;
      const changes: ChangeSpec[] = [];
      if (inlineDetails.splitBeforeOpen) {
        changes.push({
          from: inlineDetails.splitBeforeOpen.from,
          to: inlineDetails.splitBeforeOpen.to,
          insert: "\n\n",
        });
      }
      if (inlineDetails.headerTo !== null) {
        changes.push({
          from: inlineDetails.headerTo,
          to: from + (opening?.[0].length ?? 0),
          insert: `\n\n${prefix}`,
        });
      } else {
        changes.push({
          from,
          to: from + (opening?.[0].length ?? 0),
          insert: prefix,
        });
      }
      if (closing && inlineDetails.footerFrom !== null) {
        changes.push({ from: from + closing.index, to: inlineDetails.footerFrom, insert: "\n\n" });
      } else {
        if (closing) {
          changes.push({ from: from + closing.index, to: from + text.length, insert: "" });
        }
        if (inlineDetails.footerFrom !== null) {
          changes.push({ from: from + text.length, to: inlineDetails.footerFrom, insert: "\n\n" });
        }
      }
      return changes;
    }
    const opening = HEADING.exec(text);
    const changes: ChangeSpec[] = [
      { from, to: from + (opening?.[0].length ?? 0), insert: style === 0 ? "" : `${"#".repeat(style)} ` },
    ];
    const closing = opening ? CLOSING_HASHES.exec(text) : null;
    if (closing) changes.push({ from: from + closing.index, to: from + text.length, insert: "" });
    return changes;
  });
}

export function listChanges(state: EditorState, kind: ListKind): ChangeSpec[] {
  const lines = touchedLines(state).filter(formattable);
  const allAlready = lines.length > 0 && lines.every(({ text }) => isListKind(text, kind));
  return lines.flatMap(({ from, text, inlineDetails }, index): ChangeSpec[] => {
    const existing = LIST.exec(text);
    const indent = existing?.[1] ?? /^[ \t]*/.exec(text)![0];
    const to = from + (existing?.[0].length ?? indent.length);
    if (allAlready) return [{ from: from + indent.length, to, insert: "" }];
    // In a mixed selection, keep already-checked/unchecked tasks intact when adding todos.
    if (kind === "todo" && TASK_LINE.test(text)) return [];
    const insert =
      kind === "todo" ? "- [ ] " : kind === "bullet" ? "- " : `${index + 1}. `;
    if (inlineDetails) {
      const changes: ChangeSpec[] = [];
      if (inlineDetails.splitBeforeOpen) {
        changes.push({
          from: inlineDetails.splitBeforeOpen.from,
          to: inlineDetails.splitBeforeOpen.to,
          insert: "\n\n",
        });
      }
      if (inlineDetails.headerTo !== null) {
        changes.push({
          from: inlineDetails.headerTo,
          to,
          insert: `\n\n${insert}`,
        });
      } else {
        changes.push({ from: from + indent.length, to, insert });
      }
      if (inlineDetails.footerFrom !== null) {
        changes.push({ from: from + text.length, to: inlineDetails.footerFrom, insert: "\n\n" });
      }
      return changes;
    }
    return [{ from: from + indent.length, to, insert }];
  });
}

function mapBlockFormatSelection(
  state: EditorState,
  changes: ReturnType<EditorState["changes"]>,
): EditorSelection {
  const inlineFooters = new Set<number>();
  for (const line of touchedLines(state)) {
    if (line.inlineDetails?.footerFrom != null) {
      inlineFooters.add(line.inlineDetails.footerFrom);
    }
  }
  const mapPos = (pos: number) =>
    changes.mapPos(pos, inlineFooters.has(pos) ? -1 : 1);
  return EditorSelection.create(
    state.selection.ranges.map((range) =>
      range.empty
        ? EditorSelection.cursor(mapPos(range.head))
        : EditorSelection.range(mapPos(range.anchor), mapPos(range.head)),
    ),
    state.selection.mainIndex,
  );
}

export function setBlockStyle(view: EditorView, style: BlockStyle) {
  const specs = blockStyleChanges(view.state, style);
  if (specs.length === 0) {
    view.focus();
    return;
  }
  const changes = view.state.changes(specs);
  view.dispatch({
    changes,
    selection: mapBlockFormatSelection(view.state, changes),
    userEvent: "input.format",
  });
  view.focus();
}

export function toggleList(view: EditorView, kind: ListKind) {
  const specs = listChanges(view.state, kind);
  if (specs.length === 0) {
    view.focus();
    return;
  }
  const changes = view.state.changes(specs);
  view.dispatch({
    changes,
    selection: mapBlockFormatSelection(view.state, changes),
    userEvent: "input.format",
  });
  view.focus();
}

/** `[label](url)` for `text`, with literal brackets escaped, and the offsets
 * of `url` within it. */
export function linkInsert(text: string): { insert: string; url: [number, number] } {
  const label = (text || "link").replace(/([[\]\\])/g, "\\$1");
  const start = label.length + 3;
  return { insert: `[${label}](url)`, url: [start, start + 3] };
}

/** Wrap the selection as a link and select `url` to type over. */
export function insertLink(view: EditorView) {
  const { from, to } = view.state.selection.main;
  const { insert, url } = linkInsert(view.state.sliceDoc(from, to));
  view.dispatch({
    changes: { from, to, insert },
    selection: EditorSelection.single(from + url[0], from + url[1]),
    userEvent: "input.format",
  });
  view.focus();
}
