// ── Markdown live-preview ─────────────────────────────────────────────────────
// Makes the buffer LOOK rendered while staying plain text. Inline preview has two
// responsibilities, split into two ViewPlugins (each with its OWN RangeSetBuilder)
// because a mark and a replace over the SAME node range crash a single builder:
//
//   1. STYLE plugin  — Decoration.mark to size headings, embolden strong, etc.,
//      plus a line decoration giving blockquote lines a left rule.
//   2. HIDE plugin    — Decoration.replace (empty or widget) to hide Markdown
//      syntax markers (# , **, _, `, ~~, <u>, > , list bullets, resolved links,
//      images) ALWAYS in rich preview, so clicking or editing never explodes
//      markers or reflows paragraphs. Only a Setext underline (`===`/`---`)
//      reveals when the cursor is on the underline line itself, so typing `---`
//      under a paragraph never swallows it. Raw source mode (`</>`) removes all
//      preview layers cleanly.
//
// Tables and safe HTML blocks use a third component: a StateField provides block
// replacements (which ViewPlugins cannot). Tables expose focused cell inputs;
// the global source toggle removes every preview replacement deliberately.
//
// Both only walk `view.visibleRanges` and rebuild on doc / viewport / selection
// changes. CriticMarkup nodes are skipped entirely — criticMarkupView.ts owns
// those. Every builder receives ranges in increasing `from` order (syntaxTree's
// enter() is pre-order left-to-right, which already satisfies this for the marks;
// the hide plugin sorts defensively where mixed sources could interleave).

import { syntaxTree } from "@codemirror/language";
import { Decoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import type { DecorationSet, ViewUpdate } from "@codemirror/view";
import { RangeSetBuilder, StateField } from "@codemirror/state";
import type { EditorState, Extension, Range } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";

import {
  nextMarkdownTableCell,
  markdownTableCellRange,
  tablePreviewForNode,
  updateMarkdownTableCell,
} from "./markdownTable";
import type {
  MarkdownTableCellAddress,
  MarkdownTableModel,
  TableAlignment,
} from "./markdownTable";
import { appendRichBlocks, appendTableCell } from "./richMarkdown";
import { appendMath, findMathRanges } from "./math";
import { trimDetailsFromHtmlBlock } from "../lib/detailsBlocks";
import { detailsBlocksInState, detailsDepthAt } from "./detailsFold";
import { standaloneInsertionTokens } from "./standaloneInsertion";
import { assetStatus, imageFailureText } from "./imageFailure";
import {
  collectLinkDefinitions,
  decodeMarkdownDestination,
  linkMarkDecoration,
  modKeyHoverPlugin,
  openExternalLink,
  proseLinkHandler,
  resolveAutolinkNode,
  resolveLinkAtPos,
  resolveLinkNode,
  resolveUrlNode,
} from "./markdownLinks";
import { acceptedMarkdown, scanTokens } from "../lib/criticmarkup";
import { isComment } from "../lib/types";
import {
  taskInfoForListItem,
  taskInfoForMarker,
  taskInfoForTask,
  taskPrefixAtomicRanges,
  toggleTaskAt,
} from "./taskList";
import {
  atxHeaderMarkHideRange,
  bulletListMarkHideRange,
  imageDestinationUrlNode,
  quoteMarkHideRange,
  underlineSpansInRanges,
} from "./markdownHiddenRanges";
import type { UnderlineSpan } from "./markdownHiddenRanges";
import {
  markdownBlockPrefixAtomicRanges,
  markdownBlockPrefixKeymap,
  markdownWidgetAtomicRanges,
} from "./markdownEditing";
import { pendingFormatExtension } from "./formatting";
export {
  atxHeaderMarkHideRange,
  bulletListMarkHideRange,
  quoteMarkHideRange,
  underlineSpansInRanges,
};
export type { UnderlineSpan };

import {
  editableImageAtPos,
  editableLinkAtPos,
  editableMathAtPos,
} from "./inlineEditModels";
import type {
  EditableImage,
  EditableLink,
  EditableMath,
} from "./inlineEditModels";
import { at } from "../client/address";

export const TABLE_CELL_COMMENT_EVENT = "acm:table-cell-comment";
export const EDIT_LINK_EVENT = "acm:edit-link";
export const EDIT_MATH_EVENT = "acm:edit-math";
export const EDIT_IMAGE_EVENT = "acm:edit-image";

export interface InlineEditEventDetail<T> {
  target: T;
  anchor: { left: number; right: number; top: number; bottom: number };
}

export function tableCellReviewState(value: string, cellFrom: number): {
  markdown: string;
  comments: { from: number; author: string | null; body: string }[];
} {
  const comments = scanTokens(value)
    .filter(isComment)
    .map((comment) => ({
      from: cellFrom + comment.from,
      author: comment.author,
      body: comment.body,
    }));
  const accepted = acceptedMarkdown(value);
  return {
    markdown: accepted.ok ? accepted.markdown : value,
    comments,
  };
}

// CriticMarkup delimiter nodes we hide (like Markdown markers) so suggestions read
// as rendered prose: green inserted text, struck deletions, etc. — not raw `{++…++}`.
// Comment markup is NOT here: criticMarkupView.ts replaces the whole `{>>…<<}` with a
// 💬 bubble. Revealed on the active line for editing, same as Markdown markers.
const CM_DELIM_NODES = new Set<string>([
  "CMInsertOpen",
  "CMInsertClose",
  "CMDeleteOpen",
  "CMDeleteClose",
  // Highlight delimiters are now a single (nesting-aware) mark node — see
  // criticMarkupParser.ts. Hiding it covers clean, stacked, and ins/del-content
  // highlights uniformly (no more raw `{==`/`==}` leak).
  "CMHighlightMark",
  "CMSubOpen",
  "CMSubClose",
]);

/** Renders the substitution `~>` as a tidy arrow when the line isn't active. */
class SubArrowWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-md-sub-arrow";
    s.textContent = "→";
    return s;
  }
}
const subArrowDeco = Decoration.replace({ widget: new SubArrowWidget() });

