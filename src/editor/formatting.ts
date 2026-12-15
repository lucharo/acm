// ── Inline formatting (⌘B bold, ⌘I italic, ⌘U underline) ─────────────────────
// Google-Docs-style emphasis toggles over the markdown buffer: ⌘B wraps the
// selection in `**…**`, ⌘I in `*…*`, ⌘U in `<u>…</u>` (Markdown has no underline;
// plain HTML renders on GitHub and cannot be read as CriticMarkup, #38). Each toggle is symmetric — wrap plain text,
// UNWRAP text that's already emphasised (markers inside OR just outside the
// selection), or, with an empty selection, drop the marker pair and park the
// cursor between them so you can just start typing (same as Google Docs).
//
// These MUST live in the editor keymap at higher precedence than the default
// keymap — CodeMirror's defaultKeymap binds ⌘I to `selectParentSyntax` (and ⌘U
// to `undoSelection`), so a window-level listener would fire only AFTER that ran
// and would toggle emphasis over the wrong (re-selected) range. The keymap binding returns true, so the
// default command never runs.
//
// markdownPreview already renders StrongEmphasis/Emphasis and hides the `*`/`**`
// markers off the active line, and pairs `<u>`/`</u>` the same way, so a toggled
// span reads as bold/italic/underlined the moment the cursor leaves its line.

import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState, StateEffect, StateField } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import type { Command, KeyBinding } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { clipRangesToEditableDetailsBodies } from "./detailsFold";
import { escapeLinkLabel, formatMarkdownDestination, validateLinkUrl } from "./inlineEditModels";
import { underlineSpansInRanges } from "./markdownHiddenRanges";
import {
  collectLinkDefinitions,
  resolveAutolinkNode,
  resolveLinkNode,
  resolveUrlNode,
} from "./markdownLinks";

export type InlineFormatKind = "bold" | "italic" | "underline";

export interface PendingFormatBridge {
  closeFrom: number;
  closeTo: number;
  formats: ReadonlySet<InlineFormatKind>;
}

export interface PendingFormatState {
  pos: number;
  formats: ReadonlySet<InlineFormatKind>;
  /** When the user typed trailing whitespace at an emphasis closing boundary
   *  (`**word** |`), remembers that closing delimiter so typing the next word
   *  seamlessly extends the span (`**word next**`) rather than breaking emphasis
   *  with `**word **` or starting a fragmented `**word** **next**`. */
  bridge?: PendingFormatBridge;
}

export const setPendingFormats = StateEffect.define<PendingFormatState | null>();

/** Tracks active inline formats toggled with an empty selection in rich preview,
 *  so `⌘B`/`⌘I`/`⌘U` never dump invisible `<u></u>` or stray `****` into the doc. */
export const pendingFormatField = StateField.define<PendingFormatState | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setPendingFormats)) return effect.value;
    }
    if (!value) return null;
    if (tr.docChanged) return null;
    if (tr.selection) {
      if (
        tr.selection.ranges.length !== 1 ||
        !tr.selection.main.empty ||
        tr.selection.main.head !== value.pos
      ) {
        return null;
      }
    }
    return value;
  },
});

const PENDING_ORDER: readonly InlineFormatKind[] = ["underline", "bold", "italic"];

function delimitersForKind(kind: InlineFormatKind): { open: string; close: string } {
  if (kind === "bold") return { open: "**", close: "**" };
  if (kind === "italic") return { open: "*", close: "*" };
  return UNDERLINE;
}

function formatKindOf(marker: ToggleMarker): InlineFormatKind | null {
  if (marker === "**") return "bold";
  if (marker === "*") return "italic";
  if (typeof marker !== "string" && marker.open === "<u>" && marker.close === "</u>") {
    return "underline";
  }
  return null;
}

interface EnclosingFormatSpan {
  openFrom: number;
  openTo: number;
  closeFrom: number;
  closeTo: number;
}

function enclosingFormatSpan(
  state: EditorState,
  pos: number,
  kind: InlineFormatKind,
): EnclosingFormatSpan | null {
  if (kind === "underline") {
    const span = underlineSpansInRanges(state, [{ from: pos, to: pos }]).find(
      (s) => s.open.to <= pos && pos <= s.close.from,
    );
    return span
      ? {
          openFrom: span.open.from,
          openTo: span.open.to,
          closeFrom: span.close.from,
          closeTo: span.close.to,
        }
      : null;
  }

  const targetNode = kind === "bold" ? "StrongEmphasis" : "Emphasis";
  const tree = syntaxTree(state);
  const checkFrom = (start: SyntaxNode | null): EnclosingFormatSpan | null => {
    for (let cur = start; cur; cur = cur.parent) {
      if (cur.name !== targetNode) continue;
      const marks = cur.getChildren("EmphasisMark");
      if (marks.length < 2) continue;
      const open = marks[0]!;
      const close = marks[marks.length - 1]!;
      if (open.to <= pos && pos <= close.from) {
        return { openFrom: open.from, openTo: open.to, closeFrom: close.from, closeTo: close.to };
      }
    }
    return null;
  };
  return checkFrom(tree.resolveInner(pos, -1)) ?? checkFrom(tree.resolveInner(pos, 1));
}

/** Which inline formats are currently active at the main cursor (either inside a
 *  formatted span or armed via pending empty-selection toggle). */
