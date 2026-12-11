// ── Editing around hidden Markdown syntax (rich preview only) ─────────────────
// Mirrors criticEditing.ts and taskList.ts for Markdown constructs that stay
// visually rendered on the active line:
//   • hiddenMarkdownInlineSpans  — hidden inline delimiters (**, *, `, ~~, <u>,
//     </u>, closing ATX hashes, resolved Link brackets/destinations, Autolink
//     angle brackets), merged when adjacent so the caret never lands between
//     hidden characters.
//   • hiddenMarkdownBlockPrefixes — hidden block prefixes (# , - , * , + , > ),
//     excluding GFM task markers (owned by taskList.ts).
//   • hiddenMarkdownWidgetSpans  — replaced inline images (`![alt](url)`), so
//     arrow keys and Backspace treat them atomically without exposing raw `![]`.
//   • hiddenMarkdownConstructs   — inline Markdown constructs for the shared
//     partial-edit guard and clipboard filter in criticEditing.ts.
//   • deleteBlockPrefixBackward  — clean prefix unwrap on Backspace at `# |H`,
//     `• |Item`, or `> |Quote`.

import { syntaxTree } from "@codemirror/language";
import {
  Annotation,
  ChangeSet,
  EditorSelection,
  EditorState,
  Prec,
  RangeSetBuilder,
  Transaction,
} from "@codemirror/state";
import type { ChangeSpec, Extension, RangeSet, TransactionSpec } from "@codemirror/state";
import { Decoration, EditorView, keymap } from "@codemirror/view";
import type { Command } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

import {
  collectLinkDefinitions,
  extractLabelText,
  normalizeLinkLabel,
  resolveAutolinkNode,
  resolveLinkNode,
} from "./markdownLinks";
import {
  atxHeaderMarkHideRange,
  bulletListMarkHideRange,
  imageDestinationUrlNode,
  quoteMarkHideRange,
  underlineSpansInRanges,
} from "./markdownHiddenRanges";
import { standaloneInsertionTokensField } from "./standaloneInsertion";

export interface HiddenSpan {
  from: number;
  to: number;
}

export interface HiddenConstruct {
  node: HiddenSpan;
  unit: HiddenSpan;
  delims: HiddenSpan[];
  comments: HiddenSpan[];
  inner: HiddenSpan[];
  /** True for emphasis / strikethrough constructs where CommonMark/GFM forbids
   *  leading or trailing whitespace inside delimiters (`**one **`, `* two*`, `~~a ~~`). */
  flankingTrim?: boolean;
}

const SKIPPED_BLOCKS = new Set([
  "Table",
  "FencedCode",
  "CodeBlock",
  "CMComment",
  "LinkReference",
]);

const INLINE_CONSTRUCT_DELIM: Readonly<Record<string, string>> = {
  StrongEmphasis: "EmphasisMark",
  Emphasis: "EmphasisMark",
  InlineCode: "CodeMark",
  Strikethrough: "StrikethroughMark",
};

/** Merge overlapping or touching spans into sorted disjoint runs. */
export function mergeAdjacentSpans(spans: readonly HiddenSpan[]): HiddenSpan[] {
  if (spans.length <= 1) return spans.filter((s) => s.to > s.from).map((s) => ({ ...s }));
  const sorted = spans
    .filter((s) => s.to > s.from)
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: HiddenSpan[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span.from <= last.to) last.to = Math.max(last.to, span.to);
    else merged.push({ from: span.from, to: span.to });
  }
  return merged;
}

