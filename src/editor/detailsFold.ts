// ── Collapsible <details> / <summary> visual fold layer (rich preview only) ───
// Pure view-state folding via CodeMirror StateField + StateEffect:
//   • `<details>` starts folded; `<details open>` starts expanded.
//   • Toggling fold never mutates `state.doc` (no dirty buffer, no save).
//   • When expanded, body lines are real live-editable CodeMirror lines with
//     full always-visual Markdown preview and CriticMarkup support.
//   • Hidden `<details>` / `<summary>` / `</summary>` / `</details>` wrapper
//     ranges are protected via atomicRanges + detailsEditGuard + keymap, and the
//     summary title edits cleanly inline via a subtle `✎` button on the open bar.
//   • All readers outside this module read `detailsFoldField` optionally
//     (`state.field(detailsFoldField, false)`) so Raw mode (`</>`) stays safe.

import { syntaxTree } from "@codemirror/language";
import {
  Annotation,
  ChangeSet,
  EditorSelection,
  EditorState,
  MapMode,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
  Transaction,
} from "@codemirror/state";
import type { ChangeSpec, Extension, Range, TransactionSpec } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap } from "@codemirror/view";
import type { Command, DecorationSet } from "@codemirror/view";

import {
  detailsNestingDepthAt,
  detailsSummaryLabel,
  findDetailsBlocks,
} from "../lib/detailsBlocks";
import type { DetailsBlock, SourceSpan } from "../lib/detailsBlocks";
import { appendRichInline } from "./richMarkdown";
import { standaloneInsertionTokensField } from "./standaloneInsertion";

// ── Effects & annotations ─────────────────────────────────────────────────────

/** Toggle one `<details>` block's view-only fold state (keyed by `openTagFrom`). */
export const toggleDetailsFold = StateEffect.define<number>({
  map: (pos, change) => change.mapPos(pos, 1),
});

/** Explicitly open or close one `<details>` block (keyed by `openTagFrom`). */
export const setDetailsOpen = StateEffect.define<{ openTagFrom: number; open: boolean }>({
  map: (val, change) => ({ openTagFrom: change.mapPos(val.openTagFrom, 1), open: val.open }),
});

/** Marks intentional summary-title edits from the expanded header's inline input
 *  so `detailsEditGuard` permits updating `<summary>…</summary>`. */
export const detailsSummaryEdit = Annotation.define<boolean>();

// ── Layout geometry for a single DetailsBlock ─────────────────────────────────

export interface DetailsBlockLayout {
  block: DetailsBlock;
  foldedIsBlock: boolean;
  foldedRange: SourceSpan;
  foldedAtomic: SourceSpan;
  headerIsBlock: boolean;
  headerRange: SourceSpan;
  headerAtomic: SourceSpan;
  footerIsBlock: boolean;
  footerRange: SourceSpan;
  footerAtomic: SourceSpan;
  /** Inclusive 1-based line numbers of visible body lines when expanded, or null
   *  when the block has zero body lines (`<details><summary>T</summary>\n</details>`). */
  bodyLines: { first: number; last: number } | null;
  hasNoBodyLines: boolean;
}

function onlyHorizontalSpace(text: string): boolean {
  return /^[ \t]*$/.test(text);
}

export function computeDetailsLayout(
  doc: EditorState["doc"],
  block: DetailsBlock,
): DetailsBlockLayout {
  const openLine = doc.lineAt(block.openTagFrom);
  const headerEndLine = doc.lineAt(block.headerTo);
  const closeStartLine = doc.lineAt(block.closeTagFrom);
  const closeEndLine = doc.lineAt(block.closeTagTo);

  const openStartsOwnLine = onlyHorizontalSpace(doc.sliceString(openLine.from, block.openTagFrom));
  const headerEndsOwnLine = onlyHorizontalSpace(doc.sliceString(block.headerTo, headerEndLine.to));
  const closeStartsOwnLine = onlyHorizontalSpace(doc.sliceString(closeStartLine.from, block.closeTagFrom));
  const closeEndsOwnLine = onlyHorizontalSpace(doc.sliceString(block.closeTagTo, closeEndLine.to));

  const foldedIsBlock = openStartsOwnLine && closeEndsOwnLine;
  const foldedRange: SourceSpan = foldedIsBlock
    ? { from: openLine.from, to: closeEndLine.to }
    : { from: block.openTagFrom, to: block.closeTagTo };
  const foldedAtomic: SourceSpan = foldedIsBlock
    ? {
        from: Math.max(0, foldedRange.from - 1),
        to: Math.min(doc.length, foldedRange.to + 1),
      }
    : foldedRange;

  const headerIsBlock =
    !block.singleLine &&
    headerEndLine.number < closeStartLine.number &&
    openStartsOwnLine &&
    headerEndsOwnLine;

  let effectiveHeaderEndLine = headerEndLine;
  if (headerIsBlock && headerEndLine.number + 2 < closeStartLine.number) {
    const nextLine = doc.line(headerEndLine.number + 1);
    if (nextLine.text.trim() === "") effectiveHeaderEndLine = nextLine;
  }

  const headerRange: SourceSpan = headerIsBlock
    ? { from: openLine.from, to: effectiveHeaderEndLine.to }
    : { from: block.openTagFrom, to: block.headerTo };
  const headerAtomic: SourceSpan = headerIsBlock
    ? {
        from: Math.max(0, headerRange.from - 1),
        to: Math.min(doc.length, headerRange.to + 1),
      }
    : headerRange;

  const footerIsBlock =
    !block.singleLine &&
    headerEndLine.number < closeStartLine.number &&
    closeStartsOwnLine &&
    closeEndsOwnLine;

  let effectiveFooterStartLine = closeStartLine;
  if (footerIsBlock && closeStartLine.number - 1 > effectiveHeaderEndLine.number + 1) {
    const prevLine = doc.line(closeStartLine.number - 1);
    if (prevLine.text.trim() === "") effectiveFooterStartLine = prevLine;
  }

  const footerRange: SourceSpan = footerIsBlock
    ? { from: effectiveFooterStartLine.from, to: closeEndLine.to }
    : { from: block.closeTagFrom, to: block.closeTagTo };
  const footerAtomic: SourceSpan = footerIsBlock
    ? {
        from: Math.max(0, footerRange.from - 1),
        to: Math.min(doc.length, footerRange.to + 1),
      }
    : footerRange;

  let bodyLines: { first: number; last: number } | null = null;
  let hasNoBodyLines = false;
  if (headerIsBlock && footerIsBlock) {
    const first = effectiveHeaderEndLine.number + 1;
    const last = effectiveFooterStartLine.number - 1;
    if (first <= last) bodyLines = { first, last };
    else hasNoBodyLines = true;
  } else if (headerIsBlock && !footerIsBlock) {
    const first = effectiveHeaderEndLine.number + 1;
    const last = closeStartLine.number;
    if (first <= last) bodyLines = { first, last };
  } else if (!headerIsBlock && footerIsBlock) {
    const first = headerEndLine.number;
    const last = effectiveFooterStartLine.number - 1;
    if (first <= last) bodyLines = { first, last };
  } else {
    bodyLines = { first: openLine.number, last: closeStartLine.number };
  }

  return {
    block,
    foldedIsBlock,
    foldedRange,
    foldedAtomic,
    headerIsBlock,
    headerRange,
    headerAtomic,
    footerIsBlock,
    footerRange,
    footerAtomic,
    bodyLines,
    hasNoBodyLines,
  };
}

// ── StateField definition ─────────────────────────────────────────────────────

