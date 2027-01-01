// ── CriticMarkup decoration + widget layer ────────────────────────────────────
// Reads the CMInsert/CMDelete/CMSubstitute/CMHighlight/CMComment nodes produced
// by criticMarkupParser.ts and turns them into the visible editor UI:
//
//   • coloured MARK decorations (green ins, red-strike del, split substitution,
//     yellow highlight) — provided via EditorView.outerDecorations so they WRAP
//     (not fragment) the markdown styling underneath.
//   • inline ✓ / ✗ AcceptRejectWidget after each suggestion (ins/del/sub).
//   • an "Added" card (StandaloneInsertionWidget) for an added block, with its own
//     ✓ / ✗; a click on it, or on any suggestion's text, opens the margin card.
//   • a clickable 💬 CommentAnchorWidget that REPLACES (hides) the raw comment
//     markup — stacked comments produce several adjacent bubbles in a row.
//   • atomicRanges over the hidden markup so the cursor skips it, and
//     criticEditing (keymap + guard) so Backspace/Delete there edit the visible
//     text instead of removing a comment or half a construct.
//
// Overlap rule (CRITICAL): MARK decorations and REPLACE/WIDGET decorations over
// the same/adjacent ranges must live in SEPARATE RangeSetBuilders or they crash.
// So this module ships two ViewPlugins: one builds the marks (→ outerDecorations),
// the other builds widgets + comment-hide replaces (→ regular decorations) and
// owns click handling + atomic ranges.
//
// The editor only REPORTS clicks (with offsets) via the critCallbacksFacet — it
// never mutates the document. App owns mutation (it calls lib/criticmarkup +
// dispatches the ranged edit + writes the file).

import { syntaxTree } from "@codemirror/language";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
} from "@codemirror/view";
import type { DecorationSet, ViewUpdate } from "@codemirror/view";
import { Facet, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import type { EditorState, Extension, Range, RangeSet } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import {
  ANCHOR_GAP,
  groupThreads,
  replacementForm,
  scanTokens,
  suggestCards,
  threadAnchorHighlightFor,
} from "../lib/criticmarkup";
import type { CommentToken } from "../lib/types";
import type { SuggestCard } from "../lib/criticmarkup";
import { appendRichBlocks } from "./richMarkdown";
import { standaloneInsertionTokens } from "./standaloneInsertion";
import { criticEditing, hiddenInlineSpans } from "./criticEditing";
import { mergeAdjacentSpans } from "./markdownEditing";
import { imageDestinationUrlNode } from "./markdownHiddenRanges";

// ── Active / seen highlight state (App → editor bridge) ───────────────────────
// App tells the editor which comment-anchor highlights are ACTIVE (selected) or
// SEEN, keyed by the highlight's `from` offset, so the mark layer can style them.
// Colourblind-safe styling lives in theme.ts (lightness + texture, not hue).
export interface CritHighlightState {
  active: number | null; // `from` of the active comment's anchor highlight
  seen: Set<number>; // `from`s of seen comments' anchor highlights
  busy: Set<number>; // `from`s of anchors carrying a multi-comment thread (density)
}
export const setCritHighlights = StateEffect.define<{
  active: number | null;
  seen: number[];
  busy: number[];
}>();
export const critHighlightField = StateField.define<CritHighlightState>({
  create: () => ({ active: null, seen: new Set<number>(), busy: new Set<number>() }),
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setCritHighlights)) {
        // The effect's positions were computed against the PRE-transaction doc;
        // if this same transaction also edits, map them through (defensive — App
        // currently dispatches highlight pushes as standalone transactions).
        const map = tr.docChanged ? (p: number) => tr.changes.mapPos(p) : (p: number) => p;
        return {
          active: e.value.active === null ? null : map(e.value.active),
          seen: new Set(e.value.seen.map(map)),
          busy: new Set(e.value.busy.map(map)),
        };
      }
    }
    // Edits shift every anchor offset; map the keys through the change so the
    // active/seen/busy styling stays glued to its highlight until App's next
    // authoritative push (which re-derives the keys from fresh tokens).
    if (tr.docChanged) {
      const map = (p: number) => tr.changes.mapPos(p);
      return {
        active: value.active === null ? null : map(value.active),
        seen: new Set([...value.seen].map(map)),
        busy: new Set([...value.busy].map(map)),
      };
    }
    return value;
  },
});

// ── Inline-suggestion state (derived from the doc) ────────────────────────────
// The anchored SUGGEST: pairs, recomputed from the document itself on every doc
// change (the lib scan is one pure O(n) pass — cheap at document scale). The
// decoration layer stays presentational: it places marks / widgets on REAL lezer
// nodes and only consults this list to CLASSIFY which highlight is a struck
// suggestion-span and which comment is an inline suggestion. Deriving in-state
// (rather than a React round-trip) means classification can never lag the doc —
// no one-frame flicker of suggestion widgets collapsing to plain dots.
export const suggestCardsField = StateField.define<readonly SuggestCard[]>({
  create: (state) => suggestCards(state.doc.toString()),
  update(value, tr) {
    return tr.docChanged ? suggestCards(tr.newDoc.toString()) : value;
  },
});