function insideStandalone(
  standaloneInsertions: readonly { from: number; to: number }[],
  from: number,
  to: number,
): boolean {
  return standaloneInsertions.some((ins) => ins.from <= from && to <= ins.to);
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

/** Hidden Markdown inline delimiters intersecting `[from, to)` (sorted, merged).
 *  Matches buildHide() in markdownPreview.ts 1:1. */
export function hiddenMarkdownInlineSpans(
  state: EditorState,
  from: number,
  to: number,
): HiddenSpan[] {
  const spans: HiddenSpan[] = [];
  const standaloneInsertions = state.field(standaloneInsertionTokensField, false) ?? [];
  const linkDefs = collectLinkDefinitions(state);
  const seenLinks = new Set<number>();

  syntaxTree(state).iterate({
    from,
    to,
    enter: (node) => {
      const name = node.name;
      if (SKIPPED_BLOCKS.has(name)) return false;
      if (insideStandalone(standaloneInsertions, node.from, node.to)) return false;
      if (name === "Image") return false; // opaque widget, not inline delimiters

      if (name === "Link") {
        if (!seenLinks.has(node.from)) {
          seenLinks.add(node.from);
          if (resolveLinkNode(state, node.node, linkDefs)) {
            const marks = node.node.getChildren("LinkMark");
            if (marks.length >= 2) {
              if (marks[0].to > marks[0].from) {
                spans.push({ from: marks[0].from, to: marks[0].to });
              }
              if (node.to > marks[1].from) {
                spans.push({ from: marks[1].from, to: node.to });
              }
            }
          }
        }
        return; // descend so formatting inside the link text is also collected
      }

      if (name === "Autolink") {
        if (!seenLinks.has(node.from)) {
          seenLinks.add(node.from);
          if (resolveAutolinkNode(state, node.node, linkDefs)) {
            for (const mark of node.node.getChildren("LinkMark")) {
              if (mark.to > mark.from) spans.push({ from: mark.from, to: mark.to });
            }
          }
        }
        return false;
      }

      if (
        name === "EmphasisMark" ||
        name === "CodeMark" ||
        name === "StrikethroughMark"
      ) {
        if (node.to > node.from) spans.push({ from: node.from, to: node.to });
        return false;
      }

      if (name === "HeaderMark") {
        const range = atxHeaderMarkHideRange(state.doc, node.node.parent, node.node);
        if (range && !range.isPrefix) {
          spans.push({ from: range.from, to: range.to });
        }
        return false;
      }

      return;
    },
  });

  for (const span of underlineSpansInRanges(state, [{ from, to }])) {
    if (span.open.to >= from && span.open.from <= to) spans.push(span.open);
    if (span.close.to >= from && span.close.from <= to) spans.push(span.close);
  }

  return mergeAdjacentSpans(spans);
}

/** Hidden Markdown block prefixes (`# `, `- `, `* `, `+ `, `> `) in `[from, to)`,
 *  kept separate (unmerged) so nested prefixes like `> - item` unwrap one layer
 *  at a time on Backspace. Excludes GFM task prefixes (owned by taskList.ts). */
export function hiddenMarkdownBlockPrefixes(
  state: EditorState,
  from: number,
  to: number,
): HiddenSpan[] {
  const spans: HiddenSpan[] = [];
  const standaloneInsertions = state.field(standaloneInsertionTokensField, false) ?? [];

  syntaxTree(state).iterate({
    from,
    to,
    enter: (node) => {
      const name = node.name;
      if (SKIPPED_BLOCKS.has(name)) return false;
      if (insideStandalone(standaloneInsertions, node.from, node.to)) return false;

      if (name === "HeaderMark") {
        const range = atxHeaderMarkHideRange(state.doc, node.node.parent, node.node);
        if (range?.isPrefix) spans.push({ from: range.from, to: range.to });
        return false;
      }
      if (name === "ListMark") {
        const range = bulletListMarkHideRange(state.doc, node.node);
        if (range) spans.push(range);
        return false;
      }
      if (name === "QuoteMark") {
        const range = quoteMarkHideRange(state.doc, node.node);
        if (range) spans.push(range);
        return false;
      }
      return;
    },
  });

  spans.sort((a, b) => a.from - b.from || a.to - b.to);
  return spans;
}

/** Inline replaced Markdown widgets (`![alt](url)`) in `[from, to)` that need
 *  atomic range protection from the ViewPlugin layer. */
export function hiddenMarkdownWidgetSpans(
  state: EditorState,
  from: number,
  to: number,
): HiddenSpan[] {
  const spans: HiddenSpan[] = [];
  const standaloneInsertions = state.field(standaloneInsertionTokensField, false) ?? [];

  syntaxTree(state).iterate({
    from,
    to,
    enter: (node) => {
      const name = node.name;
      if (SKIPPED_BLOCKS.has(name)) return false;
      if (insideStandalone(standaloneInsertions, node.from, node.to)) return false;
      if (name === "Image") {
        if (imageDestinationUrlNode(state.doc, node.node)) {
          spans.push({ from: node.from, to: node.to });
        }
        return false;
      }
      return;
    },
  });

  spans.sort((a, b) => a.from - b.from || a.to - b.to);
  return spans;
}

/** Hidden inline Markdown constructs intersecting `[from, to)` for partial-edit
 *  protection and clipboard filtering. */
export function hiddenMarkdownConstructs(
  state: EditorState,
  from: number,
  to: number,
): HiddenConstruct[] {
  const constructs = new Map<string, HiddenConstruct>();
  const standaloneInsertions = state.field(standaloneInsertionTokensField, false) ?? [];
  const linkDefs = collectLinkDefinitions(state);

  const add = (construct: HiddenConstruct) => {
    constructs.set(`${construct.node.from}:${construct.node.to}`, construct);
  };

  syntaxTree(state).iterate({
    from,
    to,
    enter: (ref) => {
      const name = ref.name;
      if (SKIPPED_BLOCKS.has(name)) return false;
      if (insideStandalone(standaloneInsertions, ref.from, ref.to)) return false;
      if (name === "Image") return false;

      const delimName = INLINE_CONSTRUCT_DELIM[name];
      if (delimName) {
        const delims = childrenOf(ref.node)
          .filter((child) => child.name === delimName)
          .map((child) => ({ from: child.from, to: child.to }));
        if (delims.length >= 2) {
          const open = delims[0]!;
          const close = delims[delims.length - 1]!;
          const self = { from: ref.from, to: ref.to };
          add({
            node: self,
            unit: self,
            delims: [open, close],
            comments: [],
            inner: [{ from: open.to, to: close.from }],
            flankingTrim: name !== "InlineCode",
          });
        }
        return; // descend into nested formatting
      }

      if (name === "Link" && resolveLinkNode(state, ref.node, linkDefs)) {
        const marks = ref.node.getChildren("LinkMark");
        if (marks.length >= 2) {
          const open = { from: marks[0].from, to: marks[0].to };
          const close = { from: marks[1].from, to: ref.to };
          const self = { from: ref.from, to: ref.to };
          add({
            node: self,
            unit: self,
            delims: [open, close],
            comments: [],
            inner: [{ from: open.to, to: close.from }],
          });
        }
        return; // descend into formatting inside link text
      }

      if (name === "Autolink" && resolveAutolinkNode(state, ref.node, linkDefs)) {
        const marks = ref.node.getChildren("LinkMark");
        if (marks.length >= 2) {
          const open = { from: marks[0].from, to: marks[0].to };
          const close = { from: marks[marks.length - 1].from, to: marks[marks.length - 1].to };
          const self = { from: ref.from, to: ref.to };
          add({
            node: self,
            unit: self,
            delims: [open, close],
            comments: [],
            inner: [{ from: open.to, to: close.from }],
          });
        }
        return false;
      }

      return;
    },
  });

  for (const span of underlineSpansInRanges(state, [{ from, to }])) {
    if (span.open.from < to && from < span.close.to) {
      const self = { from: span.open.from, to: span.close.to };
      add({
        node: self,
        unit: self,
        delims: [span.open, span.close],
        comments: [],
        inner: [{ from: span.open.to, to: span.close.from }],
      });
    }
  }

  return [...constructs.values()];
}

/** Backspace immediately after a hidden block prefix (`# `, `• `, `> `) unwraps
 *  that prefix cleanly (`## |Heading` → `Heading`, `- |Item` → `Item`,
 *  `> - |Item` → `> Item`). */
export const deleteBlockPrefixBackward: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  let dont = false;
  const result = state.changeByRange((range) => {
    if (!range.empty) {
      dont = true;
      return { range };
    }
    const line = state.doc.lineAt(range.head);
    const prefixes = hiddenMarkdownBlockPrefixes(state, line.from, line.to);
    const match = prefixes.find((prefix) => prefix.to === range.head);
    if (!match) {
      dont = true;
      return { range };
    }
    const changes: ChangeSpec[] = [{ from: match.from, to: match.to, insert: "" }];
    // When unwrapping an ATX heading, also remove its parsed closing ` #` marker
    // so hidden heading syntax does not reappear as literal trailing text.
    const headingNode = syntaxTree(state).resolveInner(match.from, 1).parent;
    if (headingNode && /^ATXHeading[1-6]$/.test(headingNode.name)) {
      for (const mark of headingNode.getChildren("HeaderMark")) {
        if (mark.from === match.from) continue;
        const closing = atxHeaderMarkHideRange(state.doc, headingNode, mark);
        if (closing && !closing.isPrefix) {
          changes.push({ from: closing.from, to: closing.to, insert: "" });
        }
      }
    }
    return {
      changes,
      range: EditorSelection.cursor(match.from),
    };
  });
  if (dont) return false;
  view.dispatch(state.update(result, { scrollIntoView: true, userEvent: "delete.backward" }));
  return true;
};