export interface DetailsFoldState {
  blocks: readonly DetailsBlock[];
  layouts: readonly DetailsBlockLayout[];
  /** Explicit view-only open/closed overrides keyed by `block.openTagFrom`. */
  overrides: ReadonlyMap<number, boolean>;
  decorations: DecorationSet;
  atomicRanges: DecorationSet;
}

export function isDetailsBlockOpen(
  foldState: Pick<DetailsFoldState, "overrides">,
  block: DetailsBlock,
): boolean {
  return foldState.overrides.get(block.openTagFrom) ?? block.defaultOpen;
}

function mergeSpans(spans: readonly SourceSpan[]): SourceSpan[] {
  if (spans.length === 0) return [];
  const sorted = spans
    .filter((s) => s.to > s.from)
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: SourceSpan[] = [];
  for (const span of sorted) {
    const prev = merged.at(-1);
    if (prev && span.from <= prev.to) prev.to = Math.max(prev.to, span.to);
    else merged.push({ from: span.from, to: span.to });
  }
  return merged;
}

// ── Widgets ───────────────────────────────────────────────────────────────────

function resolveLiveBlock(
  view: EditorView,
  widgetEl: HTMLElement,
  fallbackOpenTagFrom: number,
  role: "folded" | "header" | "footer" = "header",
): DetailsBlock | null {
  const foldState = view.state.field(detailsFoldField, false);
  if (!foldState || foldState.blocks.length === 0) return null;
  let pos = fallbackOpenTagFrom;
  try {
    pos = view.posAtDOM(widgetEl);
  } catch {
    // Detached/off-viewport DOM fallback.
  }
  if (role === "footer") {
    const byFooter = foldState.layouts.find(
      (l) => l.footerRange.from === pos || l.block.closeTagFrom === pos,
    );
    if (byFooter) return byFooter.block;
  } else if (role === "folded") {
    const byFolded = foldState.layouts.find(
      (l) => l.foldedRange.from === pos || l.block.openTagFrom === pos || l.block.from === pos,
    );
    if (byFolded) return byFolded.block;
  } else {
    const byHeader = foldState.layouts.find(
      (l) => l.headerRange.from === pos || l.block.openTagFrom === pos || l.block.from === pos,
    );
    if (byHeader) return byHeader.block;
  }
  let best: DetailsBlock | null = null;
  for (const b of foldState.blocks) {
    if (b.from <= pos && pos <= b.to) {
      if (!best || b.depth >= best.depth) best = b;
    }
  }
  return best ?? foldState.blocks.find((b) => b.openTagFrom === fallbackOpenTagFrom) ?? null;
}

function refocusToggle(view: EditorView, openTagFrom: number, nowOpen: boolean) {
  const selector = nowOpen
    ? `[data-details-open-from="${openTagFrom}"] .cm-md-details-toggle`
    : `[data-details-folded-from="${openTagFrom}"] .cm-md-details-toggle`;
  requestAnimationFrame(() => {
    const btn = view.dom.querySelector<HTMLElement>(selector);
    btn?.focus();
  });
}

const SVG_NS = "http://www.w3.org/2000/svg";

function createChevronIcon(expanded: boolean): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "cm-md-details-chevron");
  svg.setAttribute("width", "11");
  svg.setAttribute("height", "11");
  svg.setAttribute("viewBox", "0 0 11 11");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("data-state", expanded ? "expanded" : "folded");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", expanded ? "M1.5 3 L5.5 8.5 L9.5 3 Z" : "M3 1.5 L8.5 5.5 L3 9.5 Z");
  path.setAttribute("fill", "currentColor");
  svg.appendChild(path);
  return svg;
}

class DetailsFoldedWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly openTagFrom: number,
    readonly depth: number,
    readonly inline: boolean,
  ) {
    super();
  }
  eq(other: DetailsFoldedWidget): boolean {
    return (
      other.label === this.label &&
      other.openTagFrom === this.openTagFrom &&
      other.depth === this.depth &&
      other.inline === this.inline
    );
  }
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement(this.inline ? "span" : "div");
    wrap.className = this.inline
      ? "cm-md-details-folded cm-md-details-folded--inline"
      : `cm-md-details-folded${this.depth > 0 ? " cm-md-details-nested" : ""}`;
    wrap.dataset.detailsFoldedFrom = String(this.openTagFrom);
    wrap.dataset.detailsDepth = String(this.depth);
    wrap.setAttribute("contenteditable", "false");

    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-md-details-bar cm-md-details-bar--folded cm-md-details-toggle";
    button.setAttribute("aria-expanded", "false");
    button.title = "Expand section";

    button.appendChild(createChevronIcon(false));

    const summary = document.createElement("span");
    summary.className = "cm-md-details-summary";
    appendRichInline(summary, this.label, { html: true });
    button.appendChild(summary);

    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const block = resolveLiveBlock(view, wrap, this.openTagFrom, "folded");
      if (!block) return;
      const fromKeyboard = event.detail === 0;
      view.dispatch({ effects: toggleDetailsFold.of(block.openTagFrom) });
      if (fromKeyboard) refocusToggle(view, block.openTagFrom, true);
    });

    wrap.appendChild(button);
    return wrap;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

const SUMMARY_STRUCTURAL_TAG_RE = /^<\/?(?:details|summary)(?=[\s/>]|$)/i;

/** Encode literal structural tags (`<details>`, `</details>`, `<summary>`,
 *  `</summary>`), unclosed comments (`<!--`, `{>>`), and a trailing odd
 *  backslash in inline summary input so editing a summary never unbalances its
 *  enclosing `<details>` / `<summary>` markup while preserving Markdown
 *  formatting and inline code spans. */
function encodeSummaryInput(raw: string): string {
  const text = raw.replace(/[\r\n]+/g, " ").trim();
  if (!text) return "";
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (text[i + run] === "`") run += 1;
      const ticks = text.slice(i, i + run);
      let close = -1;
      let j = i + run;
      while (j < text.length) {
        if (text[j] === "`") {
          let r = 0;
          while (text[j + r] === "`") r += 1;
          if (r === run) {
            close = j + r;
            break;
          }
          j += r;
          continue;
        }
        j += 1;
      }
      if (close > 0) {
        out += text.slice(i, close);
        i = close;
        continue;
      }
      out += ticks;
      i += run;
      continue;
    }
    if (ch === "<") {
      const tail = text.slice(i);
      if (SUMMARY_STRUCTURAL_TAG_RE.test(tail)) {
        out += "\\<";
        i += 1;
        continue;
      }
      if (tail.startsWith("<!--")) {
        const end = text.indexOf("-->", i + 4);
        if (end >= 0) {
          out += text.slice(i, end + 3);
          i = end + 3;
          continue;
        }
        out += "\\<";
        i += 1;
        continue;
      }
    }
    if (ch === "{" && text.slice(i, i + 3) === "{>>") {
      const end = text.indexOf("<<}", i + 3);
      if (end >= 0) {
        out += text.slice(i, end + 3);
        i = end + 3;
        continue;
      }
      out += "\\{";
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  let trailingSlashes = 0;
  for (let k = out.length - 1; k >= 0 && out[k] === "\\"; k -= 1) trailingSlashes += 1;
  if (trailingSlashes % 2 === 1) out += "\\";
  return out;
}

class DetailsHeaderWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly rawSummary: string,
    readonly hasSummaryTag: boolean,
    readonly openTagFrom: number,
    readonly depth: number,
    readonly inline: boolean,
  ) {
    super();
  }
  eq(other: DetailsHeaderWidget): boolean {
    return (
      other.label === this.label &&
      other.rawSummary === this.rawSummary &&
      other.hasSummaryTag === this.hasSummaryTag &&
      other.openTagFrom === this.openTagFrom &&
      other.depth === this.depth &&
      other.inline === this.inline
    );
  }
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement(this.inline ? "span" : "div");
    wrap.className = this.inline
      ? "cm-md-details-inline-header"
      : `cm-md-details-header${this.depth > 0 ? " cm-md-details-nested" : ""}`;
    wrap.dataset.detailsOpenFrom = String(this.openTagFrom);
    wrap.dataset.detailsDepth = String(this.depth);
    wrap.setAttribute("contenteditable", "false");

    const bar = document.createElement(this.inline ? "span" : "div");
    bar.className = this.inline
      ? "cm-md-details-bar cm-md-details-bar--inline-open"
      : "cm-md-details-bar cm-md-details-bar--open";

    const renderReadMode = () => {
      bar.replaceChildren();

      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "cm-md-details-toggle";
      toggle.setAttribute("aria-expanded", "true");
      toggle.title = "Collapse section";

      toggle.appendChild(createChevronIcon(true));

      const summary = document.createElement("span");
      summary.className = "cm-md-details-summary";
      appendRichInline(summary, this.label, { html: true });
      toggle.appendChild(summary);

      toggle.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      toggle.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const block = resolveLiveBlock(view, wrap, this.openTagFrom);
        if (!block) return;
        const fromKeyboard = event.detail === 0;
        view.dispatch({ effects: toggleDetailsFold.of(block.openTagFrom) });
        if (fromKeyboard) refocusToggle(view, block.openTagFrom, false);
      });
      bar.appendChild(toggle);

      if (!view.state.readOnly) {
        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "cm-md-details-edit";
        editBtn.setAttribute("aria-label", `Edit summary: ${this.label}`);
        editBtn.title = "Edit summary title";
        editBtn.textContent = "✎";
        editBtn.addEventListener("mousedown", (event) => {
          event.preventDefault();
          event.stopPropagation();
        });
        editBtn.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          activateEdit();
        });
        bar.appendChild(editBtn);
      }
    };

    const activateEdit = () => {
      if (view.state.readOnly || bar.querySelector("input")) return;
      const liveBlock = resolveLiveBlock(view, wrap, this.openTagFrom);
      const initial = liveBlock?.summary ? liveBlock.summary.text.replace(/\s+/g, " ").trim() : this.rawSummary;

      bar.replaceChildren();

      bar.appendChild(createChevronIcon(true));

      const input = document.createElement("input");
      input.type = "text";
      input.className = "cm-md-details-summary-input";
      input.value = initial;
      input.placeholder = "Details";
      input.setAttribute("aria-label", "Section summary title");

      let finished = false;
      const commit = (focusToggleAfter: boolean) => {
        if (finished) return;
        finished = true;
        const nextTitle = encodeSummaryInput(input.value);
        const block = resolveLiveBlock(view, wrap, this.openTagFrom);
        if (!block || !nextTitle) {
          renderReadMode();
          if (focusToggleAfter) bar.querySelector<HTMLElement>(".cm-md-details-toggle")?.focus();
          return;
        }
        const currentRaw = block.summary?.text ?? "";
        if (block.summary && nextTitle === currentRaw) {
          renderReadMode();
          if (focusToggleAfter) bar.querySelector<HTMLElement>(".cm-md-details-toggle")?.focus();
          return;
        }
        const change: ChangeSpec = block.summary
          ? { from: block.summary.openTo, to: block.summary.closeFrom, insert: nextTitle }
          : {
              from: block.openTagTo,
              to: block.openTagTo,
              insert: block.singleLine
                ? `<summary>${nextTitle}</summary>`
                : `\n<summary>${nextTitle}</summary>`,
            };
        view.dispatch({
          changes: change,
          annotations: detailsSummaryEdit.of(true),
          userEvent: "input.details",
        });
        if (focusToggleAfter) refocusToggle(view, block.openTagFrom, true);
      };

      input.addEventListener("mousedown", (event) => {
        event.stopPropagation();
      });
      input.addEventListener("click", (event) => {
        event.stopPropagation();
      });
      input.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Escape") {
          event.preventDefault();
          finished = true;
          renderReadMode();
          bar.querySelector<HTMLElement>(".cm-md-details-toggle")?.focus();
        } else if (event.key === "Enter") {
          event.preventDefault();
          commit(true);
        }
      });
      input.addEventListener("blur", () => commit(false));

      bar.appendChild(input);
      input.focus();
      input.select();
    };

    renderReadMode();
    wrap.appendChild(bar);
    return wrap;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

class DetailsFooterWidget extends WidgetType {
  constructor(
    readonly openTagFrom: number,
    readonly depth: number,
    readonly hasNoBodyLines: boolean,
  ) {
    super();
  }
  eq(other: DetailsFooterWidget): boolean {
    return (
      other.openTagFrom === this.openTagFrom &&
      other.depth === this.depth &&
      other.hasNoBodyLines === this.hasNoBodyLines
    );
  }
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = `cm-md-details-footer${this.depth > 0 ? " cm-md-details-nested" : ""}`;
    wrap.dataset.detailsFooterFrom = String(this.openTagFrom);
    wrap.dataset.detailsDepth = String(this.depth);
    wrap.setAttribute("contenteditable", "false");

    const cap = document.createElement("div");
    cap.className = this.hasNoBodyLines
      ? "cm-md-details-cap cm-md-details-cap--empty"
      : "cm-md-details-cap";

    if (this.hasNoBodyLines && !view.state.readOnly) {
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "cm-md-details-empty-add";
      addBtn.textContent = "Empty section — click to write";
      addBtn.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      addBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const block = resolveLiveBlock(view, wrap, this.openTagFrom, "footer");
        if (!block) return;
        const insertPos = block.headerTo;
        view.dispatch({
          changes: { from: insertPos, to: insertPos, insert: "\n\n\n" },
          selection: EditorSelection.cursor(insertPos + 2),
          annotations: detailsSummaryEdit.of(true),
          userEvent: "input.details",
          scrollIntoView: true,
        });
        view.focus();
      });
      cap.appendChild(addBtn);
    }

    wrap.appendChild(cap);
    return wrap;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

class DetailsInlineEmptyWidget extends WidgetType {
  constructor(readonly openTagFrom: number) {
    super();
  }
  eq(other: DetailsInlineEmptyWidget): boolean {
    return other.openTagFrom === this.openTagFrom;
  }
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "cm-md-details-inline-empty";
    wrap.dataset.detailsFooterFrom = String(this.openTagFrom);
    wrap.setAttribute("contenteditable", "false");

    if (!view.state.readOnly) {
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "cm-md-details-empty-add";
      addBtn.textContent = "Empty section — click to write";
      addBtn.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      addBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const block = resolveLiveBlock(view, wrap, this.openTagFrom, "footer");
        if (!block) return;
        const insertPos = block.headerTo;
        view.dispatch({
          changes: { from: insertPos, to: block.bodyTo, insert: "\n\n\n" },
          selection: EditorSelection.cursor(insertPos + 2),
          effects: setDetailsOpen.of({ openTagFrom: block.openTagFrom, open: true }),
          annotations: detailsSummaryEdit.of(true),
          userEvent: "input.details",
          scrollIntoView: true,
        });
        view.focus();
      });
      wrap.appendChild(addBtn);
    }

    return wrap;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

// ── Decoration & atomic-range builder ─────────────────────────────────────────

const hiddenCloseTag = Decoration.replace({ inclusive: false });