// ── Callbacks contract (App supplies these) ───────────────────────────────────
export interface CritCallbacks {
  onAccept(from: number, to: number): void;
  onReject(from: number, to: number): void;
  onCommentClick(from: number, to: number): void;
  /** A click on a suggestion's own text or its "Added" card. (from,to) is the tracked
   *  change, or the comment range of a SUGGEST: pair. */
  onSuggestionClick(from: number, to: number): void;
  /** Accept a SUGGEST: pair — (from,to) is the comment range. */
  onAcceptSuggestion(from: number, to: number): void;
  /** Reject a SUGGEST: pair — keep the original span. (from,to) = comment range. */
  onRejectSuggestion(from: number, to: number): void;
}

const noop = () => {};

/**
 * Facet carrying the active click callbacks into the editor. App provides it via
 * `critCallbacksFacet.of(callbacks)`; the widget plugin reads the combined value
 * with `view.state.facet(critCallbacksFacet)`. Combining keeps the LAST provided
 * value so a reconfigure (fresh callbacks) wins without recreating the view.
 */
export const critCallbacksFacet = Facet.define<CritCallbacks, CritCallbacks>({
  combine: (values) =>
    values.length
      ? values[values.length - 1]
      : {
          onAccept: noop,
          onReject: noop,
          onCommentClick: noop,
          onSuggestionClick: noop,
          onAcceptSuggestion: noop,
          onRejectSuggestion: noop,
        },
});

// ── Widgets ───────────────────────────────────────────────────────────────────

/** A ✓ / ✗ of the "Added" card: a real button, so it takes keyboard focus and has a
 *  name, unlike the hover pair of an inline suggestion whose look it shares. */
function blockDecisionButton(glyph: string, title: string, look: string, decide: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = look;
  button.textContent = glyph;
  button.title = title;
  button.setAttribute("aria-label", `${title} suggestion`);
  // Leave the cursor where it is in the text.
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", (event) => {
    // The text below moves up under the pointer: nothing behind may read this click.
    event.stopPropagation();
    decide();
  });
  return button;
}

class StandaloneInsertionWidget extends WidgetType {
  constructor(
    readonly from: number,
    readonly to: number,
    readonly inner: string,
  ) {
    super();
  }
  eq(other: StandaloneInsertionWidget) {
    return other.from === this.from && other.to === this.to && other.inner === this.inner;
  }
  toDOM(view: EditorView) {
    // Outer block carries the vertical spacing as padding so CodeMirror's height
    // map includes it (#70); the card itself is the inner section.
    const block = document.createElement("div");
    block.className = "cm-crit-block";
    block.setAttribute("contenteditable", "false");
    const wrap = document.createElement("section");
    wrap.className = "cm-crit-block-ins";
    wrap.setAttribute("aria-label", "Tracked addition");
    block.appendChild(wrap);

    const toolbar = document.createElement("div");
    toolbar.className = "cm-crit-block-toolbar";
    const label = document.createElement("span");
    label.className = "cm-crit-block-label";
    label.textContent = "Added";
    toolbar.appendChild(label);
    const callbacks = () => view.state.facet(critCallbacksFacet);
    const actions = document.createElement("span");
    actions.className = "cm-crit-block-actions";
    actions.append(
      blockDecisionButton("✓", "Accept", "cm-crit-accept", () => callbacks().onAccept(this.from, this.to)),
      blockDecisionButton("✗", "Reject", "cm-crit-reject", () => callbacks().onReject(this.from, this.to)),
    );
    toolbar.appendChild(actions);
    wrap.appendChild(toolbar);

    const content = document.createElement("div");
    content.className = "cm-crit-block-content";
    appendRichBlocks(content, this.inner);
    wrap.appendChild(content);

    // CodeMirror ignores events inside a block widget, so the browser's own text
    // selection, copy and links work here; only a plain click is ours.
    wrap.addEventListener("click", (event) => {
      if ((event.target as Element).closest("a")) return;
      if (selectionTouches(wrap)) return;
      // A comment around the card must not take this click as one on its own text.
      event.stopPropagation();
      callbacks().onSuggestionClick(this.from, this.to);
    });
    return block;
  }
}

/** Whether text is selected in `element`: the click that ends a drag or a double-click. */
function selectionTouches(element: Element): boolean {
  const selection = element.ownerDocument.getSelection();
  return !!selection && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(element);
}

/** Points from the old text to the new between the halves of a replace pair, which has
 *  no `~>` of its own to draw as an arrow. */