/** Renders a real bullet in place of a `-`/`*`/`+` list marker (off the active line),
 *  so unordered lists read as lists, not flat paragraphs. */
class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-md-bullet";
    s.textContent = "•";
    return s;
  }
}
const bulletDeco = Decoration.replace({ widget: new BulletWidget() });

/** Renders a clickable GFM task checkbox in place of `- [ ] ` (or `[ ] ` for
 *  ordered tasks). Resolves its live offset via `view.posAtDOM` on click so
 *  edits above never stale its toggle position, and updates in-place via
 *  `updateDOM` so keyboard focus survives toggling. */
class TaskCheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly ordered: boolean,
  ) {
    super();
  }
  eq(other: TaskCheckboxWidget) {
    return other.checked === this.checked && other.ordered === this.ordered;
  }
  private syncDOM(wrap: HTMLElement, input: HTMLInputElement) {
    wrap.className = this.ordered
      ? "cm-md-task-box cm-md-task-box--ordered"
      : "cm-md-task-box";
    input.checked = this.checked;
    input.defaultChecked = this.checked;
    input.setAttribute(
      "aria-label",
      this.checked ? "Mark task incomplete" : "Mark task complete",
    );
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.setAttribute("contenteditable", "false");

    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "cm-md-task-checkbox";
    this.syncDOM(wrap, input);

    input.addEventListener("mousedown", (event) => {
      // Keep the editor caret and scroll position where they are when toggling.
      event.preventDefault();
      event.stopPropagation();
    });
    input.addEventListener("click", (event) => {
      event.stopPropagation();
      const pos = view.posAtDOM(wrap);
      if (!toggleTaskAt(view, pos)) {
        // Read-only or non-task: cancel the browser's pre-click toggle.
        event.preventDefault();
      }
    });

    wrap.appendChild(input);
    return wrap;
  }
  updateDOM(dom: HTMLElement) {
    const input = dom.querySelector<HTMLInputElement>("input.cm-md-task-checkbox");
    if (!input) return false;
    this.syncDOM(dom, input);
    return true;
  }
  ignoreEvent() {
    return true;
  }
}

/** Route Cmd/Ctrl-click on widgets inside links (`[![alt](img)](url)`, `[$x$](url)`)
 *  through the shared prose link resolver since widgets set `ignoreEvent() = true`. */
function handleModifiedWidgetLinkClick(
  event: MouseEvent,
  view: EditorView,
  widgetEl: HTMLElement,
): boolean {
  if (event.button !== 0 || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) {
    return false;
  }
  const pos = view.posAtDOM(widgetEl);
  const resolved = resolveLinkAtPos(view.state, pos);
  if (!resolved?.href) return false;
  event.preventDefault();
  event.stopPropagation();
  if (event.type === "click") openExternalLink(resolved.href);
  return true;
}

/** Renders an inline `![alt](url)` as the actual image ALWAYS in rich preview;
 *  hovering or clicking reveals a subtle `✎` edit chip (matching rendered tables)
 *  that opens a floating popover for alt text and path/URL with zero reflow.
 *  Relative urls are served doc-relative via /api/asset; a failed load swaps to
 *  a compact "missing" chip while keeping the `✎` edit button usable. */
class ImageWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly alt: string,
  ) {
    super();
  }
  eq(other: ImageWidget) {
    return other.url === this.url && other.alt === this.alt;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.className = "cm-md-image";
    wrap.setAttribute("contenteditable", "false");

    const media = document.createElement("span");
    media.className = "cm-md-image-media";
    const img = document.createElement("img");
    const src = /^(https?:|data:)/i.test(this.url)
      ? this.url
      : at(`/api/asset?path=${encodeURIComponent(this.url)}`);
    img.src = src;
    img.alt = this.alt;
    // Dragging a rendered image would put its /api/asset URL on the drag — a
    // re-drop would insert a broken duplicate ref (or navigate). Not a gesture.
    img.draggable = false;
    img.onerror = () => {
      media.textContent = imageFailureText(this.url, null);
      wrap.classList.add("cm-md-image-missing");
      // A refused path (403) is "blocked", not "missing" (#64).
      void assetStatus(src).then((answer) => {
        if (answer?.status === 403) {
          media.textContent = imageFailureText(this.url, 403, answer.body);
        }
      });
    };
    media.appendChild(img);
    wrap.appendChild(media);

    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "cm-md-image-edit";
    edit.setAttribute("aria-label", `Edit image${this.alt ? `: ${this.alt}` : ""}`);
    edit.title = "Edit image alt text or path";
    edit.textContent = "✎";

    const openPopover = () => {
      const pos = view.posAtDOM(wrap);
      const target = editableImageAtPos(view.state, pos);
      if (!target) return;
      const rect = wrap.getBoundingClientRect();
      wrap.dispatchEvent(
        new CustomEvent<InlineEditEventDetail<EditableImage>>(EDIT_IMAGE_EVENT, {
          bubbles: true,
          detail: {
            target,
            anchor: {
              left: rect.left,
              right: rect.right,
              top: rect.top,
              bottom: rect.bottom,
            },
          },
        }),
      );
    };

    edit.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    edit.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      openPopover();
    });

    media.addEventListener("mousedown", (event) => {
      handleModifiedWidgetLinkClick(event, view, wrap);
    });
    media.addEventListener("click", (event) => {
      if (handleModifiedWidgetLinkClick(event, view, wrap)) return;
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      // Goes on to App, which selects the image or opens its thread (see imageComment.ts).
      event.preventDefault();
      for (const prev of view.dom.querySelectorAll(".cm-md-image--selected")) {
        if (prev !== wrap) prev.classList.remove("cm-md-image--selected");
      }
      wrap.classList.add("cm-md-image--selected");
      edit.focus({ preventScroll: true });
    });

    wrap.appendChild(edit);
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