/** Atomic ranges over hidden block prefixes (`# `, `- `, `> `) so the caret
 *  never traps inside `#` or between `•` and its trailing space. */
export const markdownBlockPrefixAtomicRanges: Extension = EditorView.atomicRanges.of(
  (view): RangeSet<Decoration> => {
    const filler = Decoration.replace({});
    const spans: HiddenSpan[] = [];
    for (const { from, to } of view.visibleRanges) {
      spans.push(...hiddenMarkdownBlockPrefixes(view.state, from, to));
    }
    spans.sort((a, b) => a.from - b.from || a.to - b.to);
    const builder = new RangeSetBuilder<Decoration>();
    let lastTo = -1;
    for (const span of spans) {
      if (span.from < lastTo || span.to <= span.from) continue;
      builder.add(span.from, span.to, filler);
      lastTo = span.to;
    }
    return builder.finish();
  },
);

/** Atomic ranges over inline replaced images (`![alt](url)`). */
export const markdownWidgetAtomicRanges: Extension = EditorView.atomicRanges.of(
  (view): RangeSet<Decoration> => {
    const filler = Decoration.replace({});
    const spans: HiddenSpan[] = [];
    for (const { from, to } of view.visibleRanges) {
      spans.push(...hiddenMarkdownWidgetSpans(view.state, from, to));
    }
    spans.sort((a, b) => a.from - b.from || a.to - b.to);
    const builder = new RangeSetBuilder<Decoration>();
    let lastTo = -1;
    for (const span of spans) {
      if (span.from < lastTo || span.to <= span.from) continue;
      builder.add(span.from, span.to, filler);
      lastTo = span.to;
    }
    return builder.finish();
  },
);