class PairArrowWidget extends WidgetType {
  constructor(readonly glyph: "→" | "←") {
    super();
  }
  eq(other: PairArrowWidget) {
    return other.glyph === this.glyph;
  }
  toDOM() {
    const arrow = document.createElement("span");
    arrow.className = "cm-md-sub-arrow";
    arrow.textContent = this.glyph;
    return arrow;
  }
}

/** ✓ / ✗ controls rendered after a suggestion. Carries the node [from,to). */
/** The rendered ✓/✗ pairs of one line, in document order, at their unshifted positions. */
interface ControlsBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

function sameRow(a: ControlsBox | undefined, b: ControlsBox | undefined): boolean {
  return !!a && !!b && a.top < b.top + b.height && b.top < a.top + a.height;
}

/** How far each pair must move so that no pair covers another on its visual row:
 *  rightward first, then back from the line's right edge when the row runs past it.
 *  A row too long for the line stays inside `minLeft`, overlapping where it must. */
export function controlsShifts(pairs: readonly ControlsBox[], minLeft: number, maxRight: number, gap = 2): number[] {
  const placed: number[] = [];
  let rowRight = -Infinity;
  pairs.forEach((pair, index) => {
    if (!sameRow(pair, pairs[index - 1])) rowRight = -Infinity;
    placed[index] = Math.max(pair.left, minLeft, rowRight + gap);
    rowRight = placed[index] + pair.width;
  });
  let rowLimit = maxRight;
  for (let index = pairs.length - 1; index >= 0; index -= 1) {
    if (!sameRow(pairs[index], pairs[index + 1])) rowLimit = maxRight;
    placed[index] = Math.max(minLeft, Math.min(placed[index], rowLimit - pairs[index].width));
    rowLimit = placed[index] - gap;
  }
  return placed.map((position, index) => position - pairs[index].left);
}

const CONTROLS_SHIFT = "--crit-controls-shift";

/** Spread a hovered line's floating pairs apart, measured, so short adjacent
 *  suggestions stay clickable at any font or viewport width. */
function spreadLineControls(line: Element) {
  const controls = [...line.querySelectorAll<HTMLElement>(".cm-crit-controls")];
  if (controls.length === 0) return;
  const unshifted = (element: HTMLElement) => Number.parseFloat(element.style.getPropertyValue(CONTROLS_SHIFT)) || 0;
  const boxes = controls.map((element) => {
    const rect = element.getBoundingClientRect();
    return { left: rect.left - unshifted(element), top: rect.top, width: rect.width, height: rect.height };
  });
  const { left, right } = line.getBoundingClientRect();
  // A pair at the very start of a line naturally sits a little left of it; only a
  // row that has to move back is held at the edge.
  const minLeft = Math.min(left, ...boxes.map((box) => box.left));
  controlsShifts(boxes, minLeft, right).forEach((shift, index) => {
    controls[index].style.setProperty(CONTROLS_SHIFT, `${shift}px`);
  });
}

class AcceptRejectWidget extends WidgetType {
  constructor(
    readonly from: number,
    readonly to: number,
  ) {
    super();
  }
  eq(other: AcceptRejectWidget) {
    return other.from === this.from && other.to === this.to;
  }
  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-crit-controls";
    wrap.setAttribute("contenteditable", "false");

    const accept = document.createElement("span");
    accept.className = "cm-crit-accept";
    accept.textContent = "✓";
    accept.title = "Accept";
    accept.setAttribute("data-from", String(this.from));
    accept.setAttribute("data-to", String(this.to));

    const reject = document.createElement("span");
    reject.className = "cm-crit-reject";
    reject.textContent = "✗";
    reject.title = "Reject";
    reject.setAttribute("data-from", String(this.from));
    reject.setAttribute("data-to", String(this.to));

    wrap.appendChild(accept);
    wrap.appendChild(reject);
    return wrap;
  }
  ignoreEvent() {
    return false; // let mousedown reach the plugin's eventHandlers
  }
}

/** A small speech-bubble glyph standing in for hidden comment markup. */
/** More stacked comments than this fold into one dot with the count (#79). */
export const DOT_STACK_LIMIT = 5;