function buildDetailsFoldState(
  state: EditorState,
  overrides: ReadonlyMap<number, boolean>,
): DetailsFoldState {
  const standaloneInsertions = state.field(standaloneInsertionTokensField, false) ?? [];
  const blocks = findDetailsBlocks(state.doc.toString(), {
    tree: syntaxTree(state),
    skipRanges: standaloneInsertions,
  });

  if (blocks.length === 0) {
    return {
      blocks,
      layouts: [],
      overrides: new Map(),
      decorations: Decoration.none,
      atomicRanges: Decoration.none,
    };
  }

  // Keep only overrides that still match a live `<details>` block.
  const validStarts = new Set(blocks.map((b) => b.openTagFrom));
  const cleanOverrides = new Map<number, boolean>();
  for (const [key, val] of overrides) {
    if (validStarts.has(key)) cleanOverrides.set(key, val);
  }

  const layouts = blocks.map((block) => computeDetailsLayout(state.doc, block));

  // Track which blocks are hidden inside a folded ancestor.
  const hiddenByFoldedAncestor = new Set<number>();
  const decoRanges: Range<Decoration>[] = [];
  const atomicSpans: SourceSpan[] = [];
  const replacedLineNumbers = new Set<number>();
  const bodyLineMeta = new Map<
    number,
    { depth: number; first: boolean; last: boolean; singleLine: boolean }
  >();

  const markReplacedLines = (from: number, to: number) => {
    const startLine = state.doc.lineAt(from).number;
    const endLine = state.doc.lineAt(to).number;
    for (let ln = startLine; ln <= endLine; ln += 1) replacedLineNumbers.add(ln);
  };

  for (let idx = 0; idx < layouts.length; idx += 1) {
    const layout = layouts[idx]!;
    const { block } = layout;

    if (block.parentIndex !== null && hiddenByFoldedAncestor.has(block.parentIndex)) {
      hiddenByFoldedAncestor.add(idx);
      continue;
    }

    const open = isDetailsBlockOpen({ overrides: cleanOverrides }, block);
    const label = detailsSummaryLabel(block);

    if (!open) {
      hiddenByFoldedAncestor.add(idx);
      const widget = new DetailsFoldedWidget(
        label,
        block.openTagFrom,
        block.depth,
        !layout.foldedIsBlock,
      );
      decoRanges.push(
        Decoration.replace({
          widget,
          block: layout.foldedIsBlock,
          ...(layout.foldedIsBlock ? {} : { inclusive: false }),
        }).range(layout.foldedRange.from, layout.foldedRange.to),
      );
      atomicSpans.push(layout.foldedAtomic);
      if (layout.foldedIsBlock) {
        markReplacedLines(layout.foldedRange.from, layout.foldedRange.to);
      }
      continue;
    }

    // Expanded block: header widget + live editable body lines + footer cap/hidden close.
    const rawSummary = block.summary?.text.replace(/\s+/g, " ").trim() ?? "";
    const headerWidget = new DetailsHeaderWidget(
      label,
      rawSummary,
      block.summary !== null,
      block.openTagFrom,
      block.depth,
      !layout.headerIsBlock,
    );
    decoRanges.push(
      Decoration.replace({
        widget: headerWidget,
        block: layout.headerIsBlock,
        ...(layout.headerIsBlock ? {} : { inclusive: false }),
      }).range(layout.headerRange.from, layout.headerRange.to),
    );
    atomicSpans.push(layout.headerAtomic);
    if (layout.headerIsBlock) {
      markReplacedLines(layout.headerRange.from, layout.headerRange.to);
    }

    if (layout.footerIsBlock) {
      const footerWidget = new DetailsFooterWidget(
        block.openTagFrom,
        block.depth,
        layout.hasNoBodyLines,
      );
      decoRanges.push(
        Decoration.replace({
          widget: footerWidget,
          block: true,
        }).range(layout.footerRange.from, layout.footerRange.to),
      );
      markReplacedLines(layout.footerRange.from, layout.footerRange.to);
    } else if (layout.footerRange.to > layout.footerRange.from) {
      if (block.bodyFrom === block.bodyTo) {
        decoRanges.push(
          Decoration.replace({
            widget: new DetailsInlineEmptyWidget(block.openTagFrom),
            inclusive: false,
          }).range(layout.footerRange.from, layout.footerRange.to),
        );
      } else {
        decoRanges.push(
          hiddenCloseTag.range(layout.footerRange.from, layout.footerRange.to),
        );
      }
    }
    atomicSpans.push(layout.footerAtomic);

    if (layout.bodyLines) {
      const singleLine = !layout.headerIsBlock && !layout.footerIsBlock && block.singleLine;
      const depth = block.depth + 1;
      for (let ln = layout.bodyLines.first; ln <= layout.bodyLines.last; ln += 1) {
        const prev = bodyLineMeta.get(ln);
        bodyLineMeta.set(ln, {
          depth: Math.max(prev?.depth ?? 0, depth),
          first: (prev?.first ?? false) || (layout.headerIsBlock && ln === layout.bodyLines.first),
          last: (prev?.last ?? false) || (layout.footerIsBlock && ln === layout.bodyLines.last),
          singleLine: prev?.singleLine ?? singleLine,
        });
      }
    }
  }

  for (const [ln, meta] of bodyLineMeta) {
    if (replacedLineNumbers.has(ln)) continue;
    const line = state.doc.line(ln);
    const classes: string[] = [];
    if (meta.singleLine && meta.depth === 1) {
      classes.push("cm-md-details-singleline");
    } else {
      classes.push("cm-md-details-body-line");
      if (meta.depth > 1) classes.push("cm-md-details-body-nested");
      if (meta.first) classes.push("cm-md-details-body-first");
      if (meta.last) classes.push("cm-md-details-body-last");
    }
    decoRanges.push(
      Decoration.line({
        class: classes.join(" "),
        attributes: { "data-details-depth": String(meta.depth) },
      }).range(line.from),
    );
  }

  decoRanges.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide);
  const decoBuilder = new RangeSetBuilder<Decoration>();
  for (const r of decoRanges) decoBuilder.add(r.from, r.to, r.value);

  const filler = Decoration.replace({});
  const atomicBuilder = new RangeSetBuilder<Decoration>();
  for (const span of mergeSpans(atomicSpans)) {
    atomicBuilder.add(span.from, span.to, filler);
  }

  return {
    blocks,
    layouts,
    overrides: cleanOverrides,
    decorations: decoBuilder.finish(),
    atomicRanges: atomicBuilder.finish(),
  };
}