export function activeInlineFormats(state: EditorState): {
  bold: boolean;
  italic: boolean;
  underline: boolean;
} {
  const main = state.selection.main;
  const pos = main.head;
  const pending = state.field(pendingFormatField, false);
  const hasPending = (kind: InlineFormatKind) =>
    Boolean(main.empty && pending && pending.pos === pos && pending.formats.has(kind));
  return {
    bold: hasPending("bold") || enclosingFormatSpan(state, pos, "bold") !== null,
    italic: hasPending("italic") || enclosingFormatSpan(state, pos, "italic") !== null,
    underline: hasPending("underline") || enclosingFormatSpan(state, pos, "underline") !== null,
  };
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const NON_PROSE_WORD_ANCESTORS = new Set([
  "InlineCode",
  "FencedCode",
  "CodeBlock",
  "LinkReference",
  "CMComment",
]);

interface BareOrAutolinkSpan {
  kind: "bare" | "autolink";
  from: number;
  to: number;
  textFrom: number;
  textTo: number;
  dest: string;
}

/** Resolve a bare GFM URL (`https://example.com`) or angle-bracket autolink
 *  (`<https://example.com>`) covering `[from, to]` so formatting inside its
 *  visible text converts it to an explicit `[label](dest)` link instead of
 *  mutating the destination URL. */
function bareOrAutolinkCovering(
  state: EditorState,
  from: number,
  to: number,
): BareOrAutolinkSpan | null {
  const tree = syntaxTree(state);
  const defs = collectLinkDefinitions(state);
  const checkFrom = (start: SyntaxNode | null): BareOrAutolinkSpan | null => {
    for (let cur = start; cur; cur = cur.parent) {
      if (
        cur.name === "Link" ||
        cur.name === "Image" ||
        cur.name === "LinkReference" ||
        NON_PROSE_WORD_ANCESTORS.has(cur.name)
      ) {
        return null;
      }
      if (cur.name === "Autolink") {
        const resolved = resolveAutolinkNode(state, cur, defs);
        if (!resolved) return null;
        const marks = cur.getChildren("LinkMark");
        if (marks.length < 2) return null;
        const textFrom = marks[0]!.to;
        const textTo = marks[marks.length - 1]!.from;
        if (from < textFrom || to > textTo) return null;
        const validated = validateLinkUrl(resolved.displayUrl);
        if (!validated.ok) return null;
        return {
          kind: "autolink",
          from: cur.from,
          to: cur.to,
          textFrom,
          textTo,
          dest: formatMarkdownDestination(validated.url),
        };
      }
      if (cur.name === "URL") {
        // An Autolink's child URL belongs to the enclosing Autolink node.
        if (cur.parent?.name === "Autolink") continue;
        const resolved = resolveUrlNode(state, cur, defs);
        if (!resolved) return null;
        if (from < resolved.from || to > resolved.to) return null;
        const validated = validateLinkUrl(resolved.displayUrl);
        if (!validated.ok) return null;
        return {
          kind: "bare",
          from: resolved.from,
          to: resolved.to,
          textFrom: resolved.from,
          textTo: resolved.to,
          dest: formatMarkdownDestination(validated.url),
        };
      }
    }
    return null;
  };
  return (
    checkFrom(tree.resolveInner(from, 1)) ??
    (from > 0 ? checkFrom(tree.resolveInner(from, -1)) : null)
  );
}

function insideNonProseWordAncestor(state: EditorState, pos: number): boolean {
  const tree = syntaxTree(state);
  const check = (start: SyntaxNode | null): boolean => {
    for (let cur = start; cur; cur = cur.parent) {
      if (NON_PROSE_WORD_ANCESTORS.has(cur.name)) return true;
    }
    return false;
  };
  return check(tree.resolveInner(pos, -1)) || check(tree.resolveInner(pos, 1));
}

function enclosingPlainWord(state: EditorState, pos: number): { from: number; to: number } | null {
  if (insideNonProseWordAncestor(state, pos)) return null;
  const line = state.doc.lineAt(pos);
  const offset = pos - line.from;
  if (offset <= 0 || offset >= line.text.length) return null;
  // Strictly inside a word (word char on BOTH sides) so `word|` still starts a
  // pending format cleanly rather than retroactively formatting the previous word.
  if (!WORD_CHAR.test(line.text[offset - 1]!) || !WORD_CHAR.test(line.text[offset]!)) {
    return null;
  }
  let start = offset - 1;
  while (start > 0 && WORD_CHAR.test(line.text[start - 1]!)) start -= 1;
  let end = offset + 1;
  while (end < line.text.length && WORD_CHAR.test(line.text[end]!)) end += 1;
  return { from: line.from + start, to: line.from + end };
}

function sameFormatSet(
  a: ReadonlySet<InlineFormatKind>,
  b: ReadonlySet<InlineFormatKind>,
): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

interface ClosingEmphasisChain extends PendingFormatBridge {
  /** True only when every delimiter in the chain is bold/italic (can bridge a
   *  trailing space back into the same span on continued typing). */
  bridgeable: boolean;
}

/** Find a contiguous chain of closing `StrongEmphasis` / `Emphasis` /
 *  `Strikethrough` markers starting right at `pos` (e.g. `**word|**`,
 *  `***word|***`, `~~word|~~`). */
function closingEmphasisChainAt(
  state: EditorState,
  pos: number,
): ClosingEmphasisChain | null {
  const found: Array<{ kind: "bold" | "italic" | "strike"; closeFrom: number; closeTo: number }> = [];
  const seen = new Set<string>();
  const tree = syntaxTree(state);

  const collectFrom = (start: SyntaxNode | null) => {
    for (let cur = start; cur; cur = cur.parent) {
      if (
        cur.name !== "StrongEmphasis" &&
        cur.name !== "Emphasis" &&
        cur.name !== "Strikethrough"
      ) {
        continue;
      }
      const markName = cur.name === "Strikethrough" ? "StrikethroughMark" : "EmphasisMark";
      const marks = cur.getChildren(markName);
      if (marks.length < 2) continue;
      const open = marks[0]!;
      const close = marks[marks.length - 1]!;
      if (open.to <= pos && pos <= close.from) {
        const key = `${close.from}:${close.to}`;
        if (!seen.has(key)) {
          seen.add(key);
          found.push({
            kind:
              cur.name === "StrongEmphasis"
                ? "bold"
                : cur.name === "Emphasis"
                  ? "italic"
                  : "strike",
            closeFrom: close.from,
            closeTo: close.to,
          });
        }
      }
    }
  };
  collectFrom(tree.resolveInner(pos, -1));
  collectFrom(tree.resolveInner(pos, 1));

  if (found.length === 0) return null;
  found.sort((a, b) => a.closeFrom - b.closeFrom || a.closeTo - b.closeTo);

  let cursor = pos;
  const formats = new Set<InlineFormatKind>();
  let bridgeable = true;
  let matched = false;
  for (const item of found) {
    if (item.closeFrom === cursor && item.closeTo > item.closeFrom) {
      matched = true;
      if (item.kind === "strike") bridgeable = false;
      else formats.add(item.kind);
      cursor = item.closeTo;
    }
  }
  if (!matched) return null;
  return { closeFrom: pos, closeTo: cursor, formats, bridgeable: bridgeable && formats.size > 0 };
}

/** Find a contiguous chain of opening `StrongEmphasis` / `Emphasis` /
 *  `Strikethrough` markers ending right at `pos` (e.g. `**|word**`,
 *  `*|word*`, `***|word***`, `~~|word~~`). */
function openingEmphasisChainAt(
  state: EditorState,
  pos: number,
): { openFrom: number; openTo: number } | null {
  const found: Array<{ openFrom: number; openTo: number }> = [];
  const seen = new Set<string>();
  const tree = syntaxTree(state);

  const collectFrom = (start: SyntaxNode | null) => {
    for (let cur = start; cur; cur = cur.parent) {
      if (
        cur.name !== "StrongEmphasis" &&
        cur.name !== "Emphasis" &&
        cur.name !== "Strikethrough"
      ) {
        continue;
      }
      const markName = cur.name === "Strikethrough" ? "StrikethroughMark" : "EmphasisMark";
      const marks = cur.getChildren(markName);
      if (marks.length < 2) continue;
      const open = marks[0]!;
      const close = marks[marks.length - 1]!;
      if (open.to <= pos && pos <= close.from) {
        const key = `${open.from}:${open.to}`;
        if (!seen.has(key)) {
          seen.add(key);
          found.push({ openFrom: open.from, openTo: open.to });
        }
      }
    }
  };
  collectFrom(tree.resolveInner(pos, -1));
  collectFrom(tree.resolveInner(pos, 1));

  if (found.length === 0) return null;
  found.sort((a, b) => b.openTo - a.openTo || b.openFrom - a.openFrom);

  let cursor = pos;
  for (const item of found) {
    if (item.openTo === cursor && item.openFrom < item.openTo) {
      cursor = item.openFrom;
    }
  }
  return cursor < pos ? { openFrom: cursor, openTo: pos } : null;
}

const HORIZONTAL_WS_ONLY = /^[^\S\r\n]+$/;
const EMPHASIS_MARK_ONLY = /^[*_]+$/;

function splitHorizontalWhitespace(text: string): { lead: string; core: string; trail: string } {
  const leadMatch = /^[^\S\r\n]*/.exec(text);
  const lead = leadMatch ? leadMatch[0] : "";
  const rest = text.slice(lead.length);
  const trailMatch = /[^\S\r\n]*$/.exec(rest);
  const trail = trailMatch ? trailMatch[0] : "";
  const core = rest.slice(0, rest.length - trail.length);
  return { lead, core, trail };
}

function splitBoundaryWhitespace(text: string): { lead: string; core: string; trail: string } {
  const leadMatch = /^\s*/.exec(text);
  const lead = leadMatch ? leadMatch[0] : "";
  const rest = text.slice(lead.length);
  const trailMatch = /\s*$/.exec(rest);
  const trail = trailMatch ? trailMatch[0] : "";
  const core = rest.slice(0, rest.length - trail.length);
  return { lead, core, trail };
}

/** Find the start offset of any contiguous chain of opening hidden inline
 *  formatting markers ending right at `pos` (`**`, `*`, `~~`, `` ` ``, `<u>`,
 *  resolved link `[`, autolink `<`), so pressing Enter at `Hello **|word**`
 *  inserts the newline before the opening markers instead of producing
 *  broken `**\nword**`. */
function openingInlineBoundaryAt(state: EditorState, pos: number): number | null {
  const openings: Array<{ from: number; to: number }> = [];
  const seen = new Set<string>();
  const add = (from: number, to: number) => {
    if (to <= from) return;
    const key = `${from}:${to}`;
    if (!seen.has(key)) {
      seen.add(key);
      openings.push({ from, to });
    }
  };

  const tree = syntaxTree(state);
  let linkDefs: ReadonlyMap<string, string> | null = null;
  const collectFrom = (start: SyntaxNode | null) => {
    for (let cur = start; cur; cur = cur.parent) {
      if (cur.name === "StrongEmphasis" || cur.name === "Emphasis") {
        const marks = cur.getChildren("EmphasisMark");
        if (marks.length >= 2) {
          const open = marks[0]!;
          const close = marks[marks.length - 1]!;
          if (open.to <= pos && pos <= close.from) add(open.from, open.to);
        }
      } else if (cur.name === "Strikethrough") {
        const marks = cur.getChildren("StrikethroughMark");
        if (marks.length >= 2) {
          const open = marks[0]!;
          const close = marks[marks.length - 1]!;
          if (open.to <= pos && pos <= close.from) add(open.from, open.to);
        }
      } else if (cur.name === "InlineCode") {
        const marks = cur.getChildren("CodeMark");
        if (marks.length >= 2) {
          const open = marks[0]!;
          const close = marks[marks.length - 1]!;
          if (open.to <= pos && pos <= close.from) add(open.from, open.to);
        }
      } else if (cur.name === "Link") {
        const marks = cur.getChildren("LinkMark");
        if (marks.length >= 2 && marks[0]!.to <= pos && pos <= marks[1]!.from) {
          linkDefs ??= collectLinkDefinitions(state);
          if (resolveLinkNode(state, cur, linkDefs)) {
            add(marks[0]!.from, marks[0]!.to);
          }
        }
      } else if (cur.name === "Autolink") {
        const marks = cur.getChildren("LinkMark");
        if (marks.length >= 2 && marks[0]!.to <= pos && pos <= marks[marks.length - 1]!.from) {
          linkDefs ??= collectLinkDefinitions(state);
          if (resolveAutolinkNode(state, cur, linkDefs)) {
            add(marks[0]!.from, marks[0]!.to);
          }
        }
      }
    }
  };
  collectFrom(tree.resolveInner(pos, -1));
  collectFrom(tree.resolveInner(pos, 1));

  for (const span of underlineSpansInRanges(state, [{ from: pos, to: pos }])) {
    if (span.open.to <= pos && pos <= span.close.from) {
      add(span.open.from, span.open.to);
    }
  }

  if (openings.length === 0) return null;
  openings.sort((a, b) => b.to - a.to || b.from - a.from);

  let cursor = pos;
  let advanced = true;
  while (advanced) {
    advanced = false;
    for (const span of openings) {
      if (span.to === cursor && span.from < cursor) {
        cursor = span.from;
        advanced = true;
      }
    }
  }
  return cursor < pos ? cursor : null;
}

/** Find the end offset of any contiguous chain of closing hidden inline
 *  formatting markers starting right at `pos` (`**`, `*`, `~~`, `` ` ``, `</u>`,
 *  resolved link `](url)` / `][ref]`), so pressing Enter at `**word|**` inserts
 *  the newline after the closing markers instead of splitting `**word\n**`. */
function closingInlineBoundaryAt(state: EditorState, pos: number): number | null {
  const closings: Array<{ from: number; to: number }> = [];
  const seen = new Set<string>();
  const add = (from: number, to: number) => {
    if (to <= from) return;
    const key = `${from}:${to}`;
    if (!seen.has(key)) {
      seen.add(key);
      closings.push({ from, to });
    }
  };

  const tree = syntaxTree(state);
  let linkDefs: ReadonlyMap<string, string> | null = null;
  const collectFrom = (start: SyntaxNode | null) => {
    for (let cur = start; cur; cur = cur.parent) {
      if (cur.name === "StrongEmphasis" || cur.name === "Emphasis") {
        const marks = cur.getChildren("EmphasisMark");
        if (marks.length >= 2) {
          const open = marks[0]!;
          const close = marks[marks.length - 1]!;
          if (open.to <= pos && pos <= close.from) add(close.from, close.to);
        }
      } else if (cur.name === "Strikethrough") {
        const marks = cur.getChildren("StrikethroughMark");
        if (marks.length >= 2) {
          const open = marks[0]!;
          const close = marks[marks.length - 1]!;
          if (open.to <= pos && pos <= close.from) add(close.from, close.to);
        }
      } else if (cur.name === "InlineCode") {
        const marks = cur.getChildren("CodeMark");
        if (marks.length >= 2) {
          const open = marks[0]!;
          const close = marks[marks.length - 1]!;
          if (open.to <= pos && pos <= close.from) add(close.from, close.to);
        }
      } else if (cur.name === "Link") {
        const marks = cur.getChildren("LinkMark");
        if (marks.length >= 2 && marks[0]!.to <= pos && pos <= marks[1]!.from) {
          linkDefs ??= collectLinkDefinitions(state);
          if (resolveLinkNode(state, cur, linkDefs)) {
            add(marks[1]!.from, cur.to);
          }
        }
      } else if (cur.name === "Autolink") {
        const marks = cur.getChildren("LinkMark");
        if (marks.length >= 2 && marks[0]!.to <= pos && pos <= marks[marks.length - 1]!.from) {
          linkDefs ??= collectLinkDefinitions(state);
          if (resolveAutolinkNode(state, cur, linkDefs)) {
            const close = marks[marks.length - 1]!;
            add(close.from, close.to);
          }
        }
      }
    }
  };
  collectFrom(tree.resolveInner(pos, -1));
  collectFrom(tree.resolveInner(pos, 1));

  for (const span of underlineSpansInRanges(state, [{ from: pos, to: pos }])) {
    if (span.open.to <= pos && pos <= span.close.from) {
      add(span.close.from, span.close.to);
    }
  }

  if (closings.length === 0) return null;
  closings.sort((a, b) => a.from - b.from || a.to - b.to);

  let cursor = pos;
  let advanced = true;
  while (advanced) {
    advanced = false;
    for (const span of closings) {
      if (span.from === cursor && span.to > cursor) {
        cursor = span.to;
        advanced = true;
      }
    }
  }
  return cursor > pos ? cursor : null;
}

const pendingFormatInputFilter = EditorState.transactionFilter.of((tr) => {
  if (
    !tr.docChanged ||
    !tr.isUserEvent("input") ||
    tr.isUserEvent("input.format") ||
    tr.isUserEvent("input.popover")
  ) {
    return tr;
  }
  const start = tr.startState;
  if (start.selection.ranges.length !== 1 || !start.selection.main.empty) return tr;
  const pos = start.selection.main.head;

  const edits: Array<{ from: number; to: number; insert: string }> = [];
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    edits.push({ from: fromA, to: toA, insert: inserted.toString() });
  });
  if (edits.length === 0) return tr;
  const firstEdit = edits[0]!;

  // Enter at a closing inline boundary (`Hello **world|**`, `- **item|**`,
  // `> **quote|**`, `1. [ ] **task|**`, `See [docs|](url)`) closes the inline
  // span BEFORE the newline; Enter at an opening inline boundary
  // (`Hello **|word**`) places the newline BEFORE the opening markers instead
  // of producing broken `**\nword**`, while preserving list/blockquote
  // continuation and following-sibling renumbering edits.
  if (
    firstEdit.from === pos &&
    firstEdit.to === pos &&
    firstEdit.insert.startsWith("\n")
  ) {
    const boundaryEnd = closingInlineBoundaryAt(start, pos);
    if (
      boundaryEnd !== null &&
      edits.slice(1).every((other) => other.from >= boundaryEnd)
    ) {
      return {
        changes: [
          { from: boundaryEnd, to: boundaryEnd, insert: firstEdit.insert },
          ...edits.slice(1),
        ],
        selection: EditorSelection.cursor(boundaryEnd + firstEdit.insert.length),
        effects: [...tr.effects, setPendingFormats.of(null)],
        userEvent: "input",
        scrollIntoView: tr.scrollIntoView,
      };
    }
    const boundaryStart = openingInlineBoundaryAt(start, pos);
    if (
      boundaryStart !== null &&
      edits.slice(1).every((other) => other.from >= pos)
    ) {
      return {
        changes: [
          { from: boundaryStart, to: boundaryStart, insert: firstEdit.insert },
          ...edits.slice(1),
        ],
        selection: EditorSelection.cursor(boundaryStart + firstEdit.insert.length),
        effects: [...tr.effects, setPendingFormats.of(null)],
        userEvent: "input",
        scrollIntoView: tr.scrollIntoView,
      };
    }
    return tr;
  }

  if (edits.length !== 1) return tr;
  const edit = firstEdit;
  if (edit.from !== pos || edit.to !== pos || !edit.insert) return tr;

  const isType = tr.isUserEvent("input.type");
  const isPaste = tr.isUserEvent("input.paste");
  if (!isType && !isPaste) return tr;
  const eventName = isPaste ? "input.paste" : "input.type";

  const pending = start.field(pendingFormatField, false);
  const activePending =
    pending && pending.formats.size > 0 && pending.pos === pos ? pending : null;

  // Case 1: Active pending formatting at caret (either from empty-selection
  // ⌘B/⌘I/⌘U or carried across a space after an emphasis span). Applies to both
  // typed and pasted single-line text so arming Bold then pasting wraps cleanly.
  if (activePending && !edit.insert.includes("\n")) {
    // Leading horizontal whitespace cannot sit inside Markdown emphasis (`** **`
    // does not parse): let the space pass through (outside any enclosing opening
    // or closing emphasis mark) and carry pending formats forward.
    if (edit.insert.trim() === "") {
      const openChain = openingEmphasisChainAt(start, pos);
      if (openChain) {
        const nextPos = openChain.openFrom + edit.insert.length;
        return {
          changes: { from: openChain.openFrom, to: openChain.openFrom, insert: edit.insert },
          selection: EditorSelection.cursor(nextPos),
          effects: [
            ...tr.effects,
            setPendingFormats.of({ pos: nextPos, formats: activePending.formats }),
          ],
          userEvent: eventName,
          scrollIntoView: tr.scrollIntoView,
        };
      }
      const closeChain = closingEmphasisChainAt(start, pos);
      if (closeChain) {
        const nextPos = closeChain.closeTo + edit.insert.length;
        return {
          changes: { from: closeChain.closeTo, to: closeChain.closeTo, insert: edit.insert },
          selection: EditorSelection.cursor(nextPos),
          effects: [
            ...tr.effects,
            setPendingFormats.of({ pos: nextPos, formats: activePending.formats }),
          ],
          userEvent: eventName,
          scrollIntoView: tr.scrollIntoView,
        };
      }
      const autoBoundary = bareOrAutolinkCovering(start, pos, pos);
      if (autoBoundary && autoBoundary.kind === "autolink") {
        if (pos === autoBoundary.textTo) {
          const nextPos = autoBoundary.to + edit.insert.length;
          return {
            changes: { from: autoBoundary.to, to: autoBoundary.to, insert: edit.insert },
            selection: EditorSelection.cursor(nextPos),
            effects: [
              ...tr.effects,
              setPendingFormats.of({ pos: nextPos, formats: activePending.formats }),
            ],
            userEvent: eventName,
            scrollIntoView: tr.scrollIntoView,
          };
        }
        if (pos === autoBoundary.textFrom) {
          const nextPos = autoBoundary.from + edit.insert.length;
          return {
            changes: { from: autoBoundary.from, to: autoBoundary.from, insert: edit.insert },
            selection: EditorSelection.cursor(nextPos),
            effects: [
              ...tr.effects,
              setPendingFormats.of({ pos: nextPos, formats: activePending.formats }),
            ],
            userEvent: eventName,
            scrollIntoView: tr.scrollIntoView,
          };
        }
      }
      return {
        changes: tr.changes,
        selection: EditorSelection.cursor(pos + edit.insert.length),
        effects: [
          ...tr.effects,
          setPendingFormats.of({
            pos: pos + edit.insert.length,
            formats: activePending.formats,
            bridge: isType ? activePending.bridge : undefined,
          }),
        ],
        userEvent: eventName,
        scrollIntoView: tr.scrollIntoView,
      };
    }

    const { lead, core, trail } = splitHorizontalWhitespace(edit.insert);
    const bridge = activePending.bridge;
    const canExtendBridge =
      bridge !== undefined &&
      sameFormatSet(activePending.formats, bridge.formats) &&
      bridge.closeFrom < bridge.closeTo &&
      bridge.closeTo <= pos &&
      EMPHASIS_MARK_ONLY.test(start.doc.sliceString(bridge.closeFrom, bridge.closeTo)) &&
      (bridge.closeTo === pos ||
        HORIZONTAL_WS_ONLY.test(start.doc.sliceString(bridge.closeTo, pos)));

    if (canExtendBridge && bridge) {
      const closeText = start.doc.sliceString(bridge.closeFrom, bridge.closeTo);
      const betweenWs = start.doc.sliceString(bridge.closeTo, pos);
      const replacement = betweenWs + lead + core + closeText + trail;
      const newCloseFrom = bridge.closeFrom + betweenWs.length + lead.length + core.length;
      const newCloseTo = newCloseFrom + closeText.length;
      if (trail.length > 0) {
        const endPos = newCloseTo + trail.length;
        return {
          changes: { from: bridge.closeFrom, to: pos, insert: replacement },
          selection: EditorSelection.cursor(endPos),
          effects: [
            ...tr.effects,
            setPendingFormats.of(
              isType
                ? {
                    pos: endPos,
                    formats: activePending.formats,
                    bridge: {
                      closeFrom: newCloseFrom,
                      closeTo: newCloseTo,
                      formats: activePending.formats,
                    },
                  }
                : null,
            ),
          ],
          userEvent: eventName,
          scrollIntoView: tr.scrollIntoView,
        };
      }
      return {
        changes: { from: bridge.closeFrom, to: pos, insert: replacement },
        selection: EditorSelection.cursor(newCloseFrom),
        effects: [...tr.effects, setPendingFormats.of(null)],
        userEvent: eventName,
        scrollIntoView: tr.scrollIntoView,
      };
    }

    const atOpeningChain = openingEmphasisChainAt(start, pos);
    const openChain = lead.length > 0 ? atOpeningChain : null;
    const prevChar = (lead === "" || openChain !== null) && pos > 0 ? start.doc.sliceString(pos - 1, pos) : "";
    const nextChar = pos < start.doc.length ? start.doc.sliceString(pos, pos + 1) : "";
    // Only fall back to `_` / `__` immediately after a CLOSING `*` run (e.g.
    // `***word***|`) when not abutting a following word character. Inside an
    // opening mark (`**|word**`, `*|word*`), `*` nests cleanly (`***x*word**`)
    // whereas CommonMark forbids intraword `_` (`**_x_word**`).
    const altEmphasis =
      prevChar === "*" &&
      atOpeningChain === null &&
      (trail.length > 0 || !WORD_CHAR.test(nextChar));
    let open = "";
    let close = "";
    for (const kind of PENDING_ORDER) {
      if (!activePending.formats.has(kind)) continue;
      const pair =
        altEmphasis && kind === "bold"
          ? { open: "__", close: "__" }
          : altEmphasis && kind === "italic"
            ? { open: "_", close: "_" }
            : delimitersForKind(kind);
      // Avoid double-wrapping pasted Markdown that already carries this exact wrapper.
      if (isPaste && isWrappedExactly(core, pair.open, pair.close)) continue;
      open += pair.open;
      close = pair.close + close;
    }

    if (openChain) {
      const body = open + core + close + trail;
      const caret = pos + lead.length + open.length + core.length + (trail.length > 0 ? close.length + trail.length : 0);
      return {
        changes: [
          { from: openChain.openFrom, to: openChain.openFrom, insert: lead },
          { from: pos, to: pos, insert: body },
        ],
        selection: EditorSelection.cursor(caret),
        effects: [...tr.effects, setPendingFormats.of(null)],
        userEvent: eventName,
        scrollIntoView: tr.scrollIntoView,
      };
    }

    // Typing/pasting formatted text inside a bare URL (strict interior) or
    // anywhere inside an autolink (including `<|url>` and `<url|>`) converts it
    // into `[label](dest)` so the original destination is never corrupted.
    const bareLink = bareOrAutolinkCovering(start, pos, pos);
    if (
      bareLink &&
      (bareLink.kind === "autolink" || (bareLink.textFrom < pos && pos < bareLink.textTo))
    ) {
      const prefix = escapeLinkLabel(start.doc.sliceString(bareLink.textFrom, pos));
      const suffix = escapeLinkLabel(start.doc.sliceString(pos, bareLink.textTo));
      const inserted = `${lead}${open}${escapeLinkLabel(core)}${close}${trail}`;
      const replacement = `[${prefix}${inserted}${suffix}](${bareLink.dest})`;
      const caret =
        bareLink.from +
        1 +
        prefix.length +
        lead.length +
        open.length +
        escapeLinkLabel(core).length +
        (trail.length > 0 ? close.length + trail.length : 0);
      return {
        changes: { from: bareLink.from, to: bareLink.to, insert: replacement },
        selection: EditorSelection.cursor(caret),
        effects: [...tr.effects, setPendingFormats.of(null)],
        userEvent: eventName,
        scrollIntoView: tr.scrollIntoView,
      };
    }

    const emphOnly = [...activePending.formats].every((k) => k === "bold" || k === "italic");
    const wrapped = lead + open + core + close + trail;
    const newCloseFrom = pos + lead.length + open.length + core.length;
    const newCloseTo = newCloseFrom + close.length;
    if (trail.length > 0 && (activePending.formats.has("bold") || activePending.formats.has("italic"))) {
      const endPos = pos + wrapped.length;
      return {
        changes: { from: pos, to: pos, insert: wrapped },
        selection: EditorSelection.cursor(endPos),
        effects: [
          ...tr.effects,
          setPendingFormats.of(
            isType
              ? {
                  pos: endPos,
                  formats: activePending.formats,
                  bridge: emphOnly
                    ? { closeFrom: newCloseFrom, closeTo: newCloseTo, formats: activePending.formats }
                    : undefined,
                }
              : null,
          ),
        ],
        userEvent: eventName,
        scrollIntoView: tr.scrollIntoView,
      };
    }

    const caret = pos + lead.length + open.length + core.length + (trail.length > 0 ? trail.length : 0);
    const nonEmphWrapped = lead + open + core + trail + close;
    return {
      changes: { from: pos, to: pos, insert: trail.length > 0 ? nonEmphWrapped : wrapped },
      selection: EditorSelection.cursor(caret),
      effects: [...tr.effects, setPendingFormats.of(null)],
      userEvent: eventName,
      scrollIntoView: tr.scrollIntoView,
    };
  }

  // Case 2: Typing or pasting whitespace at the closing boundary of
  // `**word|**` / `*word|*` / `~~word|~~`. CommonMark/GFM forbid whitespace
  // before closing marks, so place it OUTSIDE the closing mark and (when
  // typing bold/italic) arm a bridged pending format so continued typing
  // seamlessly produces `**word foo**` while toggling ⌘B/⌘I cleanly exits.
  if (isType && edit.insert.includes("\n")) return tr;

  const chain = closingEmphasisChainAt(start, pos);
  if (chain) {
    const canBridge = isType && chain.bridgeable && !edit.insert.includes("\n");
    if (edit.insert.trim() === "") {
      const endPos = chain.closeTo + edit.insert.length;
      return {
        changes: { from: chain.closeTo, to: chain.closeTo, insert: edit.insert },
        selection: EditorSelection.cursor(endPos),
        effects: [
          ...tr.effects,
          setPendingFormats.of(
            canBridge
              ? {
                  pos: endPos,
                  formats: chain.formats,
                  bridge: { closeFrom: chain.closeFrom, closeTo: chain.closeTo, formats: chain.formats },
                }
              : null,
          ),
        ],
        userEvent: eventName,
        scrollIntoView: tr.scrollIntoView,
      };
    }

    const { lead, core, trail } = isPaste
      ? splitBoundaryWhitespace(edit.insert)
      : splitHorizontalWhitespace(edit.insert);
    if (trail.length > 0 && core.length > 0 && !core.includes("\n\n")) {
      const closeText = start.doc.sliceString(chain.closeFrom, chain.closeTo);
      const replacement = lead + core + closeText + trail;
      const newCloseFrom = pos + lead.length + core.length;
      const newCloseTo = newCloseFrom + closeText.length;
      const endPos = newCloseTo + trail.length;
      return {
        changes: { from: pos, to: chain.closeTo, insert: replacement },
        selection: EditorSelection.cursor(endPos),
        effects: [
          ...tr.effects,
          setPendingFormats.of(
            canBridge
              ? {
                  pos: endPos,
                  formats: chain.formats,
                  bridge: { closeFrom: newCloseFrom, closeTo: newCloseTo, formats: chain.formats },
                }
              : null,
          ),
        ],
        userEvent: eventName,
        scrollIntoView: tr.scrollIntoView,
      };
    }

    return tr;
  }

  // Case 3: Typing or pasting whitespace at the opening boundary of
  // `**|word**` / `*|word*` / `~~|word~~`. CommonMark/GFM forbid whitespace
  // right after opening marks (`** word**` breaks emphasis), so place leading
  // whitespace BEFORE the hidden opening markers.
  const openChain = openingEmphasisChainAt(start, pos);
  if (!openChain) return tr;

  if (edit.insert.trim() === "") {
    const nextPos = openChain.openFrom + edit.insert.length;
    return {
      changes: { from: openChain.openFrom, to: openChain.openFrom, insert: edit.insert },
      selection: EditorSelection.cursor(nextPos),
      effects: [...tr.effects, setPendingFormats.of(null)],
      userEvent: eventName,
      scrollIntoView: tr.scrollIntoView,
    };
  }

  const { lead, core, trail } = isPaste
    ? splitBoundaryWhitespace(edit.insert)
    : splitHorizontalWhitespace(edit.insert);
  if (lead.length > 0 && core.length > 0 && !core.includes("\n\n")) {
    const innerInsert = core + trail;
    return {
      changes: [
        { from: openChain.openFrom, to: openChain.openFrom, insert: lead },
        { from: pos, to: pos, insert: innerInsert },
      ],
      selection: EditorSelection.cursor(pos + lead.length + innerInsert.length),
      effects: [...tr.effects, setPendingFormats.of(null)],
      userEvent: eventName,
      scrollIntoView: tr.scrollIntoView,
    };
  }

  return tr;
});