class CommentAnchorWidget extends WidgetType {
  constructor(
    readonly from: number,
    readonly to: number,
    /** A point comment: no highlighted span, the marker is all there is. */
    readonly point: boolean,
    /** Its place in a run of directly stacked comments, and the run's size. */
    readonly stack: CommentStack = { index: 0, size: 1 },
  ) {
    super();
  }
  eq(other: CommentAnchorWidget) {
    return (
      other.from === this.from &&
      other.to === this.to &&
      other.point === this.point &&
      other.stack.index === this.stack.index &&
      other.stack.size === this.stack.size
    );
  }
  toDOM() {
    const el = document.createElement("span");
    const folds = !this.point && this.stack.size > DOT_STACK_LIMIT;
    el.className = this.point
      ? "cm-crit-comment-anchor cm-crit-comment-anchor--point"
      : folds
        ? this.stack.index === 0
          ? "cm-crit-comment-anchor cm-crit-comment-anchor--count"
          : "cm-crit-comment-anchor cm-crit-comment-anchor--folded"
        : "cm-crit-comment-anchor";
    if (folds && this.stack.index === 0) el.textContent = String(this.stack.size);
    el.title = folds ? `${this.stack.size} comments` : "View comment";
    el.setAttribute("contenteditable", "false");
    el.setAttribute("data-from", String(this.from));
    el.setAttribute("data-to", String(this.to));
    // On an image the dots sit side by side in its corner, in reading order.
    if (!folds) el.style.setProperty("--dots-after", String(this.stack.size - 1 - this.stack.index));
    return el; // visual is a CSS dot (theme.ts); a folded stack shows its count
  }
  ignoreEvent() {
    return false;
  }
}

/**
 * Inline rendering of a SUGGEST: pair, REPLACING the comment markup: the proposed
 * wording in green (or "(delete)" for an empty replacement) + ✓ / ✗ controls —
 * visually a native substitution's "new" half, since semantically it IS one. The
 * struck "old" half is the anchor highlight, restyled by buildMarks. When a real
 * discussion thread hangs off the suggestion, a trailing dot opens it (the unified
 * render must not hide that replies exist). Carries the comment [from,to) so the
 * controls dispatch the accept/reject edit against the right comment.
 */
class SuggestionInlineWidget extends WidgetType {
  constructor(
    readonly from: number,
    readonly to: number,
    readonly replacement: string,
    readonly threadCount: number,
    readonly alternativeIndex: number,
    readonly groupId: string | null,
    readonly groupSize: number,
  ) {
    super();
  }
  eq(other: SuggestionInlineWidget) {
    return (
      other.from === this.from &&
      other.to === this.to &&
      other.replacement === this.replacement &&
      other.threadCount === this.threadCount &&
      other.alternativeIndex === this.alternativeIndex &&
      other.groupId === this.groupId &&
      other.groupSize === this.groupSize
    );
  }
  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-crit-suggest";
    wrap.dataset.commentFrom = String(this.from); // a click on the wording opens its card
    wrap.setAttribute("contenteditable", "false");

    if (this.alternativeIndex > 0) {
      // A COMPETING suggestion on the same span — separate it from the previous
      // one so two proposals never read as one concatenated wording.
      const or = document.createElement("span");
      or.className = "cm-crit-suggest-or";
      or.textContent = "or";
      wrap.appendChild(or);
    }

    const neu = document.createElement("span");
    if (this.replacement.trim()) {
      neu.className = "cm-crit-sub-new cm-crit-suggest-new";
      neu.textContent = this.replacement;
    } else {
      neu.className = "cm-crit-suggest-del";
      neu.textContent = "(delete)";
    }
    neu.setAttribute("data-from", String(this.from));
    neu.setAttribute("data-to", String(this.to));
    wrap.appendChild(neu);

    const controls = document.createElement("span");
    controls.className = "cm-crit-controls";
    const accept = document.createElement("span");
    accept.className = "cm-crit-accept cm-crit-suggest-accept";
    accept.textContent = "✓";
    accept.title = "Accept — replace the span with the suggestion";
    accept.setAttribute("data-from", String(this.from));
    accept.setAttribute("data-to", String(this.to));
    const reject = document.createElement("span");
    reject.className = "cm-crit-reject cm-crit-suggest-reject";
    reject.textContent = "✗";
    reject.title = "Reject — keep the original span";
    reject.setAttribute("data-from", String(this.from));
    reject.setAttribute("data-to", String(this.to));
    controls.appendChild(accept);
    controls.appendChild(reject);
    wrap.appendChild(controls);

    if (this.groupId && this.groupSize > 1) {
      // Member of a suggestion group — a set meant to be accepted/rejected as one
      // unit. Informational chip; the group-wide controls live on the sidebar card.
      const chip = document.createElement("span");
      chip.className = "cm-crit-suggest-group";
      chip.textContent = `⛓${this.groupSize}`;
      chip.title = `Part of suggestion group “${this.groupId}” — ${this.groupSize} edits meant to be applied together (group controls on the sidebar card)`;
      wrap.appendChild(chip);
    }

    if (this.threadCount > 1) {
      // A discussion hangs off this suggestion — show the message COUNT so accepting
      // inline doesn't silently bypass an unread parent/sibling comment. Clickable →
      // opens the thread. Carries the comment-click classes so the handler routes it.
      const badge = document.createElement("span");
      badge.className = "cm-crit-comment-anchor cm-crit-suggest-thread";
      badge.textContent = `💬 ${this.threadCount}`;
      badge.title = `${this.threadCount} messages in this thread — view discussion`;
      badge.setAttribute("data-from", String(this.from));
      badge.setAttribute("data-to", String(this.to));
      wrap.appendChild(badge);
    }
    return wrap;
  }
  ignoreEvent() {
    return false;
  }
}