class MathWidget extends WidgetType {
  constructor(
    readonly latex: string,
    readonly display: boolean,
    readonly detailsDepth = 0,
  ) {
    super();
  }
  eq(other: MathWidget) {
    return (
      other.latex === this.latex &&
      other.display === this.display &&
      other.detailsDepth === this.detailsDepth
    );
  }
  toDOM(view: EditorView) {
    const wrap: HTMLElement = document.createElement(this.display ? "div" : "span");
    wrap.className =
      this.display && this.detailsDepth > 0
        ? "cm-math-widget cm-md-details-inner-block"
        : "cm-math-widget";
    if (this.display && this.detailsDepth > 0) {
      wrap.dataset.detailsDepth = String(this.detailsDepth);
    }
    wrap.setAttribute("contenteditable", "false");
    wrap.setAttribute("role", "button");
    wrap.setAttribute("tabindex", "0");
    wrap.setAttribute("aria-label", this.display ? "Edit display math" : "Edit inline math");
    wrap.title = "Click to edit LaTeX";
    if (!appendMath(wrap, this.latex, this.display)) wrap.textContent = this.latex;

    const openPopover = () => {
      const pos = view.posAtDOM(wrap);
      const target = editableMathAtPos(view.state, pos);
      if (!target) return;
      const rect = wrap.getBoundingClientRect();
      wrap.dispatchEvent(
        new CustomEvent<InlineEditEventDetail<EditableMath>>(EDIT_MATH_EVENT, {
          bubbles: true,
          detail: {
            target,
            anchor: {
              left: rect.left,
              right: rect.right,
              top: rect.top,
              bottom: rect.bottom,
            },
          },
        }),
      );
    };

    wrap.addEventListener("mousedown", (event) => {
      if (handleModifiedWidgetLinkClick(event, view, wrap)) return;
      if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        event.preventDefault();
      }
    });
    wrap.addEventListener("click", (event) => {
      if (handleModifiedWidgetLinkClick(event, view, wrap)) return;
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      openPopover();
    });
    wrap.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        openPopover();
      }
    });
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

function tableCellKey(address: MarkdownTableCellAddress): string {
  return `${address.section}:${address.row}:${address.column}`;
}

export function renderedTableCellSelector(
  tableFrom: number,
  address: MarkdownTableCellAddress,
): string {
  return `[data-table-from="${tableFrom}"] [data-table-cell="${tableCellKey(address)}"]`;
}

function focusRenderedTableCell(
  view: EditorView,
  tableFrom: number,
  address: MarkdownTableCellAddress | null,
  boundaryAnchor: number | null = null,
) {
  if (!address && boundaryAnchor === null) return;
  setTimeout(() => {
    if (address) {
      const cell = view.dom.querySelector<HTMLElement>(
        renderedTableCellSelector(tableFrom, address),
      );
      if (cell) {
        (cell.querySelector<HTMLElement>(".cm-md-table-edit") ?? cell).focus();
        return;
      }
    }
    if (boundaryAnchor === null) return;
    const anchor = Math.max(0, Math.min(boundaryAnchor, view.state.doc.length));
    view.dispatch({ selection: { anchor }, scrollIntoView: true });
    view.focus();
  }, 0);
}

/** Renders a parsed GFM table as an interactive block. A focused cell reveals
 * its Markdown in a native input; committing replaces the complete table in one
 * aligned CodeMirror transaction, so undo restores the exact previous source. */
class TableWidget extends WidgetType {
  constructor(
    readonly model: MarkdownTableModel,
    readonly detailsDepth = 0,
  ) {
    super();
  }
  eq(other: TableWidget) {
    return (
      other.model.from === this.model.from &&
      other.model.source === this.model.source &&
      other.detailsDepth === this.detailsDepth
    );
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className =
      this.detailsDepth > 0 ? "cm-md-table-wrap cm-md-details-inner-block" : "cm-md-table-wrap";
    if (this.detailsDepth > 0) wrap.dataset.detailsDepth = String(this.detailsDepth);
    wrap.dataset.tableFrom = String(this.model.from);
    wrap.setAttribute("contenteditable", "false");

    const table = document.createElement("table");
    table.className = "cm-md-table";
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    this.model.header.forEach((value, index) => {
      headRow.appendChild(
        tableCell(view, this.model, "th", value, this.model.alignments[index], {
          section: "header",
          row: 0,
          column: index,
        }, markdownTableCellRange(this.model, { section: "header", row: 0, column: index })),
      );
    });
    head.appendChild(headRow);
    table.appendChild(head);

    if (this.model.rows.length > 0) {
      const body = document.createElement("tbody");
      for (const [rowIndex, row] of this.model.rows.entries()) {
        const rowElement = document.createElement("tr");
        row.forEach((value, index) => {
          rowElement.appendChild(
            tableCell(view, this.model, "td", value, this.model.alignments[index], {
              section: "body",
              row: rowIndex,
              column: index,
            }, markdownTableCellRange(this.model, { section: "body", row: rowIndex, column: index })),
          );
        });
        body.appendChild(rowElement);
      }
      table.appendChild(body);
    }
    wrap.appendChild(table);

    return wrap;
  }
}

class HtmlBlockWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly detailsDepth = 0,
  ) {
    super();
  }
  eq(other: HtmlBlockWidget) {
    return other.source === this.source && other.detailsDepth === this.detailsDepth;
  }
  toDOM() {
    const wrap = document.createElement("div");
    wrap.className =
      this.detailsDepth > 0 ? "cm-md-html-block cm-md-details-inner-block" : "cm-md-html-block";
    if (this.detailsDepth > 0) wrap.dataset.detailsDepth = String(this.detailsDepth);
    wrap.setAttribute("contenteditable", "false");
    appendRichBlocks(wrap, this.source);
    return wrap;
  }
}

class CodeBlockWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly detailsDepth = 0,
    readonly literalCode = false,
  ) {
    super();
  }
  eq(other: CodeBlockWidget) {
    return (
      other.source === this.source &&
      other.detailsDepth === this.detailsDepth &&
      other.literalCode === this.literalCode
    );
  }
  toDOM() {
    const wrap = document.createElement("div");
    wrap.className =
      this.detailsDepth > 0 ? "cm-md-code-block cm-md-details-inner-block" : "cm-md-code-block";
    if (this.detailsDepth > 0) wrap.dataset.detailsDepth = String(this.detailsDepth);
    wrap.setAttribute("contenteditable", "false");
    if (this.literalCode) {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = this.source;
      pre.append(code);
      wrap.append(pre);
    } else {
      appendRichBlocks(wrap, this.source);
    }
    return wrap;
  }
}

function tableCell(
  view: EditorView,
  model: MarkdownTableModel,
  tag: "th" | "td",
  value: string,
  alignment: TableAlignment | undefined,
  address: MarkdownTableCellAddress,
  sourceRange: { from: number; to: number } | null,
): HTMLTableCellElement {
  const cell = document.createElement(tag);
  const renderRich = () => {
    cell.replaceChildren();
    const review = tableCellReviewState(value, sourceRange?.from ?? model.from);
    const content = document.createElement("span");
    content.className = "cm-md-table-cell-content";
    appendTableCell(content, review.markdown);
    cell.appendChild(content);

    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "cm-md-table-action cm-md-table-edit";
    edit.setAttribute("aria-label", `Edit table cell: ${review.markdown || "empty"}`);
    edit.title = "Edit this table cell";
    edit.textContent = "✎";
    edit.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      activate();
    });
    cell.appendChild(edit);

    if (review.comments.length > 0) {
      cell.classList.add("cm-md-table-cell-commented");
      for (const comment of review.comments) {
        const marker = document.createElement("button");
        marker.type = "button";
        marker.className = "cm-md-table-action cm-md-table-comment-marker";
        marker.dataset.commentFrom = String(comment.from);
        marker.setAttribute("aria-label", `Open comment by ${comment.author ?? "anonymous"}`);
        marker.title = comment.body;
        marker.textContent = "●";
        cell.appendChild(marker);
      }
    } else if (sourceRange && sourceRange.to > sourceRange.from && value.trim()) {
      const add = document.createElement("button");
      add.type = "button";
      add.className = "cm-md-table-action cm-md-table-comment-add";
      add.setAttribute("aria-label", `Comment on table cell: ${value}`);
      add.title = "Comment on this table cell";
      add.textContent = "+";
      add.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        cell.dispatchEvent(
          new CustomEvent(TABLE_CELL_COMMENT_EVENT, {
            bubbles: true,
            detail: sourceRange,
          }),
        );
      });
      cell.appendChild(add);
    }
  };
  renderRich();
  if (alignment) cell.style.textAlign = alignment;
  cell.dataset.tableCell = tableCellKey(address);
  cell.title = "Click to edit; Cmd/Ctrl-click a link to open it";

  const activate = (selection: { start: number; end: number } | null = null) => {
    if (cell.querySelector("input")) return;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "cm-md-table-cell-input";
    input.value = value;
    input.setAttribute("aria-label", "Table cell Markdown");
    cell.replaceChildren(input);
    let finished = false;

    const finish = (
      next: MarkdownTableCellAddress | null = null,
      boundary: "before" | "after" | null = null,
    ) => {
      if (finished) return;
      finished = true;
      const replacement = updateMarkdownTableCell(model, address, input.value);
      if (replacement === null || replacement === model.source) {
        renderRich();
        focusRenderedTableCell(
          view,
          model.from,
          next,
          boundary === "before" ? model.from : boundary === "after" ? model.to : null,
        );
        return;
      }
      const anchor = boundary === "before" ? model.from : model.from + replacement.length;
      view.dispatch({
        changes: { from: model.from, to: model.to, insert: replacement },
        selection: { anchor },
        scrollIntoView: true,
      });
      focusRenderedTableCell(
        view,
        model.from,
        next,
        boundary === null ? null : anchor,
      );
    };

    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        finished = true;
        renderRich();
        cell.querySelector<HTMLElement>(".cm-md-table-edit")?.focus();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        finish(address);
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        const direction = event.shiftKey ? -1 : 1;
        const next = nextMarkdownTableCell(model, address, direction);
        finish(next, next ? null : direction < 0 ? "before" : "after");
      }
    });
    input.addEventListener("blur", () => finish());
    input.focus();
    if (selection) {
      input.setSelectionRange(selection.start, selection.end);
      requestAnimationFrame(() => {
        if (!input.isConnected) return;
        input.setSelectionRange(selection.start, selection.end);
        input.scrollLeft = 0;
      });
    } else input.select();
  };

  cell.addEventListener("click", (event) => {
    if ((event.target as HTMLElement | null)?.closest?.(".cm-md-table-action")) return;
    const targetLink = (event.target as HTMLElement | null)?.closest?.("a") ?? null;
    const action = tableCellPointerAction(
      Boolean(targetLink),
      event.metaKey || event.ctrlKey,
    );
    if (action === "follow-link") return;
    event.preventDefault();
    activate(tableCellLinkSelection(value, targetLink?.textContent ?? null));
  });
  return cell;
}

export function tableCellPointerAction(
  targetIsLink: boolean,
  modified: boolean,
): "edit" | "follow-link" {
  return targetIsLink && modified ? "follow-link" : "edit";
}

export function tableCellLinkSelection(
  value: string,
  linkText: string | null,
): { start: number; end: number } | null {
  if (!linkText) return null;
  const marker = `[${linkText}]`;
  const markerStart = value.indexOf(marker);
  if (markerStart < 0) return null;
  return { start: markerStart + 1, end: markerStart + 1 + linkText.length };
}