export const detailsFoldField = StateField.define<DetailsFoldState>({
  create(state) {
    return buildDetailsFoldState(state, new Map());
  },
  update(value, tr) {
    let nextOverrides: Map<number, boolean> | null = null;
    let foldEffectApplied = false;

    if (tr.docChanged && value.overrides.size > 0) {
      nextOverrides = new Map();
      for (const [oldPos, open] of value.overrides) {
        const mapped = tr.changes.mapPos(oldPos, 1, MapMode.TrackDel);
        if (mapped !== null) nextOverrides.set(mapped, open);
      }
    }

    for (const effect of tr.effects) {
      if (effect.is(toggleDetailsFold)) {
        foldEffectApplied = true;
        const map = nextOverrides ?? new Map(value.overrides);
        nextOverrides = map;
        const target = effect.value;
        const prevBlock = value.blocks.find(
          (b) => (tr.docChanged ? tr.changes.mapPos(b.openTagFrom, 1) : b.openTagFrom) === target,
        );
        const current = map.get(target) ?? prevBlock?.defaultOpen ?? false;
        map.set(target, !current);
      } else if (effect.is(setDetailsOpen)) {
        foldEffectApplied = true;
        const map = nextOverrides ?? new Map(value.overrides);
        nextOverrides = map;
        map.set(effect.value.openTagFrom, effect.value.open);
      }
    }

    const treeChanged = syntaxTree(tr.state) !== syntaxTree(tr.startState);
    const standaloneChanged =
      tr.state.field(standaloneInsertionTokensField, false) !==
      tr.startState.field(standaloneInsertionTokensField, false);

    if (!tr.docChanged && !treeChanged && !standaloneChanged && !foldEffectApplied) {
      return value;
    }

    // If a remote/raw edit explicitly flipped `<details>` ↔ `<details open>`,
    // drop the old override on that block so the edited attribute takes effect.
    const overridesToUse = nextOverrides ?? value.overrides;
    if (tr.docChanged && !foldEffectApplied && overridesToUse.size > 0) {
      const oldDefaultsByMappedPos = new Map<number, boolean>();
      for (const oldBlock of value.blocks) {
        const mapped = tr.changes.mapPos(oldBlock.openTagFrom, 1, MapMode.TrackDel);
        if (mapped !== null) oldDefaultsByMappedPos.set(mapped, oldBlock.defaultOpen);
      }
      const rebuilt = buildDetailsFoldState(tr.state, overridesToUse);
      let droppedAny = false;
      const adjusted = new Map(rebuilt.overrides);
      for (const newBlock of rebuilt.blocks) {
        const prevDefault = oldDefaultsByMappedPos.get(newBlock.openTagFrom);
        if (prevDefault !== undefined && prevDefault !== newBlock.defaultOpen && adjusted.has(newBlock.openTagFrom)) {
          adjusted.delete(newBlock.openTagFrom);
          droppedAny = true;
        }
      }
      return droppedAny ? buildDetailsFoldState(tr.state, adjusted) : rebuilt;
    }

    return buildDetailsFoldState(tr.state, overridesToUse);
  },
  provide: (field) => [
    EditorView.decorations.from(field, (s) => s.decorations),
    EditorView.atomicRanges.from(field, (s) => () => s.atomicRanges),
  ],
});

// ── Optional-safe state queries (safe in Raw mode where field is absent) ──────

/** All parsed `<details>` blocks in rich preview, or `[]` in Raw mode. */
export function detailsBlocksInState(state: EditorState): readonly DetailsBlock[] {
  return state.field(detailsFoldField, false)?.blocks ?? [];
}

/** Outermost folded `<details>` block containing `pos`, or `null` if none / Raw mode. */
export function foldedDetailsBlockAt(state: EditorState, pos: number): DetailsBlock | null {
  const foldState = state.field(detailsFoldField, false);
  if (!foldState) return null;
  for (const block of foldState.blocks) {
    if (block.from <= pos && pos <= block.to && !isDetailsBlockOpen(foldState, block)) {
      return block;
    }
  }
  return null;
}

/** Nesting depth of `pos` inside `<details>` bodies (0 outside or in Raw mode). */
export function detailsDepthAt(state: EditorState, pos: number): number {
  const foldState = state.field(detailsFoldField, false);
  if (!foldState) return 0;
  return detailsNestingDepthAt(pos, foldState.blocks);
}

/** Effects that unfold every folded `<details>` block enclosing `pos`. Empty if
 *  none are folded or in Raw mode. */
export function unfoldDetailsEffects(
  state: EditorState,
  pos: number,
): StateEffect<{ openTagFrom: number; open: boolean }>[] {
  const foldState = state.field(detailsFoldField, false);
  if (!foldState) return [];
  const effects: StateEffect<{ openTagFrom: number; open: boolean }>[] = [];
  for (const block of foldState.blocks) {
    if (block.from <= pos && pos <= block.to && !isDetailsBlockOpen(foldState, block)) {
      effects.push(setDetailsOpen.of({ openTagFrom: block.openTagFrom, open: true }));
    }
  }
  return effects;
}

/** Unfold all folded `<details>` blocks enclosing `pos` without modifying `state.doc`.
 *  Returns true if at least one block was unfolded. */
export function unfoldDetailsAt(view: EditorView, pos: number): boolean {
  const effects = unfoldDetailsEffects(view.state, pos);
  if (effects.length === 0) return false;
  view.dispatch({ effects });
  return true;
}

// ── Edit guards & boundary delete protection ──────────────────────────────────

const GUARDED_EVENTS = ["delete", "input", "move"];

const overlaps = (a: SourceSpan, b: SourceSpan) => a.from < b.to && b.from < a.to;
const contains = (outer: SourceSpan, inner: SourceSpan) =>
  outer.from <= inner.from && inner.to <= outer.to;

function subtractSpans(range: SourceSpan, holes: readonly SourceSpan[]): SourceSpan[] {
  let pieces: SourceSpan[] = [range];
  for (const hole of holes) {
    pieces = pieces.flatMap((p) => {
      if (!overlaps(p, hole)) return [p];
      const out: SourceSpan[] = [];
      if (p.from < hole.from) out.push({ from: p.from, to: hole.from });
      if (hole.to < p.to) out.push({ from: hole.to, to: p.to });
      return out;
    });
  }
  return pieces.filter((p) => p.to > p.from);
}

/** Subtract hidden `<details>` spans (folded sections and expanded hidden
 *  `<details>`/`<summary>`/`</details>` wrappers) from non-empty selection
 *  ranges so inline formatting commands (`Cmd+B`, `Cmd+I`, `Cmd+U`) wrap only
 *  visible editable body segments instead of inserting markers outside wrappers.
 *  Ranges that do not intersect any hidden `<details>` span are returned
 *  unchanged. Returns `null` if every range lay wholly inside hidden spans. */
export function clipRangesToEditableDetailsBodies(
  state: EditorState,
  ranges: readonly { from: number; to: number }[],
): { from: number; to: number }[] | null {
  const foldState = state.field(detailsFoldField, false);
  if (!foldState || foldState.layouts.length === 0) {
    return ranges.map((r) => ({ from: r.from, to: r.to }));
  }

  const hiddenRaw: SourceSpan[] = [];
  const hiddenByFoldedAncestor = new Set<number>();
  for (let idx = 0; idx < foldState.layouts.length; idx += 1) {
    const layout = foldState.layouts[idx]!;
    const { block } = layout;
    if (block.parentIndex !== null && hiddenByFoldedAncestor.has(block.parentIndex)) {
      hiddenByFoldedAncestor.add(idx);
      continue;
    }
    if (!isDetailsBlockOpen(foldState, block)) {
      hiddenByFoldedAncestor.add(idx);
      hiddenRaw.push(layout.foldedRange);
      continue;
    }
    if (layout.headerRange.to > layout.headerRange.from) {
      hiddenRaw.push(layout.headerRange);
    }
    if (layout.footerRange.to > layout.footerRange.from) {
      hiddenRaw.push(layout.footerRange);
    }
  }
  if (hiddenRaw.length === 0) {
    return ranges.map((r) => ({ from: r.from, to: r.to }));
  }
  hiddenRaw.sort((a, b) => a.from - b.from || b.to - a.to);
  const hidden: SourceSpan[] = [];
  for (const span of hiddenRaw) {
    const prev = hidden.at(-1);
    if (prev && span.from <= prev.to) {
      prev.to = Math.max(prev.to, span.to);
    } else {
      hidden.push({ from: span.from, to: span.to });
    }
  }

  const out: { from: number; to: number }[] = [];
  let touchedHidden = false;
  for (const r of ranges) {
    if (r.from === r.to) {
      out.push({ from: r.from, to: r.to });
      continue;
    }
    const intersects = hidden.some((h) => h.from < r.to && h.to > r.from);
    if (!intersects) {
      out.push({ from: r.from, to: r.to });
      continue;
    }
    touchedHidden = true;
    let cursor = r.from;
    for (const h of hidden) {
      if (h.to <= cursor) continue;
      if (h.from >= r.to) break;
      if (h.from > cursor) {
        const seg = { from: cursor, to: Math.min(h.from, r.to) };
        if (state.doc.sliceString(seg.from, seg.to).trim() !== "") {
          out.push(seg);
        }
      }
      cursor = Math.max(cursor, h.to);
    }
    if (cursor < r.to) {
      const seg = { from: cursor, to: r.to };
      if (state.doc.sliceString(seg.from, seg.to).trim() !== "") {
        out.push(seg);
      }
    }
  }
  if (touchedHidden && out.length === 0) return null;
  return out;
}