/** The range that boxes an image with the comments on it, so their dots can sit in its
 * corner instead of taking a line of their own: the highlight that holds only the image
 * (or the image itself, for a comment written right after it) and the comments touching
 * its end. Null when the image has none, or they wrap past its line. */
export function commentedImageRange(state: EditorState, image: SyntaxNode): { from: number; to: number } | null {
  if (!imageDestinationUrlNode(state.doc, image)) return null; // shown as its text
  // Out through a link or emphasis that holds only the image, to a highlight on it.
  let holder = image;
  let highlighted = false;
  for (let next = image.parent; next && !highlighted; next = next.parent) {
    const marks = next.getChildren(next.name === "Link" ? "LinkMark" : "EmphasisMark");
    highlighted = next.name === "CMHighlight";
    if (!highlighted && marks.length < 2) break;
    const inside = highlighted ? [next.from + 3, next.to - 3] : [marks[0].to, marks[1].from];
    if (state.sliceDoc(inside[0], inside[1]).trim() !== state.sliceDoc(holder.from, holder.to)) {
      highlighted = false;
      break;
    }
    holder = next;
  }
  const anchor = highlighted ? holder : image;
  const suggestions = state.field(suggestCardsField, false) ?? [];
  let to = anchor.to;
  for (let next = anchor.nextSibling; next?.name === "CMComment"; next = next.nextSibling) {
    const { from } = next;
    // A stray space before the first comment still leaves it on the highlight.
    const gap = state.sliceDoc(to, from);
    if (gap && !(highlighted && to === anchor.to && ANCHOR_GAP.test(gap))) break;
    if (suggestions.some((s) => s.commentFrom === from)) return null; // drawn as text, not a dot
    to = next.to;
  }
  if (to === anchor.to || state.doc.lineAt(anchor.from).to < to) return null;
  return { from: anchor.from, to };
}

// ── MARK plugin (→ outerDecorations) ──────────────────────────────────────────
// Pure colouring marks. By going through EditorView.outerDecorations these wrap
// AROUND the markdown style marks, so e.g. bold-inside-insertion keeps both.
function buildMarks(view: EditorView): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const standaloneInsertions = new Set(
    standaloneInsertionTokens(view.state).map((token) => token.from),
  );
  const insMark = Decoration.mark({ class: "cm-crit-ins" });
  const delMark = Decoration.mark({ class: "cm-crit-del" });
  const subOld = Decoration.mark({ class: "cm-crit-sub-old" });
  const subNew = Decoration.mark({ class: "cm-crit-sub-new" });
  const imageBox = Decoration.mark({ class: "cm-crit-image-box", inclusive: true });
  const hlState = view.state.field(critHighlightField, false);
  // Anchor highlights of SUGGEST: pairs render as a substitution's struck "old"
  // half (the proposed wording is shown by the inline widget), not yellow.
  const suggestHls = new Set(
    (view.state.field(suggestCardsField, false) ?? []).map((s) => s.hlFrom),
  );

  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from: vFrom,
      to: vTo,
      enter: (node) => {
        if (node.name === "CMInsert" && standaloneInsertions.has(node.from)) return false;
        switch (node.name) {
          case "Image": {
            const box = commentedImageRange(view.state, node.node);
            if (box) ranges.push(imageBox.range(box.from, box.to));
            return;
          }
          case "CMInsert":
            ranges.push((view.state.field(replacePairsField).get(node.from) ? subNew : insMark).range(node.from, node.to));
            return false;
          case "CMDelete":
            ranges.push((view.state.field(replacePairsField).get(node.from) ? subOld : delMark).range(node.from, node.to));
            return false;
          case "CMHighlight": {
            // A SUGGEST: anchor → strike it like a substitution's old half (unified
            // render); the inline widget supplies the green "new" half. Still
            // DESCEND so any nested constructs inside the span get their marks.
            if (suggestHls.has(node.from)) {
              ranges.push(subOld.range(node.from, node.to));
              return;
            }
            // Mark the whole anchor yellow, then DESCEND (no `return false`): a
            // highlight may nest other highlights (stacked comment threads) or wrap
            // tracked changes (`{==text {++ins++}==}`), and those inner constructs
            // need their own marks. Overlapping marks nest fine in one RangeSet.
            // The active comment's anchor + seen anchors get extra classes (styled,
            // colourblind-safe, in theme.ts).
            const classes = ["cm-crit-hl"];
            if (hlState && node.from === hlState.active) classes.push("cm-crit-hl--active");
            else if (hlState && hlState.seen.has(node.from)) classes.push("cm-crit-hl--seen");
            // Density: a span carrying a multi-comment thread reads a shade heavier
            // (lightness, colourblind-safe) — GDocs shades busier regions darker.
            if (hlState && hlState.busy.has(node.from)) classes.push("cm-crit-hl--busy");
            ranges.push(Decoration.mark({ class: classes.join(" ") }).range(node.from, node.to));
            return;
          }
          case "CMSubstitute": {
            // Split at the arrow: old half struck, new half green. The arrow
            // node sits between them; we colour [from,arrowStart) and
            // [arrowEnd,to).
            const arrow = node.node.getChild("CMSubArrow");
            const splitL = arrow ? arrow.from : node.to;
            const splitR = arrow ? arrow.to : node.to;
            if (splitL > node.from) ranges.push(subOld.range(node.from, splitL));
            if (node.to > splitR) ranges.push(subNew.range(splitR, node.to));
            return false;
          }
          default:
            return; // descend into non-crit nodes
        }
      },
    });
  }

  ranges.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide);
  const builder = new RangeSetBuilder<Decoration>();
  for (const r of ranges) builder.add(r.from, r.to, r.value);
  return builder.finish();
}