// Marks that, when present as a node's child, denote raw markdown syntax we hide.
// NB: ListMark, LinkMark, and URL are NOT here — ListMark renders a bullet, and
// Link/Autolink hide their own syntax only when resolved to a real link so plain
// bracketed notes like `[run C]` keep their literal brackets.
const HIDDEN_MARK_NODES = new Set<string>([
  "HeaderMark",
  "EmphasisMark",
  "CodeMark",
  "StrikethroughMark",
  "QuoteMark",
  // NB: fenced-code nodes (CodeInfo/CodeText/CodeMark fences) are intentionally
  // NOT hidden — hiding CodeText would make code blocks vanish. Inline code keeps
  // its backticks hidden via CodeMark above.
]);

// Container nodes whose presence we style with a mark class.
function isSetextHeading(name: string | null): boolean {
  return name === "SetextHeading1" || name === "SetextHeading2";
}

export function headingPreviewClass(name: string, underlineActive: boolean): string | null {
  // A Setext heading stays visually rendered while editing its title line (no
  // reflow jump), but stays raw while the cursor is on its underline line so
  // typing `---` directly below a paragraph never silently swallows that prose.
  if (underlineActive && isSetextHeading(name)) return null;
  switch (name) {
    case "ATXHeading1":
    case "SetextHeading1":
      return "cm-md-h1";
    case "ATXHeading2":
    case "SetextHeading2":
      return "cm-md-h2";
    case "ATXHeading3":
      return "cm-md-h3";
    case "ATXHeading4":
      return "cm-md-h4";
    case "ATXHeading5":
      return "cm-md-h5";
    case "ATXHeading6":
      return "cm-md-h6";
    default:
      return null;
  }
}

/** Whether a heading marker should be hidden in rich preview. Kept separate from
 *  the DOM decoration builder so Setext underline safety has a direct regression
 *  contract: ATX markers hide always, while a Setext underline (`===`/`---`)
 *  reveals only while the cursor is on that underline line. */
export function shouldHideHeadingMark(
  parentName: string | null,
  underlineActive: boolean,
): boolean {
  return !(underlineActive && isSetextHeading(parentName));
}

function inlineMarkClass(name: string): string | null {
  switch (name) {
    case "StrongEmphasis":
      return "cm-md-strong";
    case "Emphasis":
      return "cm-md-em";
    case "InlineCode":
      return "cm-md-code";
    case "Strikethrough":
      return "cm-md-strike";
    case "Blockquote":
      return "cm-md-quote";
    // ListItem text stays normal colour — the bullet (rendered in buildHide) carries
    // the "this is a list" signal, not a muted body.
    default:
      return null;
  }
}

/** Matched non-empty `<u>`…`</u>` pairs in the blocks the viewport touches. */
export function underlineSpans(view: EditorView): UnderlineSpan[] {
  return underlineSpansInRanges(view.state, view.visibleRanges);
}

/** True when the editor is focused AND a selection range touches the line
 *  containing [from,to). Used solely for Setext underline lines (`===`/`---`). */
function selectionOnRange(view: EditorView, from: number, to: number): boolean {
  if (!view.hasFocus) return false;
  const startLine = view.state.doc.lineAt(from);
  const endLine = view.state.doc.lineAt(to);
  for (const r of view.state.selection.ranges) {
    if (r.to >= startLine.from && r.from <= endLine.to) return true;
  }
  return false;
}

function setextUnderlineActive(view: EditorView, headingNode: SyntaxNode): boolean {
  const mark = headingNode.getChild("HeaderMark");
  return mark ? selectionOnRange(view, mark.from, mark.to) : false;
}

function hasSetextInVisibleRanges(view: EditorView): boolean {
  let found = false;
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter(node) {
        if (found) return false;
        if (isSetextHeading(node.name)) {
          found = true;
          return false;
        }
        return;
      },
    });
    if (found) return true;
  }
  return false;
}

const hiddenMark = Decoration.replace({});

/** Emit single-line hidden replace ranges across `[from, to)` without ever
 *  replacing a line break — ViewPlugin decorations that cross a newline throw
 *  in CodeMirror 6 (e.g. a multiline `[label](url\n "title")` destination). */
function pushHiddenWithoutLineBreaks(
  doc: EditorState["doc"],
  from: number,
  to: number,
  ranges: Range<Decoration>[],
): void {
  let pos = from;
  while (pos < to) {
    const line = doc.lineAt(pos);
    const end = Math.min(to, line.to);
    if (end > pos) ranges.push(hiddenMark.range(pos, end));
    if (end >= to) break;
    pos = line.to + 1;
  }
}

export function previewStyleNeedsRebuild(change: {
  docChanged: boolean;
  viewportChanged: boolean;
  selectionSet: boolean;
  focusChanged: boolean;
  treeChanged: boolean;
  hasVisibleSetext?: boolean;
}): boolean {
  if (change.docChanged || change.viewportChanged || change.treeChanged) return true;
  const hasSetext = change.hasVisibleSetext ?? true;
  return hasSetext && (change.selectionSet || change.focusChanged);
}

const underlineMark = Decoration.mark({ class: "cm-md-underline" });
const taskDoneMark = Decoration.mark({ class: "cm-md-task-done" });