/** Installed in rich preview so empty-selection `⌘B`/`⌘I`/`⌘U` arms pending
 *  formatting instead of inserting invisible or stray empty delimiters. */
export const pendingFormatExtension: Extension = [pendingFormatField, pendingFormatInputFilter];

/** A single ranged text edit (string-space, so the core stays unit-testable
 *  without an EditorState). */
export interface ToggleEdit {
  from: number;
  to: number;
  insert: string;
}

/** The plan for toggling one selection range: the edits to apply plus where the
 *  selection should land afterwards, expressed as if ONLY these edits applied
 *  (the idiom `state.changeByRange` expects — it maps the rest). */
export interface TogglePlan {
  edits: ToggleEdit[];
  anchor: number;
  head: number;
}

/** A symmetric marker (`*`, `**`) or an open/close pair (`<u>`, `</u>`). */
export type ToggleMarker = string | { open: string; close: string };

/** The underline pair (#38). */
export const UNDERLINE = { open: "<u>", close: "</u>" } as const;

function markerPair(marker: ToggleMarker): { open: string; close: string } {
  return typeof marker === "string" ? { open: marker, close: marker } : marker;
}

/** True when `s` is wrapped by exactly `marker` (italic `*` must not match the
 *  `**` of bold, so a single-star marker requires the adjacent char to differ). */