// NOTE: this plugin's decorations are fed into EditorView.outerDecorations
// (so they WRAP markdown styling), NOT into the standard decoration layer — so
// we deliberately do NOT pass a `decorations` accessor in the plugin spec.
const markPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildMarks(view);
    }
    update(u: ViewUpdate) {
      if (
        u.docChanged ||
        u.viewportChanged ||
        // The syntax parse is ASYNC on large docs: the tree can extend with no
        // doc/viewport change. Without this check, decorations freeze at the
        // first-paint parse boundary and everything beyond renders raw.
        syntaxTree(u.state) !== syntaxTree(u.startState) ||
        u.startState.field(critHighlightField, false) !== u.state.field(critHighlightField, false) ||
        u.startState.field(suggestCardsField, false) !== u.state.field(suggestCardsField, false)
      ) {
        this.decorations = buildMarks(u.view);
      }
    }
  },
);

/** A deletion touching an insertion, read as one replacement (scanTokens). */
interface ReplacePair {
  readonly from: number;
  readonly to: number;
  readonly deletionFirst: boolean;
}

/** The replace pairs of a document, under the offset of each of their two halves, which
 *  are separate nodes in the syntax tree. */
function replacePairs(content: string): Map<number, ReplacePair> {
  const pairs = new Map<number, ReplacePair>();
  for (const token of scanTokens(content)) {
    if (token.type !== "substitute") continue;
    const form = replacementForm(token);
    if (form === "substitution") continue;
    const deletionFirst = form === "deletion-first";
    const pair = { from: token.from, to: token.to, deletionFirst };
    pairs.set(token.from, pair);
    pairs.set(token.from + (deletionFirst ? token.oldText : token.newText).length + 6, pair);
  }
  return pairs;
}

const replacePairsField = StateField.define<Map<number, ReplacePair>>({
  create: (state) => replacePairs(state.doc.toString()),
  update(value, tr) {
    return tr.docChanged ? replacePairs(tr.newDoc.toString()) : value;
  },
});

/** Offsets of the POINT comments: comments with no anchoring highlight, by
 * the same rules every card uses (a stray space or a reply's thread root still
 * anchors). Derived per document, like the suggestion cards. */
function pointCommentOffsets(content: string): Set<number> {
  const tokens = scanTokens(content);
  const comments = tokens.filter((t): t is CommentToken => t.type === "comment");
  const threads = groupThreads(comments, content);
  return new Set(
    comments
      .filter((comment) => threadAnchorHighlightFor(content, comment, tokens, threads) === null)
      .map((comment) => comment.from),
  );
}

export const pointCommentsField = StateField.define<Set<number>>({
  create: (state) => pointCommentOffsets(state.doc.toString()),
  update(value, tr) {
    return tr.docChanged ? pointCommentOffsets(tr.newDoc.toString()) : value;
  },
});

export function isPointComment(state: EditorState, from: number): boolean {
  return state.field(pointCommentsField).has(from);
}

export interface CommentStack {
  index: number;
  size: number;
}

/** Runs of comments written directly one after another (a thread's dots),
 * keyed by each comment's offset. */
export function commentStacks(content: string): Map<number, CommentStack> {
  const comments = scanTokens(content).filter((t) => t.type === "comment");
  // An anchored SUGGEST comment draws its own inline widget, not a dot.
  const suggestions = new Set(suggestCards(content).map((card) => card.commentFrom));
  const stacks = new Map<number, CommentStack>();
  let run: number[] = [];
  const close = () => {
    const dots = run.filter((from) => !suggestions.has(from));
    dots.forEach((from, index) => stacks.set(from, { index, size: dots.length }));
  };
  comments.forEach((comment, i) => {
    if (i > 0 && comments[i - 1].to !== comment.from) {
      close();
      run = [];
    }
    run.push(comment.from);
  });
  close();
  return stacks;
}