// ── STYLE plugin ──────────────────────────────────────────────────────────────
export function buildStyle(view: EditorView): DecorationSet {
  // Collect ranges then sort by (from, startSide) so the builder never receives
  // out-of-order input — heading marks and inline marks can interleave.
  const ranges: Range<Decoration>[] = [];
  const standaloneInsertions = standaloneInsertionTokens(view.state);
  const linkDefs = collectLinkDefinitions(view.state);
  const seenLinks = new Set<number>();
  const seenTasks = new Set<number>();
  const quoteLineClass = Decoration.line({ class: "cm-md-quote-line" });

  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from: vFrom,
      to: vTo,
      enter: (node) => {
        const name = node.name;
        if (
          standaloneInsertions.some(
            (insertion) => insertion.from <= node.from && node.to <= insertion.to,
          )
        ) {
          return false;
        }
        // CriticMarkup's own view colours its spans; Markdown inside a highlight,
        // insertion or deletion still gets its inline style (an anchored code
        // span stays code, #85). A comment body parses as one opaque node.
        // Inactive tables are one block widget; active tables deliberately stay
        // raw, without nested preview styling obscuring the editable source.
        if (name === "Table" || name === "FencedCode" || name === "CodeBlock") return false;

        const hClass = headingPreviewClass(
          name,
          isSetextHeading(name) ? setextUnderlineActive(view, node.node) : false,
        );
        if (hClass) {
          ranges.push(Decoration.mark({ class: hClass }).range(node.from, node.to));
          return;
        }
        if (name === "Link") {
          if (!seenLinks.has(node.from)) {
            seenLinks.add(node.from);
            const resolved = resolveLinkNode(view.state, node.node, linkDefs);
            if (resolved && resolved.to > resolved.from) {
              ranges.push(linkMarkDecoration(resolved).range(resolved.from, resolved.to));
            }
          }
          return;
        }
        if (name === "Autolink") {
          if (!seenLinks.has(node.from)) {
            seenLinks.add(node.from);
            const resolved = resolveAutolinkNode(view.state, node.node, linkDefs);
            if (resolved && resolved.to > resolved.from) {
              ranges.push(linkMarkDecoration(resolved).range(resolved.from, resolved.to));
            }
          }
          return false;
        }
        if (name === "URL") {
          if (!seenLinks.has(node.from)) {
            seenLinks.add(node.from);
            const resolved = resolveUrlNode(view.state, node.node, linkDefs);
            if (resolved && resolved.to > resolved.from) {
              ranges.push(linkMarkDecoration(resolved).range(resolved.from, resolved.to));
            }
          }
          return false;
        }
        const iClass = inlineMarkClass(name);
        if (iClass && node.to > node.from) {
          ranges.push(Decoration.mark({ class: iClass }).range(node.from, node.to));
        }
        if (name === "Task" && !seenTasks.has(node.from)) {
          seenTasks.add(node.from);
          const info = taskInfoForTask(view.state.doc, node.node);
          if (info && info.checked && node.to > info.replaceTo) {
            ranges.push(taskDoneMark.range(info.replaceTo, node.to));
          }
          return;
        }
        if (name === "Blockquote") {
          // Apply a left-rule line decoration to each line the quote spans.
          let pos = node.from;
          while (pos <= node.to) {
            const line = view.state.doc.lineAt(pos);
            ranges.push(quoteLineClass.range(line.from));
            if (line.to + 1 > node.to) break;
            pos = line.to + 1;
          }
        }
      },
    });
  }

  for (const span of underlineSpans(view)) {
    if (span.close.from > span.open.to) {
      ranges.push(underlineMark.range(span.open.to, span.close.from));
    }
  }

  ranges.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide);
  const builder = new RangeSetBuilder<Decoration>();
  for (const r of ranges) builder.add(r.from, r.to, r.value);
  return builder.finish();
}

const styleViewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    hasVisibleSetext: boolean;
    constructor(view: EditorView) {
      this.decorations = buildStyle(view);
      this.hasVisibleSetext = hasSetextInVisibleRanges(view);
    }
    update(u: ViewUpdate) {
      // syntaxTree check: the parse is async on large docs — rebuild when the
      // tree extends, or styling freezes at the first-paint parse boundary.
      if (
        previewStyleNeedsRebuild({
          docChanged: u.docChanged,
          viewportChanged: u.viewportChanged,
          selectionSet: u.selectionSet,
          focusChanged: u.focusChanged,
          treeChanged: syntaxTree(u.state) !== syntaxTree(u.startState),
          hasVisibleSetext: this.hasVisibleSetext,
        })
      ) {
        this.decorations = buildStyle(u.view);
        this.hasVisibleSetext = hasSetextInVisibleRanges(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

// ── HIDE plugin ─────────────────────────────────────────────────────────────
export function buildHide(view: EditorView): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const standaloneInsertions = standaloneInsertionTokens(view.state);
  const linkDefs = collectLinkDefinitions(view.state);
  const seenLinks = new Set<number>();
  const seenTasks = new Set<number>();

  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from: vFrom,
      to: vTo,
      enter: (node) => {
        const name = node.name;
        if (
          standaloneInsertions.some(
            (insertion) => insertion.from <= node.from && node.to <= insertion.to,
          )
        ) {
          return false;
        }
        // CriticMarkup stays rendered ALWAYS — its delimiters never reveal on the
        // active line (you interact via the dot/✓/✗ controls, not the raw braces),
        // so clicking a line keeps the WYSIWYG view. Comment markup is replaced
        // wholesale by criticMarkupView; here we just hide suggestion/highlight
        // delimiters and render the substitution `~>` as →.
        if (name === "CMComment") return false;
        if (name === "CMSubArrow") {
          ranges.push(subArrowDeco.range(node.from, node.to));
          return false;
        }
        if (CM_DELIM_NODES.has(name)) {
          if (node.from !== node.to) ranges.push(hiddenMark.range(node.from, node.to));
          return false;
        }
        if (name.startsWith("CM")) return; // container node — descend to its delimiters

        // Table rendering lives in a StateField because block replacements may
        // not be supplied by a ViewPlugin. Never emit nested hide ranges: when
        // active, every cell and delimiter must remain raw and editable.
        if (name === "Table" || name === "FencedCode" || name === "CodeBlock") return false;
        // Reference definitions (`[ref]: url`) stay visibly raw — never hide `:`.
        if (name === "LinkReference") return false;

        // Real links hide their brackets and destination/label ALWAYS in rich
        // preview; unresolved bracketed text like `[run C]` keeps its brackets.
        if (name === "Link") {
          if (!seenLinks.has(node.from)) {
            seenLinks.add(node.from);
            if (resolveLinkNode(view.state, node.node, linkDefs)) {
              const marks = node.node.getChildren("LinkMark");
              if (marks.length >= 2) {
                if (marks[0].from !== marks[0].to) {
                  ranges.push(hiddenMark.range(marks[0].from, marks[0].to));
                }
                if (marks[1].from < node.to) {
                  pushHiddenWithoutLineBreaks(view.state.doc, marks[1].from, node.to, ranges);
                }
              }
            }
          }
          return;
        }

        // Valid autolinks (`<https://…>`) hide their `<` and `>` ALWAYS.
        if (name === "Autolink") {
          if (!seenLinks.has(node.from)) {
            seenLinks.add(node.from);
            if (resolveAutolinkNode(view.state, node.node, linkDefs)) {
              for (const mark of node.node.getChildren("LinkMark")) {
                if (mark.from !== mark.to) ranges.push(hiddenMark.range(mark.from, mark.to));
              }
            }
          }
          return false;
        }

        // Images: replace the whole `![alt](url)` with the rendered image ALWAYS.
        // `return false` throughout — the node's LinkMark/URL children must not
        // ALSO emit hide ranges under (or instead of) the replacement.
        // Reference-style images (no inline URL child) stay raw.
        if (name === "Image") {
          const urlNode = imageDestinationUrlNode(view.state.doc, node.node);
          if (!urlNode) return false;
          const rawUrl = view.state.doc.sliceString(urlNode.from, urlNode.to).trim();
          const unwrapped =
            rawUrl.startsWith("<") && rawUrl.endsWith(">") ? rawUrl.slice(1, -1) : rawUrl;
          const url = decodeMarkdownDestination(unwrapped);
          const marks = node.node.getChildren("LinkMark");
          const alt =
            marks.length >= 2
              ? view.state.doc.sliceString(marks[0].to, marks[1].from)
              : /^!\[([^\]]*)\]/.exec(view.state.doc.sliceString(node.from, node.to))?.[1] ?? "";
          ranges.push(
            Decoration.replace({ widget: new ImageWidget(url, alt) }).range(node.from, node.to),
          );
          return false;
        }

        // List markers: render a bullet for unordered (- , * , + ); leave ordered (1.)
        // visible. Always visual in rich preview. Skip task items — TaskMarker
        // replaces the unordered marker + checkbox together.
        if (name === "ListMark") {
          const range = bulletListMarkHideRange(view.state.doc, node.node);
          if (range) ranges.push(bulletDeco.range(range.from, range.to));
          return;
        }

        // GFM task checkboxes stay rendered and clickable even on the active line
        // (consistent with CriticMarkup and tables; raw syntax stays in Raw mode).
        if (name === "TaskMarker") {
          const info = taskInfoForMarker(view.state.doc, node.node);
          if (info && info.replaceTo > info.replaceFrom && !seenTasks.has(info.replaceFrom)) {
            seenTasks.add(info.replaceFrom);
            ranges.push(
              Decoration.replace({
                widget: new TaskCheckboxWidget(info.checked, info.ordered),
              }).range(info.replaceFrom, info.replaceTo),
            );
          }
          return false;
        }

        if (!HIDDEN_MARK_NODES.has(name)) return;
        if (node.from === node.to) return;
        if (name === "HeaderMark") {
          const parent = node.node.parent;
          if (isSetextHeading(parent?.name ?? null)) {
            if (!shouldHideHeadingMark(parent?.name ?? null, selectionOnRange(view, node.from, node.to))) {
              return;
            }
            ranges.push(hiddenMark.range(node.from, node.to));
            return;
          }
          const range = atxHeaderMarkHideRange(view.state.doc, parent, node.node);
          if (range) ranges.push(hiddenMark.range(range.from, range.to));
          return;
        }
        if (name === "QuoteMark") {
          const range = quoteMarkHideRange(view.state.doc, node.node);
          if (range) ranges.push(hiddenMark.range(range.from, range.to));
          return;
        }
        ranges.push(hiddenMark.range(node.from, node.to));
      },
    });
  }

  // Underline tags stay hidden ALWAYS (non-empty pairs only).
  for (const span of underlineSpans(view)) {
    ranges.push(hiddenMark.range(span.open.from, span.open.to));
    ranges.push(hiddenMark.range(span.close.from, span.close.to));
  }

  ranges.sort((a, b) => a.from - b.from);
  const builder = new RangeSetBuilder<Decoration>();
  for (const r of ranges) builder.add(r.from, r.to, r.value);
  return builder.finish();
}

const hideViewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    hasVisibleSetext: boolean;
    constructor(view: EditorView) {
      this.decorations = buildHide(view);
      this.hasVisibleSetext = hasSetextInVisibleRanges(view);
    }
    update(u: ViewUpdate) {
      if (
        previewStyleNeedsRebuild({
          docChanged: u.docChanged,
          viewportChanged: u.viewportChanged,
          selectionSet: u.selectionSet,
          focusChanged: u.focusChanged,
          treeChanged: syntaxTree(u.state) !== syntaxTree(u.startState),
          hasVisibleSetext: this.hasVisibleSetext,
        })
      ) {
        this.decorations = buildHide(u.view);
        this.hasVisibleSetext = hasSetextInVisibleRanges(u.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
    // Replace decorations that hide content must be provided as decorations the
    // view treats specially; supplying via the plugin's `decorations` is fine for
    // replace marks (they participate in the standard decoration set).
  },
);

export function buildMathPreview(state: EditorState): DecorationSet {
  const source = state.doc.toString();
  const tableRanges: { from: number; to: number }[] = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === "Table") {
        tableRanges.push({ from: node.from, to: node.to });
        return false;
      }
      return;
    },
  });
  const standaloneInsertions = standaloneInsertionTokens(state);
  const ranges = findMathRanges(source)
    .filter(
      (math) =>
        !tableRanges.some((range) => range.from <= math.from && math.to <= range.to) &&
        !standaloneInsertions.some(
          (insertion) => insertion.from <= math.from && math.to <= insertion.to,
        ),
    )
    .map((math) =>
      Decoration.replace({
        widget: new MathWidget(
          math.latex,
          math.display,
          math.display ? detailsDepthAt(state, math.from) : 0,
        ),
        block: math.display,
        inclusive: false,
      }).range(math.from, math.to),
    );

  ranges.sort((a, b) => a.from - b.from);
  const builder = new RangeSetBuilder<Decoration>();
  for (const range of ranges) builder.add(range.from, range.to, range.value);
  return builder.finish();
}

