// ── Editing around hidden CriticMarkup (rich view only) ───────────────────────
// The rich view hides `{==`, `==}`, `{++`… and draws each comment as a marker,
// and those hidden pieces are atomic ranges so the caret skips them. Left alone,
// CodeMirror's delete commands then delete the nearest atomic range: Backspace
// at the visible end of a commented word removed the comment, and Backspace just
// inside a delimiter removed that delimiter alone, breaking the markup (#43).
//
// Three rules fix that:
//   • criticDeleteKeymap: Backspace / Delete and the word deletes at the edge of
//     a hidden run hop over the run first, then delete as usual, so they edit
//     the visible text. Line deletes take everything visible to the line edge,
//     markers included. Otherwise deleting a comment stays explicit: Resolve on
//     its card, or a selection that covers its marker.
//   • criticEditGuard: a user edit that covers PART of a construct keeps the
//     construct's delimiters (and a highlight's comments, when it touches the
//     highlighted text), deleting only the visible text it covers; a construct
//     left with no visible text goes, its comments staying as point comments.
//   • criticClipboardFilter: copy, cut and drag carry the same visible text, so
//     pasting or dropping it never brings a stray `==}` or a duplicate comment.
// Edits without a user event (accept/reject, remote writes) pass through.

import { syntaxTree } from "@codemirror/language";
import { ChangeSet, EditorSelection, EditorState, Prec, Transaction } from "@codemirror/state";
import type { ChangeSpec, Extension, TransactionSpec } from "@codemirror/state";
import {
  deleteCharBackward,
  deleteCharForward,
  deleteGroupBackward,
  deleteGroupForward,
  deleteLineBoundaryBackward,
  deleteLineBoundaryForward,
  deleteToLineEnd,
  deleteToLineStart,
  standardKeymap,
} from "@codemirror/commands";
import { deleteMarkupBackward } from "@codemirror/lang-markdown";
import { EditorView, keymap } from "@codemirror/view";
import type { Command } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { standaloneInsertionTokens } from "./standaloneInsertion";
import { detailsProtectedWrapperSpans } from "./detailsFold";
import { deleteTaskPrefixBackward } from "./taskList";
import {
  deleteBlockPrefixBackward,
  hiddenMarkdownConstructs,
  hiddenMarkdownInlineSpans,
  mergeAdjacentSpans,
  overHiddenFiltered,
  preserveReferenceLinkFilter,
} from "./markdownEditing";
import type { HiddenConstruct, HiddenSpan } from "./markdownEditing";

type Span = HiddenSpan;
type Construct = HiddenConstruct;

const HIDDEN_DELIM_NODES = new Set<string>([
  "CMInsertOpen",
  "CMInsertClose",
  "CMDeleteOpen",
  "CMDeleteClose",
  // Single nesting-aware highlight delimiter (both `{==` and `==}`).
  "CMHighlightMark",
  "CMSubOpen",
  "CMSubClose",
  "CMSubArrow",
]);

/**
 * The hidden CriticMarkup between `from` and `to`: every delimiter, and every
 * comment whole (it shows as a marker and has no editable interior). Adjacent
 * pieces merge into one span, so the caret can never rest between a highlight's
 * `==}` and its comment, where typing would detach the comment.
 */
export function hiddenCriticSpans(state: EditorState, from: number, to: number): Span[] {
  const spans: Span[] = [];
  const standalone = new Set(standaloneInsertionTokens(state).map((token) => token.from));
  syntaxTree(state).iterate({
    from,
    to,
    enter: (node) => {
      // A standalone insertion is one block widget, atomic on its own.
      if (node.name === "CMInsert" && standalone.has(node.from)) return false;
      if (node.name === "CMComment" || HIDDEN_DELIM_NODES.has(node.name)) {
        const last = spans[spans.length - 1];
        if (last && node.from <= last.to) last.to = Math.max(last.to, node.to);
        else spans.push({ from: node.from, to: node.to });
        return false;
      }
      return;
    },
  });
  return spans;
}

/**
 * All hidden inline spans (CriticMarkup delimiters/comments AND hidden Markdown
 * inline delimiters) between `from` and `to`, merged when adjacent so the caret
 * never lands between e.g. `{==` and `` ` `` or `*` and `**`.
 */