export const commentStacksField = StateField.define<Map<number, CommentStack>>({
  create: (state) => commentStacks(state.doc.toString()),
  update(value, tr) {
    return tr.docChanged ? commentStacks(tr.newDoc.toString()) : value;
  },
});

// ── WIDGET + COMMENT-HIDE plugin (→ regular decorations) ──────────────────────
function buildWidgets(view: EditorView): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const standaloneInsertions = new Set(
    standaloneInsertionTokens(view.state).map((token) => token.from),
  );
  // SUGGEST: comments → an inline suggestion widget (proposed wording + ✓/✗)
  // instead of the plain 💬 bubble. Keyed by the comment's start offset.
  const suggestByComment = new Map(
    (view.state.field(suggestCardsField, false) ?? []).map((s) => [s.commentFrom, s]),
  );

  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from: vFrom,
      to: vTo,
      enter: (node) => {
        if (node.name === "CMInsert" && standaloneInsertions.has(node.from)) return false;
        switch (node.name) {
          case "CMInsert":
          case "CMDelete":
          case "CMSubstitute": {
            // A replace pair has one ✓ / ✗, after its second half, and an arrow between.
            const pair = view.state.field(replacePairsField).get(node.from);
            if (pair && node.from === pair.from) {
              ranges.push(
                Decoration.widget({
                  widget: new PairArrowWidget(pair.deletionFirst ? "→" : "←"),
                  side: 1,
                }).range(node.to),
              );
              return false;
            }
            // Widget sits at the node's end, side 1 (after the markup).
            ranges.push(
              Decoration.widget({
                widget: new AcceptRejectWidget(pair?.from ?? node.from, node.to),
                side: 1,
              }).range(node.to),
            );
            return false;
          }
          case "CMComment": {
            // A SUGGEST: comment → inline suggestion widget (proposed wording +
            // ✓/✗), so an anchored suggestion reads exactly like a native
            // substitution. Otherwise the plain clickable bubble. Stacked comments
            // → several adjacent replaces with DISTINCT ranges (no overlap).
            const sug = suggestByComment.get(node.from);
            const widget = sug
              ? new SuggestionInlineWidget(
                  node.from,
                  node.to,
                  sug.replacement,
                  sug.threadCount,
                  sug.alternativeIndex,
                  sug.groupId,
                  sug.groupSize,
                )
              : new CommentAnchorWidget(
                  node.from,
                  node.to,
                  isPointComment(view.state, node.from),
                  view.state.field(commentStacksField).get(node.from),
                );
            // A comment body may contain REAL newlines (multi-line reply). View
            // plugins MAY NOT provide replace decorations that span a line break
            // (CM6 throws and the whole view blanks out — seen in the wild). Split
            // the replacement at line boundaries: the first segment carries the
            // widget, later segments hide invisibly; the newline itself stays (a
            // blank continuation line beats a crashed view).
            const doc = view.state.doc;
            let pos = node.from;
            let first = true;
            while (pos < node.to) {
              const lineEnd = Math.min(doc.lineAt(pos).to, node.to);
              if (first) {
                ranges.push(Decoration.replace({ widget }).range(pos, lineEnd));
              } else if (lineEnd > pos) {
                ranges.push(Decoration.replace({}).range(pos, lineEnd));
              }
              first = false;
              pos = lineEnd + 1; // past the newline
            }
            return false;
          }
          default:
            return;
        }
      },
    });
  }

  // widget(side:1) points at `to`; replace spans [from,to). Sort by from then
  // startSide so the builder receives a valid increasing order.
  ranges.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide);
  const builder = new RangeSetBuilder<Decoration>();
  for (const r of ranges) builder.add(r.from, r.to, r.value);
  return builder.finish();
}

const widgetPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildWidgets(view);
    }
    update(u: ViewUpdate) {
      if (
        u.docChanged ||
        u.viewportChanged ||
        syntaxTree(u.state) !== syntaxTree(u.startState) || // async parse progress (see markPlugin)
        u.startState.field(suggestCardsField, false) !== u.state.field(suggestCardsField, false)
      ) {
        this.decorations = buildWidgets(u.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
    eventHandlers: {
      mouseover(event) {
        const line = (event.target as HTMLElement | null)?.closest?.(".cm-line");
        if (line) spreadLineControls(line);
        return false;
      },
      mousedown(event, view) {
        const target = event.target as HTMLElement | null;
        if (!target) return false;
        const fromAttr = target.getAttribute("data-from");
        const toAttr = target.getAttribute("data-to");
        if (fromAttr === null || toAttr === null) return false;
        const from = Number(fromAttr);
        const to = Number(toAttr);
        const cb = view.state.facet(critCallbacksFacet);
        // SUGGEST: controls carry BOTH the shared pill class and a suggest-specific
        // one — check the specific class FIRST so they route to the suggestion
        // accept/reject (keep span vs replace), not the generic node accept/reject.
        if (target.classList.contains("cm-crit-suggest-accept")) {
          cb.onAcceptSuggestion(from, to);
        } else if (target.classList.contains("cm-crit-suggest-reject")) {
          cb.onRejectSuggestion(from, to);
        } else if (target.classList.contains("cm-crit-accept")) {
          cb.onAccept(from, to);
        } else if (target.classList.contains("cm-crit-reject")) {
          cb.onReject(from, to);
        } else if (target.classList.contains("cm-crit-comment-anchor")) {
          cb.onCommentClick(from, to);
        } else {
          return false;
        }
        // Stop CM from moving the cursor into the (hidden) markup.
        event.preventDefault();
        return true;
      },
      // A plain click on a suggestion's own text opens its margin card, as a click on
      // commented text does (App). The click still places the cursor.
      click(event, view) {
        const target = event.target as Element | null;
        if (!target || !view.state.selection.main.empty) return false;
        const proposed = target.closest(".cm-crit-suggest-new, .cm-crit-suggest-del");
        const mark = target.closest(".cm-crit-ins, .cm-crit-del, .cm-crit-sub-old, .cm-crit-sub-new");
        const suggestion = proposed
          ? { from: Number(proposed.getAttribute("data-from")), to: Number(proposed.getAttribute("data-to")) }
          : mark && trackedChangeAt(view.state, view.posAtDOM(mark));
        if (suggestion) {
          // As on the "Added" card: the comment around this text does not get the click.
          event.stopPropagation();
          view.state.facet(critCallbacksFacet).onSuggestionClick(suggestion.from, suggestion.to);
        }
        return false;
      },
    },
  },
);

/** The tracked change whose markup covers `pos`. The struck half of a SUGGEST pair is
 *  a highlight, not a tracked change, and stays with the comment click in App. */
function trackedChangeAt(state: EditorState, pos: number): { from: number; to: number } | null {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (node.name === "CMInsert" || node.name === "CMDelete" || node.name === "CMSubstitute") {
      return state.field(replacePairsField).get(node.from) ?? { from: node.from, to: node.to };
    }
  }
  return null;
}

function buildStandaloneInsertionDecorations(state: EditorState): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const insertions = standaloneInsertionTokens(state);

  for (const insertion of insertions) {
    ranges.push(
      Decoration.replace({
        widget: new StandaloneInsertionWidget(
          insertion.from,
          insertion.to,
          insertion.inner,
        ),
        block: true,
        inclusive: false,
      }).range(insertion.from, insertion.to),
    );
  }

  ranges.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide);
  const builder = new RangeSetBuilder<Decoration>();
  for (const range of ranges) builder.add(range.from, range.to, range.value);
  return builder.finish();
}

const standaloneInsertionPreviewField = StateField.define<DecorationSet>({
  create: buildStandaloneInsertionDecorations,
  update(value, transaction) {
    if (transaction.docChanged) {
      return buildStandaloneInsertionDecorations(transaction.state);
    }
    return value;
  },
  provide: (field) => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.from(field, (decorations) => () => decorations),
  ],
});

// ── Atomic ranges over hidden markup ──────────────────────────────────────────
// The caret never lands inside HIDDEN markup, while the visible inner text of a
// suggestion or highlight stays selectable (full-construct atomicity broke
// double-click). Comments (replaced by the marker, no editable interior) are
// atomic whole; suggestion/highlight DELIMITERS are atomic; adjacent pieces merge
// (hiddenCriticSpans). What Backspace/Delete and other edits do at those
// boundaries is criticEditing.ts: they edit the visible text, never half a
// construct and never a comment by accident.

const criticAtomicRanges = EditorView.atomicRanges.of((view): RangeSet<Decoration> => {
  const filler = Decoration.replace({});
  const spans = mergeAdjacentSpans(
    view.visibleRanges.flatMap(({ from, to }) => hiddenInlineSpans(view.state, from, to)),
  );
  const builder = new RangeSetBuilder<Decoration>();
  for (const span of spans) builder.add(span.from, span.to, filler);
  return builder.finish();
});

/**
 * The full CriticMarkup view layer: marks (wrapping, via outerDecorations) +
 * widgets/comment-hide (regular decorations, with click handling) + atomic
 * ranges. App composes this with markdownPreview, acmTheme, and the markdown
 * language configured with the CriticMarkup lezer extension.
 */
export function criticMarkupExtension(): Extension {
  return [
    critHighlightField,
    suggestCardsField,
    replacePairsField,
    pointCommentsField,
    commentStacksField,
    standaloneInsertionPreviewField,
    EditorView.outerDecorations.of((view) =>
      view.plugin(markPlugin)?.decorations ?? Decoration.none,
    ),
    markPlugin,
    widgetPlugin,
    criticAtomicRanges,
    criticEditing(),
  ];
}