/** Backspace binding for hidden block prefixes (installed at Prec.highest so it
 *  runs ahead of `@codemirror/lang-markdown`'s `Prec.high` deleteMarkupBackward,
 *  which would turn later list items into indented continuations instead of
 *  unwrapping the bullet cleanly). */
export const markdownBlockPrefixKeymap: Extension = Prec.highest(
  keymap.of([
    { key: "Backspace", run: deleteBlockPrefixBackward },
    { mac: "Ctrl-h", run: deleteBlockPrefixBackward },
  ]),
);

const REFERENCE_LINK_EDIT_EVENTS = ["input", "delete", "move"] as const;

/** Marks a transaction replayed by `overHidden` in `criticEditing.ts` whose
 *  changes already ran through the editor's transaction filters once. */
export const overHiddenFiltered = Annotation.define<boolean>();

const referenceLinkExpanded = Annotation.define<boolean>();

function stripQuoteContinuationPrefixes(text: string): string {
  return text.replace(/\n[ \t]*>[ \t]?/g, "\n");
}

/** Preserve shortcut (`[guide]`) and collapsed (`[guide][]`) reference link
 *  bindings during inline always-visual edits: when a user edits the visible
 *  label text so it would no longer match its `[guide]: url` definition, expand
 *  the link to `[edited text][guide]` in the same transaction so the link stays
 *  resolved, brackets stay hidden, and any open link popover stays synced. */