function isWrappedExactly(s: string, open: string, close: string): boolean {
  if (s.length < open.length + close.length) return false;
  if (!s.startsWith(open) || !s.endsWith(close)) return false;
  if (open === "*" && close === "*") {
    // Reject `**…**` (bold) and the degenerate `**`: the char just inside each
    // star must not itself be a star.
    if (s[1] === "*" || s[s.length - 2] === "*") return false;
  }
  return true;
}

/** True when `doc[from, to)` holds no `open` or `close` text at all, so the
 *  tags flanking it can only be one pair, never the ends of two separate spans
 *  (`one</u> and <u>two`). Deliberately plain text: anything tag-shaped between
 *  them (a nested span, one quoted in code or inside a comment or tracked change)
 *  makes the toggle wrap instead, which can never leave a tag unmatched.
 *  Symmetric markers cannot be told apart this way and always count as clear. */
/** Whether `[from, to)` is an HTML tag in the document's real parse. */
export type TagCheck = (from: number, to: number) => boolean;

/** A TagCheck over the editor's own syntax tree, so the toggle sees exactly the
 *  markup the preview sees: a tag quoted in code, inside a superscript or in a
 *  comment body is not markup. A tag the tree has not reached reads as absent. */
function editorTagCheck(state: EditorState): TagCheck {
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  return (from, to) => {
    let found = false;
    tree.iterate({
      from,
      to,
      enter: (node) => {
        if (node.name === "HTMLTag" && node.from === from && node.to === to) found = true;
        return !found;
      },
    });
    return found;
  };
}