export function hiddenInlineSpans(state: EditorState, from: number, to: number): Span[] {
  return mergeAdjacentSpans([
    ...hiddenCriticSpans(state, from, to),
    ...hiddenMarkdownInlineSpans(state, from, to),
  ]);
}

/** The far edge of the hidden inline run touching `pos` on the deleting side, or `pos`. */
function hopHidden(state: EditorState, pos: number, forward: boolean): number {
  // A lookup around `pos` sees only the pieces near it, so a long run (a
  // comment, then `==}`, then `**` merged in front of it) takes more than one step.
  for (;;) {
    const span = hiddenInlineSpans(state, Math.max(0, pos - 1), Math.min(state.doc.length, pos + 1)).find(
      (s) => (forward ? s.from <= pos && pos < s.to : s.from < pos && pos <= s.to),
    );
    if (!span) return pos;
    pos = forward ? span.to : span.from;
  }
}

interface DeleteKind {
  /** Which way to hop over the hidden run at the caret before deleting. */
  hopForward: boolean;
  /** Leave the caret where it was (Delete) rather than where the deletion was. */
  keepCaret: boolean;
}

/**
 * Run a CodeMirror delete command as if the caret stood on the far side of the
 * hidden run it touches. The command sees a stand-in view (the real view's
 * prototype, a state with the hopped selection, a dispatch that captures), so
 * it keeps its own unit logic and atomic-range handling; its changes, which
 * refer to the same document, are then dispatched once on the real view.
 */
function overHidden(command: Command, kind: DeleteKind): Command {
  return (view) => {
    const { state } = view;
    if (state.readOnly || state.selection.ranges.length !== 1) return false;
    const main = state.selection.main;
    if (!main.empty) return false;
    const hopped = hopHidden(state, main.head, kind.hopForward);
    if (hopped === main.head) return false;

    let captured: Transaction | null = null;
    const stand = Object.create(view, {
      state: { value: state.update({ selection: EditorSelection.cursor(hopped) }).state },
      dispatch: { value: (tr: Transaction) => (captured = tr) },
    }) as EditorView;
    command(stand);
    // Nothing beyond the run (start or end of the document): consume the key
    // so the default command cannot delete the hidden markup instead.
    const tr = captured as Transaction | null;
    if (!tr) return true;
    view.dispatch({
      changes: tr.changes,
      selection: kind.keepCaret ? EditorSelection.cursor(tr.changes.mapPos(main.head, -1)) : tr.selection,
      annotations: overHiddenFiltered.of(true),
      userEvent: tr.annotation(Transaction.userEvent),
      scrollIntoView: true,
    });
    return true;
  };
}

// At the start of a heading, list item, task, or quote whose text opens with hidden
// markup, Backspace removes the block prefix cleanly.
const backspace: Command = (view) =>
  deleteTaskPrefixBackward(view) ||
  deleteBlockPrefixBackward(view) ||
  deleteMarkupBackward(view) ||
  deleteCharBackward(view);

const DELETES = new Map<Command, [Command, DeleteKind]>([
  [deleteCharBackward, [backspace, { hopForward: false, keepCaret: false }]],
  [deleteCharForward, [deleteCharForward, { hopForward: true, keepCaret: true }]],
  [deleteGroupBackward, [deleteGroupBackward, { hopForward: false, keepCaret: false }]],
  [deleteGroupForward, [deleteGroupForward, { hopForward: true, keepCaret: true }]],
  // A line delete takes everything visible up to the line edge, so it hops the
  // OTHER way: the run at the caret goes with the line, and a caret on either
  // side of a hidden `{==` deletes the same thing.
  [deleteLineBoundaryBackward, [deleteLineBoundaryBackward, { hopForward: true, keepCaret: false }]],
  [deleteLineBoundaryForward, [deleteLineBoundaryForward, { hopForward: false, keepCaret: false }]],
  [deleteToLineStart, [deleteToLineStart, { hopForward: true, keepCaret: false }]],
  [deleteToLineEnd, [deleteToLineEnd, { hopForward: false, keepCaret: false }]],
]);