/** Protected wrapper spans for a partial deletion/copy spanning `ranges`. */
export function detailsProtectedWrapperSpans(
  state: EditorState,
  ranges: readonly SourceSpan[],
  emptySelection: boolean,
): SourceSpan[] {
  const foldState = state.field(detailsFoldField, false);
  if (!foldState || foldState.layouts.length === 0) return [];

  const holes: SourceSpan[] = [];
  const hiddenByFoldedAncestor = new Set<number>();

  for (let idx = 0; idx < foldState.layouts.length; idx += 1) {
    const layout = foldState.layouts[idx]!;
    const { block } = layout;
    if (block.parentIndex !== null && hiddenByFoldedAncestor.has(block.parentIndex)) {
      hiddenByFoldedAncestor.add(idx);
      continue;
    }

    const open = isDetailsBlockOpen(foldState, block);
    if (!open) hiddenByFoldedAncestor.add(idx);

    const blockSpan: SourceSpan = { from: block.from, to: block.to };
    // An explicit non-empty range selection covering the entire `<details>…</details>`
    // block (e.g. Select All + Backspace) may delete the whole block cleanly.
    const fullySelected = !emptySelection && ranges.some((r) => contains(r, blockSpan));
    if (fullySelected) continue;

    const openLine = state.doc.lineAt(block.openTagFrom);
    const closeLine = state.doc.lineAt(block.closeTagTo);
    const openStartsOwnLine =
      openLine.from > 0 &&
      state.doc.sliceString(openLine.from, block.openTagFrom).trim() === "";

    if (!open) {
      const foldedGuard: SourceSpan =
        !layout.foldedIsBlock && openStartsOwnLine
          ? { from: openLine.from - 1, to: layout.foldedAtomic.to }
          : layout.foldedAtomic;
      if (ranges.some((r) => overlaps(r, foldedGuard))) {
        holes.push(foldedGuard);
      }
      continue;
    }

    const headerGuard: SourceSpan =
      !layout.headerIsBlock && openStartsOwnLine
        ? { from: openLine.from - 1, to: layout.headerAtomic.to }
        : layout.headerAtomic;
    const footerGuard: SourceSpan =
      !layout.footerIsBlock &&
      block.depth === 0 &&
      closeLine.to < state.doc.length &&
      state.doc.sliceString(block.closeTagTo, closeLine.to).trim() === ""
        ? { from: layout.footerAtomic.from, to: closeLine.to + 1 }
        : layout.footerAtomic;

    if (ranges.some((r) => overlaps(r, headerGuard))) {
      holes.push(headerGuard);
    }
    if (ranges.some((r) => overlaps(r, footerGuard))) {
      holes.push(footerGuard);
    }
  }

  return mergeSpans(holes);
}

/** Find a visible caret position outside a folded block's atomic span so
 *  collapsing a section never traps the selection inside hidden body text. */
function visibleBoundaryOutside(docLength: number, span: SourceSpan): number {
  if (span.from > 0) return span.from;
  if (span.to < docLength) return span.to;
  return 0;
}

function selectionInsideFoldedSpan(
  selection: EditorSelection,
  span: SourceSpan,
): boolean {
  for (const range of selection.ranges) {
    if (range.empty) {
      if (range.head > span.from && range.head < span.to) return true;
    } else if (range.from < span.to && range.to > span.from) {
      return true;
    }
  }
  return false;
}

/** Protect hidden `<details>` / `<summary>` / `</summary>` / `</details>` wrapper
 *  syntax and folded bodies from accidental corruption while leaving edits inside
 *  open body prose and full-block selections untouched. Also relocates the caret
 *  out of a section when a fold effect collapses it. */