const mathPreviewField = StateField.define<DecorationSet>({
  create: buildMathPreview,
  update(value, transaction) {
    if (
      transaction.docChanged ||
      syntaxTree(transaction.state) !== syntaxTree(transaction.startState)
    ) {
      return buildMathPreview(transaction.state);
    }
    return value;
  },
  provide: (field) => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.from(field, (decorations) => () => decorations),
  ],
});

function buildBlockPreviews(state: EditorState): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const detailsBlocks = detailsBlocksInState(state);
  syntaxTree(state).iterate({
    enter(node) {
      if (
        (node.name === "FencedCode" || node.name === "CodeBlock") &&
        node.node.parent?.name === "Document"
      ) {
        const isIndented = node.name === "CodeBlock";
        let payload: string;
        if (isIndented) {
          const codeTexts = node.node.getChildren("CodeText");
          payload =
            codeTexts.length > 0
              ? codeTexts.map((c) => state.doc.sliceString(c.from, c.to)).join("")
              : state.doc.sliceString(node.from, node.to);
        } else {
          payload = state.doc.sliceString(node.from, node.to);
        }
        ranges.push(
          Decoration.replace({
            widget: new CodeBlockWidget(payload, detailsDepthAt(state, node.from), isIndented),
            block: true,
            inclusive: false,
          }).range(node.from, node.to),
        );
        return false;
      }
      if (node.name === "HTMLBlock" && node.node.parent?.name === "Document") {
        const htmlSpan = trimDetailsFromHtmlBlock(
          state.doc.toString(),
          node.from,
          node.to,
          detailsBlocks,
        );
        if (!htmlSpan) {
          return false;
        }
        ranges.push(
          Decoration.replace({
            widget: new HtmlBlockWidget(
              state.doc.sliceString(htmlSpan.from, htmlSpan.to),
              detailsDepthAt(state, htmlSpan.from),
            ),
            block: true,
            inclusive: false,
          }).range(htmlSpan.from, htmlSpan.to),
        );
        return false;
      }
      if (node.name === "Table") {
        const model = tablePreviewForNode(state.doc, node.node);
        if (model) {
          ranges.push(
            Decoration.replace({
              widget: new TableWidget(model, detailsDepthAt(state, node.from)),
              block: true,
              inclusive: false,
            }).range(node.from, node.to),
          );
        }
        return false;
      }
      return;
    },
  });

  ranges.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide);
  const builder = new RangeSetBuilder<Decoration>();
  for (const range of ranges) builder.add(range.from, range.to, range.value);
  return builder.finish();
}

const blockPreviewField = StateField.define<DecorationSet>({
  create: buildBlockPreviews,
  update(value, transaction) {
    if (
      transaction.docChanged ||
      syntaxTree(transaction.state) !== syntaxTree(transaction.startState)
    ) {
      return buildBlockPreviews(transaction.state);
    }
    return value;
  },
  provide: (field) => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.from(field, (decorations) => () => decorations),
  ],
});

const IGNORED_PROSE_LINK_HOST =
  "a, .cm-md-table-wrap, .cm-md-html-block, .cm-md-code-block, .cm-md-details-folded, .cm-md-details-header, .cm-md-details-footer, .cm-md-details-inline-header, .cm-crit-comment, .cm-crit-block";

/** Plain click on a rendered prose link leaves cursor placement inside the link
 *  text untouched AND emits EDIT_LINK_EVENT so the floating Link popover opens.
 *  Cmd/Ctrl-click stays owned by proseLinkHandler (opens URL directly). */
const proseLinkPopoverHandler: Extension = EditorView.domEventHandlers({
  click(event, view) {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey
    ) {
      return false;
    }
    const rawTarget = event.target as Node | null;
    const el =
      rawTarget instanceof Element ? rawTarget : rawTarget?.parentElement ?? null;
    if (!el || el.closest(IGNORED_PROSE_LINK_HOST)) return false;
    const linkEl = el.closest(".cm-md-link");
    if (!linkEl) return false;
    if (!view.state.selection.main.empty) return false;

    const coordsPos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    const target =
      (coordsPos != null ? editableLinkAtPos(view.state, coordsPos) : null) ??
      editableLinkAtPos(view.state, view.posAtDOM(linkEl));
    if (!target) return false;

    const rect = linkEl.getBoundingClientRect();
    view.dom.dispatchEvent(
      new CustomEvent<InlineEditEventDetail<EditableLink>>(EDIT_LINK_EVENT, {
        bubbles: true,
        detail: {
          target,
          anchor: {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
          },
        },
      }),
    );
    return false;
  },
});

/** Clear selected image ring when clicking elsewhere in the editor. */
const clearImageSelectionHandler: Extension = EditorView.domEventHandlers({
  mousedown(event, view) {
    const rawTarget = event.target as Node | null;
    const el =
      rawTarget instanceof Element ? rawTarget : rawTarget?.parentElement ?? null;
    if (el?.closest(".cm-md-image")) return false;
    for (const selected of view.dom.querySelectorAll(".cm-md-image--selected")) {
      selected.classList.remove("cm-md-image--selected");
    }
    return false;
  },
});

/** The live-preview extension: inline styling/hiding, prose link navigation, and block previews. */
export const markdownPreview: Extension = [
  styleViewPlugin,
  hideViewPlugin,
  taskPrefixAtomicRanges,
  markdownBlockPrefixAtomicRanges,
  markdownWidgetAtomicRanges,
  markdownBlockPrefixKeymap,
  pendingFormatExtension,
  proseLinkHandler(),
  proseLinkPopoverHandler,
  clearImageSelectionHandler,
  modKeyHoverPlugin,
  mathPreviewField,
  blockPreviewField,
];