// Every delete binding CodeMirror ships (Backspace, Delete, the word and line
// variants, the macOS Ctrl-H / Ctrl-D / Ctrl-K aliases), wrapped. Highest
// precedence: markdown()'s own Backspace binding sits at Prec.high.
const criticDeleteKeymap = Prec.highest(
  keymap.of(
    standardKeymap.flatMap((binding) => {
      const entry = binding.run ? DELETES.get(binding.run) : undefined;
      if (!entry) return [];
      const run = overHidden(...entry);
      return [{ ...binding, run, shift: binding.shift === binding.run ? run : binding.shift }];
    }),
  ),
);

// ── The guard ─────────────────────────────────────────────────────────────────

const CONSTRUCT_NODES = new Set(["CMInsert", "CMDelete", "CMSubstitute", "CMHighlight", "CMComment"]);
// "input" covers typing, paste, drop and Enter over a selection.
const GUARDED_EVENTS = ["delete", "input", "move.drop"];

function children(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

function constructOf(node: SyntaxNode): Construct | null {
  const span = (n: SyntaxNode): Span => ({ from: n.from, to: n.to });
  const self = span(node);
  if (node.name === "CMComment") return { node: self, unit: self, delims: [self], comments: [], inner: [] };
  const delims = children(node).filter((child) => HIDDEN_DELIM_NODES.has(child.name));
  // A highlight nests: its own marks are its first and last children.
  const own = node.name === "CMHighlight" ? [delims[0], delims[delims.length - 1]] : delims;
  if (own.length < 2 || !own[0] || !own[own.length - 1]) return null;
  const inner: Span[] = [];
  for (let i = 0; i + 1 < own.length; i++) inner.push({ from: own[i]!.to, to: own[i + 1]!.from });
  const comments: Span[] = [];
  if (node.name === "CMHighlight") {
    let end = node.to;
    for (let next = node.nextSibling; next?.name === "CMComment" && next.from === end; next = next.nextSibling) {
      comments.push(span(next));
      end = next.to;
    }
  }
  const unitTo = comments.length ? comments[comments.length - 1]!.to : node.to;
  return { node: self, unit: { from: node.from, to: unitTo }, delims: own.map((d) => span(d!)), comments, inner };
}

const overlaps = (a: Span, b: Span) => a.from < b.to && b.from < a.to;
const contains = (outer: Span, inner: Span) => outer.from <= inner.from && inner.to <= outer.to;

function subtract(range: Span, holes: Span[]): Span[] {
  let pieces: Span[] = [range];
  for (const hole of holes) {
    pieces = pieces.flatMap((p) => {
      if (!overlaps(p, hole)) return [p];
      const out: Span[] = [];
      if (p.from < hole.from) out.push({ from: p.from, to: hole.from });
      if (hole.to < p.to) out.push({ from: hole.to, to: p.to });
      return out;
    });
  }
  return pieces.filter((p) => p.to > p.from);
}

/**
 * What deleting `deletions` (typing at `inserts`) really removes once no
 * construct may lose part of its markup: `removed` is the visible text taken,
 * `cleanup` the delimiters of constructs left empty.
 */
function planEdit(
  state: EditorState,
  deletions: Span[],
  inserts: number[],
): { removed: Span[]; cleanup: Span[]; survivingFlanking: Construct[] } {
  const constructs = new Map<string, Construct>();
  const tree = syntaxTree(state);
  for (const del of deletions) {
    tree.iterate({
      from: del.from,
      to: del.to,
      enter: (ref) => {
        if (!CONSTRUCT_NODES.has(ref.name) || !overlaps(ref, del)) return;
        const construct = constructOf(ref.node);
        if (construct) constructs.set(`cm:${construct.node.from}:${construct.node.to}`, construct);
      },
    });
    for (const construct of hiddenMarkdownConstructs(state, del.from, del.to)) {
      if (overlaps(construct.node, del)) {
        constructs.set(`md:${construct.node.from}:${construct.node.to}`, construct);
      }
    }
  }

  // A construct is cut when an edit reaches into it without taking all of it
  // (for a highlight: the highlight plus its comments). A cut construct keeps
  // its delimiters; a highlight keeps its comments too when the edit touches its
  // word, so a selection over only the marker still deletes the comment.
  const cut = [...constructs.values()].filter((c) =>
    deletions.some((d) => overlaps(d, c.node)) && !deletions.some((d) => contains(d, c.unit)),
  );
  // Visible text only: nested hidden delimiters are not the parent's visible text.
  const touchesText = (c: Construct) =>
    c.inner.some((part) =>
      subtract(part, hiddenInlineSpans(state, part.from, part.to)).some((text) => deletions.some((d) => overlaps(d, text))),
    );
  const keep = cut.flatMap((c) => (touchesText(c) ? [...c.delims, ...c.comments] : c.delims));
  const removed = deletions.flatMap((d) => subtract(d, keep));

  // A cut construct left with no visible text, and nothing typed into it, goes
  // too; comments inside or after it stay, as point comments. Innermost first,
  // so an outer highlight whose only content was an emptied one goes as well.
  const commentsIn = (part: Span): Span[] => {
    const found: Span[] = [];
    tree.iterate({
      from: part.from,
      to: part.to,
      enter: (ref) => {
        if (ref.name === "CMComment" && contains(part, ref)) found.push({ from: ref.from, to: ref.to });
      },
    });
    return found;
  };
  const gone = [...removed];
  const cleanup: Span[] = [];
  const cleaned = new Set<Construct>();
  const cutInnerFirst = [...cut].sort((a, b) => a.node.to - a.node.from - (b.node.to - b.node.from));
  for (const c of cutInnerFirst) {
    if (!c.inner.length) continue;
    if (inserts.some((pos) => c.inner.some((part) => part.from <= pos && pos <= part.to))) continue;
    if (c.inner.every((part) => subtract(part, [...gone, ...commentsIn(part)]).length === 0)) {
      gone.push(...c.delims);
      cleanup.push(...c.delims);
      cleaned.add(c);
    }
  }
  const survivingFlanking = cutInnerFirst.filter(
    (c) => c.flankingTrim && !cleaned.has(c) && c.delims.length === 2,
  );
  return { removed, cleanup, survivingFlanking };
}

/**
 * Rewrite a user edit so it never removes part of a construct. Returns null
 * when the edit already respects every construct it touches.
 */
export function guardCriticEdit(tr: Transaction): TransactionSpec | null {
  if (!tr.docChanged || !GUARDED_EVENTS.some((event) => tr.isUserEvent(event))) return null;
  if (tr.annotation(overHiddenFiltered)) return null;
  // Explicit formatting toggles (`⌘B`/`⌘I`/`⌘U`, toolbar) and popovers intentionally
  // add/remove Markdown syntax delimiters and must not be rewritten by the guard.
  if (tr.isUserEvent("input.format") || tr.isUserEvent("input.popover")) return null;
  const start = tr.startState;
  if (start.selection.ranges.length !== 1) return null;

  const edits: Array<{ del: Span; insert: string }> = [];
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    edits.push({ del: { from: fromA, to: toA }, insert: inserted.toString() });
  });
  const deletions = edits.map((e) => e.del).filter((d) => d.to > d.from);
  if (!deletions.length) return null;
  const inserted = edits.filter((e) => e.insert).map((e) => ({ from: e.del.from, insert: e.insert }));
  const { removed, cleanup, survivingFlanking } = planEdit(
    start,
    deletions,
    inserted.map((e) => e.from),
  );

  const changedShape = removed.length !== deletions.length ||
    removed.some((r, i) => r.from !== deletions[i]!.from || r.to !== deletions[i]!.to);

  const changes: ChangeSpec[] = [...[...removed, ...cleanup].map((r) => ({ from: r.from, to: r.to })), ...inserted];
  const baseChanges = start.changes(changes);

  const rawCaret = Math.min(start.selection.main.from, ...edits.map((e) => e.del.from));
  const typedLen = edits.find((e) => e.insert && e.del.from === rawCaret)?.insert.length ?? 0;
  let curCaret = typedLen ? baseChanges.mapPos(rawCaret, -1) + typedLen : baseChanges.mapPos(rawCaret, 1);

  let totalChanges = baseChanges;
  let curDoc = baseChanges.apply(start.doc);
  let trimmedBoundary = false;

  // CommonMark / GFM emphasis and strikethrough cannot open or close across
  // whitespace (`**one **`, `* two*`, `~~a ~~`). Move any boundary whitespace
  // left behind by a deletion outside the delimiters (or unwrap if only
  // whitespace remains), innermost first so nested spans stay valid.
  for (const c of survivingFlanking) {
    const openFrom = totalChanges.mapPos(c.delims[0]!.from, 1);
    const openTo = totalChanges.mapPos(c.delims[0]!.to, -1);
    const closeFrom = totalChanges.mapPos(c.delims[1]!.from, 1);
    const closeTo = totalChanges.mapPos(c.delims[1]!.to, -1);
    if (openTo >= closeFrom || openFrom >= openTo || closeFrom >= closeTo) continue;

    const inner = curDoc.sliceString(openTo, closeFrom);
    if (inner.trim() === "") {
      const step = ChangeSet.of(
        [
          { from: openFrom, to: openTo },
          { from: closeFrom, to: closeTo },
        ],
        curDoc.length,
      );
      curCaret = step.mapPos(curCaret, 1);
      curDoc = step.apply(curDoc);
      totalChanges = totalChanges.compose(step);
      trimmedBoundary = true;
      continue;
    }

    const leadMatch = /^\s+/.exec(inner);
    const trailMatch = /\s+$/.exec(inner);
    if (!leadMatch && !trailMatch) continue;

    const stepSpecs: ChangeSpec[] = [];
    let nextCaret: number | null = null;
    if (leadMatch) {
      const lead = leadMatch[0];
      stepSpecs.push({ from: openFrom, to: openFrom, insert: lead });
      stepSpecs.push({ from: openTo, to: openTo + lead.length });
      if (curCaret >= openTo && curCaret <= openTo + lead.length) {
        nextCaret = openFrom + (curCaret - openTo);
      }
    }
    if (trailMatch) {
      const trail = trailMatch[0];
      const trailFrom = closeFrom - trail.length;
      stepSpecs.push({ from: trailFrom, to: closeFrom });
      stepSpecs.push({ from: closeTo, to: closeTo, insert: trail });
      if (curCaret >= trailFrom && curCaret <= closeFrom) {
        nextCaret = closeTo - (closeFrom - curCaret);
      }
    }
    const step = ChangeSet.of(stepSpecs, curDoc.length);
    curCaret = nextCaret !== null ? nextCaret : step.mapPos(curCaret, 1);
    curDoc = step.apply(curDoc);
    totalChanges = totalChanges.compose(step);
    trimmedBoundary = true;
  }

  if (!changedShape && !cleanup.length && !trimmedBoundary) return null;

  let selection: EditorSelection;
  const drop = tr.isUserEvent("move.drop") ? inserted[0] : undefined;
  if (drop) {
    // The dropped text ends up selected, as CodeMirror leaves it.
    const at = totalChanges.mapPos(drop.from, -1);
    selection = EditorSelection.single(at, at + drop.insert.length);
  } else {
    selection = EditorSelection.single(curCaret);
  }
  return {
    changes: totalChanges,
    selection,
    effects: tr.effects,
    userEvent: tr.annotation(Transaction.userEvent),
    scrollIntoView: tr.scrollIntoView,
  };
}