export function guardDetailsEdit(
  tr: Transaction,
): TransactionSpec | readonly TransactionSpec[] | null {
  const start = tr.startState;
  const foldState = start.field(detailsFoldField, false);
  if (!foldState || foldState.layouts.length === 0) return null;

  // 1. Fold-toggle transactions: if any block is being collapsed while the
  //    selection rests inside it, move the selection to a visible boundary
  //    without modifying the document.
  if (!tr.docChanged && tr.effects.length > 0) {
    let relocated: EditorSelection | null = null;
    for (const effect of tr.effects) {
      let targetFrom: number | null = null;
      let closing = false;
      if (effect.is(toggleDetailsFold)) {
        targetFrom = effect.value;
        const layout = foldState.layouts.find((l) => l.block.openTagFrom === targetFrom);
        if (layout && isDetailsBlockOpen(foldState, layout.block)) closing = true;
      } else if (effect.is(setDetailsOpen) && !effect.value.open) {
        targetFrom = effect.value.openTagFrom;
        closing = true;
      }
      if (!closing || targetFrom === null) continue;
      const layout = foldState.layouts.find((l) => l.block.openTagFrom === targetFrom);
      if (!layout) continue;
      const sel = relocated ?? tr.selection ?? start.selection;
      if (selectionInsideFoldedSpan(sel, layout.foldedAtomic)) {
        relocated = EditorSelection.single(
          visibleBoundaryOutside(start.doc.length, layout.foldedAtomic),
        );
      }
    }
    if (relocated) {
      return {
        selection: relocated,
        effects: tr.effects,
        userEvent: tr.annotation(Transaction.userEvent),
        scrollIntoView: tr.scrollIntoView,
      };
    }
    return null;
  }

  if (!tr.docChanged) return null;
  if (tr.annotation(detailsSummaryEdit)) return null;
  if (!GUARDED_EVENTS.some((event) => tr.isUserEvent(event))) return null;

  const edits: Array<{ del: SourceSpan; insert: string }> = [];
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    edits.push({ del: { from: fromA, to: toA }, insert: inserted.toString() });
  });

  // Collect strictly-folded spans AND expanded hidden header/footer wrapper
  // spans so pure insertions (typing, Enter, paste) cannot silently corrupt
  // hidden `<details>` / `<summary>` / `</details>` syntax or folded bodies if
  // a selection ever lands inside (e.g. carried over from Raw mode).
  const foldedSpans: SourceSpan[] = [];
  const wrapperInsertSpans: SourceSpan[] = [];
  const hiddenByFolded = new Set<number>();
  for (let idx = 0; idx < foldState.layouts.length; idx += 1) {
    const layout = foldState.layouts[idx]!;
    if (layout.block.parentIndex !== null && hiddenByFolded.has(layout.block.parentIndex)) {
      hiddenByFolded.add(idx);
      continue;
    }
    if (!isDetailsBlockOpen(foldState, layout.block)) {
      hiddenByFolded.add(idx);
      foldedSpans.push(layout.foldedAtomic);
    } else {
      if (layout.headerRange.to > layout.headerRange.from) {
        wrapperInsertSpans.push(layout.headerRange);
      }
      if (layout.footerRange.to > layout.footerRange.from) {
        wrapperInsertSpans.push(layout.footerRange);
      }
    }
  }

  const deletions = edits.map((e) => e.del).filter((d) => d.to > d.from);
  const isAtomicMove = tr.isUserEvent("move.character") || tr.isUserEvent("move.line");
  const emptySelection = isAtomicMove ? false : start.selection.ranges.every((r) => r.empty);
  const holes = deletions.length > 0
    ? detailsProtectedWrapperSpans(start, deletions, emptySelection)
    : [];

  // Reject boundary character transpositions (Ctrl-T) and line moves (Alt-Up/Down)
  // that would cross a hidden `<details>` wrapper or move lines into a folded body.
  if (isAtomicMove) {
    if (holes.length > 0) return [];
    const hiddenAtomicTargets = [...foldedSpans, ...wrapperInsertSpans];
    const crossesHidden =
      hiddenAtomicTargets.length > 0 &&
      edits.some((e) =>
        hiddenAtomicTargets.some(
          (s) =>
            (e.del.from > s.from && e.del.from < s.to) ||
            (e.del.to > s.from && e.del.to < s.to),
        ),
      );
    if (crossesHidden) return [];
    return null;
  }

  // `<details>` openers (both top-level and nested) and top-level `</details>`
  // closers must stay on their own block boundaries; if a pure insertion lands
  // right on an opener (e.g. offset 0 or a nested opener after collapsing it)
  // or right on a top-level `closeTagTo`, separate it with a newline so every
  // section stays recognized and folded/open as intended.
  const openBoundaries = new Set<number>();
  const topCloseBoundaries = new Set<number>();
  for (const layout of foldState.layouts) {
    openBoundaries.add(layout.block.openTagFrom);
    if (layout.block.from !== layout.block.openTagFrom) {
      openBoundaries.add(layout.block.from);
    }
    if (layout.block.depth === 0) {
      topCloseBoundaries.add(layout.block.closeTagTo);
      if (layout.footerRange.to > layout.block.closeTagTo) {
        topCloseBoundaries.add(layout.footerRange.to);
      }
      if (layout.foldedRange.to > layout.block.closeTagTo) {
        topCloseBoundaries.add(layout.foldedRange.to);
      }
    }
  }

  const isBlockedHiddenInsertion = (pos: number) =>
    foldedSpans.some((s) => pos > s.from && pos < s.to) ||
    (!openBoundaries.has(pos) &&
      !topCloseBoundaries.has(pos) &&
      wrapperInsertSpans.some((s) => pos > s.from && pos < s.to));

  const hasBoundaryInsertion = edits.some(
    (e) =>
      e.del.from === e.del.to &&
      e.insert.length > 0 &&
      ((openBoundaries.has(e.del.from) && !e.insert.endsWith("\n")) ||
        (topCloseBoundaries.has(e.del.from) && !e.insert.startsWith("\n"))),
  );

  const hasHiddenInsertion = edits.some(
    (e) => e.del.from === e.del.to && e.insert.length > 0 && isBlockedHiddenInsertion(e.del.from),
  );

  // Drag-and-drop (`move.drop`) carries both a source deletion and a target
  // insertion in one transaction; if the target lands in a folded/hidden span
  // or the source crosses a protected wrapper, cancel the entire drop atomically
  // so dragged prose is never silently deleted.
  if (tr.isUserEvent("move.drop") && (hasHiddenInsertion || holes.length > 0)) {
    return [];
  }

  // When a newline splits a single-line `<details>…</details>` body across lines
  // (e.g. Enter mid-body, list/task continuation, or multiline paste), ensure
  // `</details>` starts its own line in the resulting document so it stays valid.
  const closeSplits = new Set<number>();
  if (edits.some((e) => e.insert.includes("\n"))) {
    for (const layout of foldState.layouts) {
      const { block } = layout;
      if (layout.footerIsBlock || !isDetailsBlockOpen(foldState, block)) continue;
      if (
        !edits.some(
          (e) =>
            e.insert.includes("\n") &&
            e.del.from >= block.bodyFrom &&
            e.del.to <= block.bodyTo,
        )
      ) {
        continue;
      }
      const newOpenLine = tr.newDoc.lineAt(tr.changes.mapPos(block.openTagFrom, 1));
      const newClosePos = tr.changes.mapPos(block.closeTagFrom, 1);
      const newCloseLine = tr.newDoc.lineAt(newClosePos);
      if (
        newCloseLine.number > newOpenLine.number &&
        !onlyHorizontalSpace(tr.newDoc.sliceString(newCloseLine.from, newClosePos))
      ) {
        closeSplits.add(block.closeTagFrom);
      }
    }
  }

  if (
    holes.length === 0 &&
    !hasHiddenInsertion &&
    !hasBoundaryInsertion &&
    closeSplits.size === 0
  ) {
    return null;
  }

  interface RetainedEdit {
    from: number;
    to: number;
    insert: string;
    /** Caret offset relative to the mapped `from` after this edit (for boundary newlines). */
    caretOffset: number;
    /** Auxiliary structural newline (do not move caret to this edit). */
    auxiliary?: boolean;
  }
  const retained: RetainedEdit[] = [];
  const extraSpecs: ChangeSpec[] = [];
  let changedShape = false;
  let clippedEdit = false;

  for (const edit of edits) {
    if (edit.del.to === edit.del.from) {
      if (edit.insert) {
        if (isBlockedHiddenInsertion(edit.del.from)) {
          changedShape = true;
          clippedEdit = true;
          continue;
        }
        const needsLeadingNl =
          topCloseBoundaries.has(edit.del.from) && !edit.insert.startsWith("\n");
        const needsTrailingNl =
          openBoundaries.has(edit.del.from) && !edit.insert.endsWith("\n");
        const needsCloseSplit = closeSplits.delete(edit.del.from);
        if (needsLeadingNl || needsTrailingNl || needsCloseSplit) {
          changedShape = true;
          const prefix = needsLeadingNl ? "\n" : "";
          const suffix = needsTrailingNl || needsCloseSplit ? "\n" : "";
          if (needsLeadingNl) {
            extraSpecs.push({ from: tr.changes.mapPos(edit.del.from, -1), insert: "\n" });
          }
          if (needsTrailingNl || needsCloseSplit) {
            extraSpecs.push({ from: tr.changes.mapPos(edit.del.from, 1), insert: "\n" });
          }
          retained.push({
            from: edit.del.from,
            to: edit.del.to,
            insert: `${prefix}${edit.insert}${suffix}`,
            caretOffset: prefix.length + edit.insert.length,
          });
          continue;
        }
        retained.push({
          from: edit.del.from,
          to: edit.del.to,
          insert: edit.insert,
          caretOffset: edit.insert.length,
        });
      }
      continue;
    }
    const pieces = subtractSpans(edit.del, holes);
    if (
      pieces.length !== 1 ||
      pieces[0]!.from !== edit.del.from ||
      pieces[0]!.to !== edit.del.to
    ) {
      changedShape = true;
      clippedEdit = true;
    }
    if (pieces.length === 0) {
      // Deletion was entirely inside a protected wrapper (e.g. Backspace at
      // bodyStart, Delete at bodyEnd, or Cmd+Shift+Up over the header + typing):
      // drop both deletion and replacement so hidden tags are never corrupted.
      continue;
    }
    for (let p = 0; p < pieces.length; p += 1) {
      const piece = pieces[p]!;
      const insert = p === 0 ? edit.insert : "";
      const needsCloseSplit = p === pieces.length - 1 && closeSplits.delete(piece.to);
      if (needsCloseSplit) {
        changedShape = true;
        extraSpecs.push({ from: tr.changes.mapPos(piece.to, 1), insert: "\n" });
      }
      retained.push({
        from: piece.from,
        to: piece.to,
        insert: needsCloseSplit ? `${insert}\n` : insert,
        caretOffset: insert.length,
      });
    }
  }

  for (const splitPos of closeSplits) {
    changedShape = true;
    extraSpecs.push({ from: tr.changes.mapPos(splitPos, 1), insert: "\n" });
    retained.push({
      from: splitPos,
      to: splitPos,
      insert: "\n",
      caretOffset: 0,
      auxiliary: true,
    });
  }
  retained.sort((a, b) => a.from - b.from || a.to - b.to);

  if (!changedShape) return null;
  if (retained.length === 0) {
    return tr.effects.length > 0 ? { effects: tr.effects } : [];
  }

  const keptChanges: ChangeSpec[] = retained.map(({ from, to, insert }) => ({
    from,
    to,
    ...(insert ? { insert } : {}),
  }));
  const nextChanges = start.changes(keptChanges);
  let selection: EditorSelection;
  if (!clippedEdit && !tr.isUserEvent("move.drop")) {
    const baseSelection = tr.selection ?? start.selection.map(tr.changes);
    const extraChanges = ChangeSet.of(extraSpecs, tr.changes.newLength);
    selection = baseSelection.map(extraChanges, -1);
  } else if (start.selection.ranges.length === 1) {
    const firstInsert = retained.find((r) => !r.auxiliary && r.insert.length > 0);
    if (tr.isUserEvent("move.drop") && firstInsert) {
      const at = nextChanges.mapPos(firstInsert.from, -1);
      selection = EditorSelection.single(at, at + firstInsert.insert.length);
    } else if (firstInsert) {
      const at = nextChanges.mapPos(firstInsert.from, -1);
      selection = EditorSelection.single(at + firstInsert.caretOffset);
    } else {
      const firstPrimary = retained.find((r) => !r.auxiliary) ?? retained[0]!;
      selection = EditorSelection.single(nextChanges.mapPos(firstPrimary.from, 1));
    }
  } else {
    selection = EditorSelection.create(
      start.selection.ranges.map((range) => EditorSelection.cursor(nextChanges.mapPos(range.from, 1))),
      start.selection.mainIndex,
    );
  }
  return {
    changes: nextChanges,
    selection,
    effects: tr.effects,
    userEvent: tr.annotation(Transaction.userEvent),
    scrollIntoView: tr.scrollIntoView,
  };
}