function noOtherTagBetween(doc: string, from: number, to: number, open: string, close: string): boolean {
  if (open === close) return true;
  const between = doc.slice(from, to);
  return !between.includes(open) && !between.includes(close);
}

/** True when the single char `ch` is a star — used to keep an italic `*` from
 *  binding to a neighbouring star that really belongs to a `**` run. */
const isStar = (ch: string): boolean => ch === "*";

/**
 * Plan the bold/italic/underline toggle for one range of `doc`. Pure: returns
 * string-space edits + the resulting selection. `marker` is "*" (italic), "**"
 * (bold) or the UNDERLINE open/close pair.
 */
export function planToggle(
  doc: string,
  from: number,
  to: number,
  marker: ToggleMarker,
  isTag?: TagCheck,
): TogglePlan {
  const { open, close } = markerPair(marker);
  const m = open.length;
  const c = close.length;
  const italic = open === "*" && close === "*";

  // Empty selection → insert an empty pair and sit between the markers.
  if (from === to) {
    return { edits: [{ from, to, insert: open + close }], anchor: from + m, head: from + m };
  }

  const sel = doc.slice(from, to);

  // 1) Markers are INSIDE the selection (`*word*` selected) → strip them.
  if (
    isWrappedExactly(sel, open, close) &&
    noOtherTagBetween(doc, from + m, to - c, open, close) &&
    (open === close || !isTag || (isTag(from, from + m) && isTag(to - c, to)))
  ) {
    const inner = sel.slice(m, sel.length - c);
    return { edits: [{ from, to, insert: inner }], anchor: from, head: from + inner.length };
  }

  // 2) Markers sit JUST OUTSIDE the selection (`word` selected within `*word*`)
  //    → remove the flanking markers.
  if (from - m >= 0 && to + c <= doc.length) {
    const before = doc.slice(from - m, from);
    const after = doc.slice(to, to + c);
    let outerMatch =
      before === open &&
      after === close &&
      noOtherTagBetween(doc, from, to, open, close) &&
      (open === close || !isTag || (isTag(from - m, from) && isTag(to, to + c)));
    if (outerMatch && italic) {
      // Don't peel one star off a `**bold**` wrap.
      if ((from - m - 1 >= 0 && isStar(doc[from - m - 1])) || (to + c < doc.length && isStar(doc[to + c]))) {
        outerMatch = false;
      }
    }
    if (outerMatch) {
      return {
        edits: [
          { from: from - m, to: from, insert: "" },
          { from: to, to: to + c, insert: "" },
        ],
        anchor: from - m,
        head: to - m,
      };
    }
  }

  // 3) Default → wrap. Keep markers tight against the text (markdown emphasis
  //    can't have whitespace just inside the markers), so leading/trailing
  //    whitespace in the selection stays OUTSIDE the wrap.
  const leadWs = sel.length - sel.trimStart().length;
  const trailWs = sel.length - sel.trimEnd().length;
  const coreFrom = leadWs + trailWs >= sel.length ? from : from + leadWs;
  const coreTo = leadWs + trailWs >= sel.length ? to : to - trailWs;
  return {
    edits: [
      { from: coreFrom, to: coreFrom, insert: open },
      { from: coreTo, to: coreTo, insert: close },
    ],
    anchor: coreFrom + m,
    head: coreTo + m,
  };
}