const criticEditGuard = EditorState.transactionFilter.of((tr) => guardCriticEdit(tr) ?? tr);

// Copy, cut and drag carry what a cut would remove: the visible text, plus any
// construct covered whole. With nothing selected CodeMirror copies (and cuts)
// the caret's line, so that line is the range.
const criticClipboardFilter = EditorView.clipboardOutputFilter.of((text, state) => {
  const { main } = state.selection;
  if (state.selection.ranges.length !== 1) return text;
  const range = main.empty ? state.doc.lineAt(main.head) : main;
  if (state.sliceDoc(range.from, range.to) !== text) return text;
  const detailsHoles = detailsProtectedWrapperSpans(
    state,
    [{ from: range.from, to: range.to }],
    main.empty,
  );
  const { removed } = planEdit(state, [{ from: range.from, to: range.to }], []);
  const finalPieces =
    detailsHoles.length > 0 ? removed.flatMap((r) => subtract(r, detailsHoles)) : removed;
  return finalPieces.map((r) => state.sliceDoc(r.from, r.to)).join("");
});

/** Keymap, guard and clipboard filter; rich view only, so source mode edits raw text. */
export function criticEditing(): Extension {
  return [criticDeleteKeymap, criticEditGuard, preserveReferenceLinkFilter, criticClipboardFilter];
}