const detailsEditGuard: Extension = EditorState.transactionFilter.of(
  (tr) => guardDetailsEdit(tr) ?? tr,
);

/** Consume empty-caret Backspace/Delete directly against a `<details>` header,
 *  footer, or folded block boundary so the caret stays put cleanly instead of
 *  jumping or deleting hidden wrapper tags. */
function guardBoundaryDelete(forward: boolean): Command {
  return (view) => {
    const { state } = view;
    if (state.readOnly || state.selection.ranges.length !== 1) return false;
    const main = state.selection.main;
    if (!main.empty) return false;
    const foldState = state.field(detailsFoldField, false);
    if (!foldState || foldState.layouts.length === 0) return false;

    const head = main.head;
    const hiddenByFoldedAncestor = new Set<number>();
    for (let idx = 0; idx < foldState.layouts.length; idx += 1) {
      const layout = foldState.layouts[idx]!;
      const { block } = layout;
      if (block.parentIndex !== null && hiddenByFoldedAncestor.has(block.parentIndex)) {
        hiddenByFoldedAncestor.add(idx);
        continue;
      }
      const open = isDetailsBlockOpen(foldState, block);
      if (!open) {
        hiddenByFoldedAncestor.add(idx);
        if (forward && head === layout.foldedAtomic.from && layout.foldedAtomic.to > head) {
          return true;
        }
        if (!forward && head === layout.foldedAtomic.to && layout.foldedAtomic.from < head) {
          return true;
        }
        continue;
      }
      if (!forward && head === layout.headerAtomic.to && layout.headerAtomic.from < head) {
        return true;
      }
      if (forward && head === layout.headerAtomic.from && layout.headerAtomic.to > head) {
        return true;
      }
      if (forward && head === layout.footerAtomic.from && layout.footerAtomic.to > head) {
        return true;
      }
      if (!forward && head === layout.footerAtomic.to && layout.footerAtomic.from < head) {
        return true;
      }
    }
    return false;
  };
}

const detailsDeleteKeymap: Extension = Prec.highest(
  keymap.of([
    { key: "Backspace", run: guardBoundaryDelete(false) },
    { mac: "Ctrl-h", run: guardBoundaryDelete(false) },
    { key: "Delete", run: guardBoundaryDelete(true) },
    { mac: "Ctrl-d", run: guardBoundaryDelete(true) },
  ]),
);

/** If the current selection rests strictly inside a hidden `<details>` wrapper
 *  or folded section (for example right after switching from Raw mode back to
 *  Visual mode), return a replacement selection at the nearest visible editable
 *  position, or `null` when the selection is already visible. */
export function relocateSelectionOutsideDetailsWrappers(
  state: EditorState,
): EditorSelection | null {
  const foldState = state.field(detailsFoldField, false);
  if (!foldState || foldState.layouts.length === 0) return null;

  const hiddenByFolded = new Set<number>();
  const hiddenSpans: Array<{ span: SourceSpan; target: number }> = [];
  for (let idx = 0; idx < foldState.layouts.length; idx += 1) {
    const layout = foldState.layouts[idx]!;
    const { block } = layout;
    if (block.parentIndex !== null && hiddenByFolded.has(block.parentIndex)) {
      hiddenByFolded.add(idx);
      continue;
    }
    if (!isDetailsBlockOpen(foldState, block)) {
      hiddenByFolded.add(idx);
      hiddenSpans.push({
        span: layout.foldedAtomic,
        target: visibleBoundaryOutside(state.doc.length, layout.foldedAtomic),
      });
    } else {
      const bodyStart = layout.bodyLines
        ? Math.max(block.bodyFrom, state.doc.line(layout.bodyLines.first).from)
        : visibleBoundaryOutside(state.doc.length, layout.headerRange);
      const bodyEnd = layout.bodyLines
        ? Math.min(block.bodyTo, state.doc.line(layout.bodyLines.last).to)
        : visibleBoundaryOutside(state.doc.length, layout.footerRange);
      if (layout.headerRange.to > layout.headerRange.from) {
        hiddenSpans.push({ span: layout.headerRange, target: bodyStart });
      }
      if (layout.footerRange.to > layout.footerRange.from) {
        hiddenSpans.push({ span: layout.footerRange, target: bodyEnd });
      }
    }
  }

  let changed = false;
  const ranges = state.selection.ranges.map((range) => {
    for (const { span, target } of hiddenSpans) {
      if (range.empty && range.head > span.from && range.head < span.to) {
        changed = true;
        return EditorSelection.cursor(target);
      }
      if (!range.empty && range.from > span.from && range.to < span.to) {
        changed = true;
        return EditorSelection.cursor(target);
      }
    }
    return range;
  });
  return changed ? EditorSelection.create(ranges, state.selection.mainIndex) : null;
}

/** Complete collapsible `<details>` / `<summary>` visual-mode extension. */
export const detailsFoldExtension: Extension = [
  detailsFoldField,
  detailsDeleteKeymap,
  detailsEditGuard,
];