export function preserveReferenceLinkOnEdit(tr: Transaction): TransactionSpec | null {
  if (!tr.docChanged) return null;
  if (tr.annotation(overHiddenFiltered) || tr.annotation(referenceLinkExpanded)) return null;
  if (!REFERENCE_LINK_EDIT_EVENTS.some((event) => tr.isUserEvent(event))) return null;
  if (tr.isUserEvent("input.popover")) return null;

  const start = tr.startState;
  const changedRanges: Array<{ from: number; to: number }> = [];
  tr.changes.iterChangedRanges((fromA, toA) => {
    changedRanges.push({ from: fromA, to: toA });
  });
  if (changedRanges.length === 0) return null;

  const standaloneInsertions = start.field(standaloneInsertionTokensField, false) ?? [];
  const tree = syntaxTree(start);
  let linkDefs: ReadonlyMap<string, string> | null = null;
  const seen = new Set<string>();
  const expansions: Array<{ from: number; to: number; insert: string }> = [];

  const overlapsDeleted = (from: number, to: number) =>
    changedRanges.some((r) => r.from < to && r.to > from);
  const touchesInside = (from: number, to: number) =>
    changedRanges.some((r) =>
      r.from === r.to
        ? r.from >= from && r.from <= to
        : r.from < to && r.to > from,
    );

  for (const range of changedRanges) {
    tree.iterate({
      from: Math.max(0, range.from - 1),
      to: Math.min(start.doc.length, range.to + 1),
      enter: (ref) => {
        if (SKIPPED_BLOCKS.has(ref.name)) return false;
        if (insideStandalone(standaloneInsertions, ref.from, ref.to)) return false;
        if (ref.name !== "Link") return;

        const key = `${ref.from}:${ref.to}`;
        if (seen.has(key)) return;
        seen.add(key);

        const marks = ref.node.getChildren("LinkMark");
        if (marks.length < 2) return;
        // Skip inline `[text](url)` links.
        if (marks.length >= 3 && start.doc.sliceString(marks[2]!.from, marks[2]!.to) === "(") {
          return;
        }
        // Only shortcut `[guide]` (no LinkLabel) or collapsed `[guide][]` (empty `[]`).
        const labelNode = ref.node.getChild("LinkLabel");
        if (labelNode && labelNode.to - labelNode.from > 2) return;

        const openMark = marks[0]!;
        const closeMark = marks[1]!;
        if (!touchesInside(openMark.to, closeMark.from)) return;
        if (overlapsDeleted(openMark.from, openMark.to)) return;
        if (overlapsDeleted(closeMark.from, closeMark.to)) return;
        if (
          labelNode &&
          (overlapsDeleted(labelNode.from, labelNode.to) ||
            changedRanges.some(
              (r) => r.from === r.to && r.from > labelNode.from && r.from < labelNode.to,
            ))
        ) {
          return;
        }

        // Idempotency guard: if this transaction already inserted an explicit
        // `[ref]` label immediately after `]`, do not expand a second time.
        if (!labelNode) {
          const afterCloseBefore = tr.changes.mapPos(closeMark.to, -1);
          const afterCloseAfter = tr.changes.mapPos(closeMark.to, 1);
          if (
            afterCloseAfter > afterCloseBefore &&
            tr.newDoc.sliceString(afterCloseBefore, afterCloseBefore + 1) === "["
          ) {
            return;
          }
        }

        linkDefs ??= collectLinkDefinitions(start);
        if (!resolveLinkNode(start, ref.node, linkDefs)) return;

        const origRaw = start.doc.sliceString(openMark.to, closeMark.from);
        const origLabel = extractLabelText(start.doc, tree, openMark.to, closeMark.from);
        const newInnerFrom = tr.changes.mapPos(openMark.to, -1);
        const newInnerTo = tr.changes.mapPos(closeMark.from, 1);
        if (newInnerTo <= newInnerFrom) return;
        const newInner = tr.newDoc.sliceString(newInnerFrom, newInnerTo);
        if (newInner.trim() === "") return;
        const normalizedNew =
          origLabel !== origRaw ? stripQuoteContinuationPrefixes(newInner) : newInner;
        if (normalizeLinkLabel(normalizedNew) === normalizeLinkLabel(origLabel)) return;

        const refLabel = origLabel.replace(/\s+/g, " ").trim();
        if (!refLabel) return;

        if (labelNode) {
          const repFrom = tr.changes.mapPos(labelNode.from, -1);
          const repTo = tr.changes.mapPos(labelNode.to, 1);
          expansions.push({ from: repFrom, to: repTo, insert: `[${refLabel}]` });
        } else {
          const insertAt = tr.changes.mapPos(closeMark.to, -1);
          expansions.push({ from: insertAt, to: insertAt, insert: `[${refLabel}]` });
        }
      },
    });
  }

  if (expansions.length === 0) return null;

  const expansionChanges = ChangeSet.of(expansions, tr.newDoc.length);
  const finalChanges = tr.changes.compose(expansionChanges);
  return {
    changes: finalChanges,
    selection: tr.newSelection.map(expansionChanges, -1),
    effects: tr.effects,
    annotations: referenceLinkExpanded.of(true),
    userEvent: tr.annotation(Transaction.userEvent),
    scrollIntoView: tr.scrollIntoView,
  };
}

// Run after `criticEditGuard` and `pendingFormatInputFilter` (CodeMirror runs
// transactionFilters in reverse precedence order, so Prec.high runs last).
export const preserveReferenceLinkFilter: Extension = Prec.high(
  EditorState.transactionFilter.of((tr) => preserveReferenceLinkOnEdit(tr) ?? tr),
);