/** Plan the toggle across MANY ranges (multi-cursor), all in ORIGINAL document
 *  coordinates. We deliberately avoid `state.changeByRange`: it hands the callback
 *  offsets already mapped through earlier ranges' edits, but `planToggle` reads the
 *  unmapped doc string — so for 2+ cursors the later ranges would slice the wrong
 *  text. Instead we read each range against the original doc and shift its resulting
 *  selection by the net length change of all earlier ranges. */
export function planMultiToggle(
  doc: string,
  ranges: readonly { from: number; to: number }[],
  marker: ToggleMarker,
  isTag?: TagCheck,
): { edits: ToggleEdit[]; sel: { anchor: number; head: number }[] } {
  const edits: ToggleEdit[] = [];
  const sel: { anchor: number; head: number }[] = [];
  let delta = 0; // net chars inserted by all earlier ranges
  for (const r of ranges) {
    const plan = planToggle(doc, r.from, r.to, marker, isTag);
    edits.push(...plan.edits);
    sel.push({ anchor: plan.anchor + delta, head: plan.head + delta });
    for (const e of plan.edits) delta += e.insert.length - (e.to - e.from);
  }
  return { edits, sel };
}

/** Build a CodeMirror command that toggles `marker` over every selection range. */
function toggleCommand(marker: ToggleMarker): Command {
  return (view) => {
    const { state } = view;
    const kind = formatKindOf(marker);
    const pending = state.field(pendingFormatField, false);
    if (
      kind !== null &&
      pending !== undefined &&
      state.selection.ranges.length === 1 &&
      state.selection.main.empty
    ) {
      const pos = state.selection.main.head;
      const enclosing = enclosingFormatSpan(state, pos, kind);
      if (enclosing) {
        const boundaryEnd = closingInlineBoundaryAt(state, pos);
        if (
          pos === enclosing.closeFrom ||
          (boundaryEnd !== null && enclosing.closeTo <= boundaryEnd)
        ) {
          // Caret is at the visible closing boundary (`**word|**`, `***word|***`,
          // `<u>**word|**</u>`): keep the already-typed word's formatting intact,
          // step past the hidden closing markers, and keep any OTHER active
          // formats armed for subsequent typing.
          const exitPos = boundaryEnd !== null ? Math.max(boundaryEnd, enclosing.closeTo) : enclosing.closeTo;
          const active = activeInlineFormats(state);
          const remaining = new Set<InlineFormatKind>();
          // Only arm formats whose enclosing syntax was actually exited at
          // `exitPos` — formats still supplied by an outer enclosing span (e.g.
          // exiting `*b*` inside `**a *b*|c**`) continue naturally without
          // emitting a duplicate wrapper.
          if (active.bold && kind !== "bold" && enclosingFormatSpan(state, exitPos, "bold") === null) {
            remaining.add("bold");
          }
          if (active.italic && kind !== "italic" && enclosingFormatSpan(state, exitPos, "italic") === null) {
            remaining.add("italic");
          }
          if (active.underline && kind !== "underline" && enclosingFormatSpan(state, exitPos, "underline") === null) {
            remaining.add("underline");
          }
          view.dispatch({
            selection: EditorSelection.cursor(exitPos),
            effects: setPendingFormats.of(
              remaining.size > 0 ? { pos: exitPos, formats: remaining } : null,
            ),
            scrollIntoView: true,
          });
          return true;
        }
        // Caret inside the formatted span (`**wo|rd**`): unwrap it.
        const openLen = enclosing.openTo - enclosing.openFrom;
        view.dispatch({
          changes: [
            { from: enclosing.openFrom, to: enclosing.openTo, insert: "" },
            { from: enclosing.closeFrom, to: enclosing.closeTo, insert: "" },
          ],
          selection: EditorSelection.cursor(pos - openLen),
          effects: setPendingFormats.of(null),
          scrollIntoView: true,
          userEvent: "input.format",
        });
        return true;
      }

      const word = enclosingPlainWord(state, pos);
      if (word) {
        const pair = markerPair(marker);
        const bareLink = bareOrAutolinkCovering(state, word.from, word.to);
        if (bareLink) {
          const prefix = escapeLinkLabel(state.doc.sliceString(bareLink.textFrom, word.from));
          const target = escapeLinkLabel(state.doc.sliceString(word.from, word.to));
          const suffix = escapeLinkLabel(state.doc.sliceString(word.to, bareLink.textTo));
          const replacement = `[${prefix}${pair.open}${target}${pair.close}${suffix}](${bareLink.dest})`;
          const caretOffset = escapeLinkLabel(state.doc.sliceString(word.from, pos)).length;
          view.dispatch({
            changes: { from: bareLink.from, to: bareLink.to, insert: replacement },
            selection: EditorSelection.cursor(
              bareLink.from + 1 + prefix.length + pair.open.length + caretOffset,
            ),
            effects: setPendingFormats.of(null),
            scrollIntoView: true,
            userEvent: "input.format",
          });
          return true;
        }
        view.dispatch({
          changes: [
            { from: word.from, to: word.from, insert: pair.open },
            { from: word.to, to: word.to, insert: pair.close },
          ],
          selection: EditorSelection.cursor(pos + pair.open.length),
          effects: setPendingFormats.of(null),
          scrollIntoView: true,
          userEvent: "input.format",
        });
        return true;
      }

      const next = new Set<InlineFormatKind>(
        pending && pending.pos === pos ? pending.formats : [],
      );
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      view.dispatch({
        effects: setPendingFormats.of(
          next.size > 0
            ? { pos, formats: next, bridge: pending && pending.pos === pos ? pending.bridge : undefined }
            : null,
        ),
      });
      return true;
    }

    const targetRanges = clipRangesToEditableDetailsBodies(state, state.selection.ranges);
    if (targetRanges === null) return true;

    // In rich preview, formatting a sub-range of a bare URL or any inner range
    // of an autolink converts it to an explicit `[label](dest)` Markdown link
    // so formatting never mutates the destination URL.
    if (
      pending !== undefined &&
      targetRanges.length === 1 &&
      targetRanges[0]!.from < targetRanges[0]!.to
    ) {
      const sel = targetRanges[0]!;
      const bareLink = bareOrAutolinkCovering(state, sel.from, sel.to);
      if (
        bareLink &&
        (bareLink.kind === "autolink" ||
          sel.from > bareLink.textFrom ||
          sel.to < bareLink.textTo)
      ) {
        const pair = markerPair(marker);
        const prefix = escapeLinkLabel(state.doc.sliceString(bareLink.textFrom, sel.from));
        const selected = escapeLinkLabel(state.doc.sliceString(sel.from, sel.to));
        const suffix = escapeLinkLabel(state.doc.sliceString(sel.to, bareLink.textTo));
        const replacement = `[${prefix}${pair.open}${selected}${pair.close}${suffix}](${bareLink.dest})`;
        const selStart = bareLink.from + 1 + prefix.length + pair.open.length;
        view.dispatch({
          changes: { from: bareLink.from, to: bareLink.to, insert: replacement },
          selection: EditorSelection.range(selStart, selStart + selected.length),
          effects: setPendingFormats.of(null),
          scrollIntoView: true,
          userEvent: "input.format",
        });
        return true;
      }
    }

    const { edits, sel } = planMultiToggle(state.doc.toString(), targetRanges, marker, editorTagCheck(state));
    view.dispatch({
      changes: edits,
      selection: EditorSelection.create(
        sel.map((s) => EditorSelection.range(s.anchor, s.head)),
        Math.min(state.selection.mainIndex, Math.max(0, sel.length - 1)),
      ),
      effects: pending !== undefined ? setPendingFormats.of(null) : undefined,
      scrollIntoView: true,
      userEvent: "input.format",
    });
    return true;
  };
}

/** Toggle **strong** (bold) over the selection — ⌘B. */
export const toggleStrong: Command = toggleCommand("**");
/** Toggle *emphasis* (italic) over the selection — ⌘I. */
export const toggleEmphasis: Command = toggleCommand("*");
/** Toggle <u>underline</u> over the selection — ⌘U (#38). */
export const toggleUnderline: Command = toggleCommand(UNDERLINE);

/** The formatting keymap. Bound ahead of the default keymap so ⌘I overrides
 *  selectParentSyntax, ⌘U overrides undoSelection, and ⌘B (otherwise unbound)
 *  takes effect. */
export const acmFormattingKeymap: KeyBinding[] = [
  { key: "Mod-b", run: toggleStrong, preventDefault: true },
  { key: "Mod-i", run: toggleEmphasis, preventDefault: true },
  { key: "Mod-u", run: toggleUnderline, preventDefault: true },
];
