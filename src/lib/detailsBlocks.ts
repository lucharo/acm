// ── Collapsible <details> / <summary> block scanner ───────────────────────────
// Pure, zero-DOM parser shared by the visual editor fold layer (detailsFold.ts),
// rich block rendering (richMarkdown.ts), and print layout (printDocument.ts).
// Handles standard GFM multi-block <details>, compact multi-line / single-line
// forms, `<details open>`, missing `<summary>`, adjacent siblings, and nested
// `<details>` while skipping fenced/indented/inline code, HTML comments,
// CriticMarkup comments, and inline prose occurrences.

import type { Tree } from "@lezer/common";
import { GFM, parser as baseMarkdownParser } from "@lezer/markdown";
import type { MarkdownConfig } from "@lezer/markdown";

export interface SourceSpan {
  from: number;
  to: number;
}

export interface DetailsSummarySpan {
  openFrom: number;
  openTo: number;
  closeFrom: number;
  closeTo: number;
  /** Raw source inside `<summary>…</summary>`. */
  text: string;
}

export interface DetailsBlock {
  /** Start of the `<details>` block (start of opening line when only horizontal
   *  whitespace precedes `<details>`, else `openTagFrom`). */
  from: number;
  /** End of the closing `</details>` tag. */
  to: number;
  openTagFrom: number;
  openTagTo: number;
  closeTagFrom: number;
  closeTagTo: number;
  /** True when the opening `<details>` carries the HTML boolean `open` attribute. */
  defaultOpen: boolean;
  /** First direct `<summary>…</summary>` child, if present before any body text. */
  summary: DetailsSummarySpan | null;
  /** End of the header markup (`summary.closeTo` when present, else `openTagTo`). */
  headerTo: number;
  /** Start of the editable body content (immediately after `headerTo`). */
  bodyFrom: number;
  /** End of the editable body content (`closeTagFrom`). */
  bodyTo: number;
  /** True when `<details>` and `</details>` lie on the same document line. */
  singleLine: boolean;
  /** Nesting depth among matched `<details>` blocks (0 = top-level). */
  depth: number;
  /** Index of the immediately enclosing matched block in the returned array, or null. */
  parentIndex: number | null;
}

export interface FindDetailsOptions {
  /** Pre-parsed Lezer tree (e.g. `syntaxTree(state)` in CodeMirror) to avoid
   *  re-parsing and to include CriticMarkup `CMComment` nodes automatically. */
  tree?: Tree;
  /** Additional opaque ranges to skip (e.g. standalone CriticMarkup insertions). */
  skipRanges?: readonly SourceSpan[];
}

const TREE_SKIP_NODES = new Set([
  "FencedCode",
  "CodeBlock",
  "InlineCode",
  "CommentBlock",
  "Comment",
  "CMComment",
  "Escape",
]);

/** Enclosing Markdown containers whose inner `<details>` tags stay owned by
 *  their container rather than splitting out as top-level `<details>` blocks. */
const ENCLOSING_CONTAINER_NODES = new Set([
  "Blockquote",
  "BulletList",
  "OrderedList",
]);

const DETAILS_OPEN_RE = /^<details(?=\s|>)((?:\s+(?:[^>"'/]|"[^"]*"|'[^']*'|\/(?!>))*)?)\s*>/i;
const DETAILS_CLOSE_RE = /^<\/details\s*>/i;
const SUMMARY_OPEN_RE = /^<summary(?=\s|>)(?:\s+(?:[^>"'/]|"[^"]*"|'[^']*'|\/(?!>))*)?\s*>/i;
const SUMMARY_CLOSE_RE = /^<\/summary\s*>/i;
const DETAILS_OPEN_START_RE = /^<details(?=\s|>|$)/i;
const DETAILS_CLOSE_START_RE = /^<\/details(?=\s|>|$)/i;
const SUMMARY_OPEN_START_RE = /^<summary(?=\s|>|$)/i;
const SUMMARY_CLOSE_START_RE = /^<\/summary(?=\s|>|$)/i;
const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g;
const RAW_LITERAL_HTML_RE =
  /<(code|pre|script|style|textarea)(?=\s|>)(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?<\/\1\s*>/yi;

function mergeSpans(spans: readonly SourceSpan[]): SourceSpan[] {
  if (spans.length === 0) return [];
  const sorted = spans
    .filter((s) => s.to > s.from)
    .sort((a, b) => a.from - b.from || b.to - a.to);
  const merged: SourceSpan[] = [];
  for (const span of sorted) {
    const prev = merged.at(-1);
    if (prev && span.from <= prev.to) prev.to = Math.max(prev.to, span.to);
    else merged.push({ from: span.from, to: span.to });
  }
  return merged;
}

function findContainingSpan(pos: number, spans: readonly SourceSpan[]): SourceSpan | null {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const span = spans[mid]!;
    if (pos < span.from) hi = mid - 1;
    else if (pos >= span.to) lo = mid + 1;
    else return span;
  }
  return null;
}

function hasBooleanOpenAttribute(attrText: string): boolean {
  ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_RE.exec(attrText)) !== null) {
    if (match[1]!.toLowerCase() === "open") return true;
  }
  return false;
}

function lineStartOf(source: string, pos: number): number {
  const nl = source.lastIndexOf("\n", pos - 1);
  return nl < 0 ? 0 : nl + 1;
}

/** Check whether text following a top-level `</details>` permits it to close
 *  its block: either only horizontal whitespace remains on the closing line, or
 *  a complete sibling `<details…>` / `</details>` tag (including multiline
 *  `<details\n open>`) begins immediately after optional horizontal whitespace. */
function isValidTopLevelDetailsCloseTrailing(source: string, closeTagTo: number): boolean {
  const lineEnd = lineEndOf(source, closeTagTo);
  const trailing = source.slice(closeTagTo, lineEnd);
  if (onlyHorizontalSpace(trailing)) return true;
  const ws = /^[ \t]*/.exec(trailing)?.[0].length ?? 0;
  const ahead = source.slice(closeTagTo + ws);
  return DETAILS_OPEN_RE.test(ahead) || DETAILS_CLOSE_RE.test(ahead);
}

function lineEndOf(source: string, pos: number): number {
  const nl = source.indexOf("\n", pos);
  const end = nl < 0 ? source.length : nl;
  return end > pos && source[end - 1] === "\r" ? end - 1 : end;
}

function onlyHorizontalSpace(text: string): boolean {
  return /^[ \t]*\r?$/.test(text);
}

/** Collect CriticMarkup `{>>…<<}` comment spans outside already-skipped ranges
 *  for pure-string callers that did not pass a CriticMarkup-aware syntax tree,
 *  respecting backslash escapes and backtick code spans inside opaque blocks. */
function collectCriticCommentSpans(
  source: string,
  baseSkips: readonly SourceSpan[],
): SourceSpan[] {
  const out: SourceSpan[] = [];
  let i = 0;
  while (i < source.length) {
    const skip = findContainingSpan(i, baseSkips);
    if (skip) {
      i = skip.to;
      continue;
    }
    const ch = source[i]!;
    if (ch === "\\" && i + 1 < source.length && source[i + 1] !== "\n" && source[i + 1] !== "\r") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (source[i + run] === "`") run += 1;
      const close = findMatchingBackticks(source, i + run, run);
      if (close > 0) {
        i = close;
        continue;
      }
      i += run;
      continue;
    }
    if (ch === "<") {
      const tagEnd = skipHtmlTagEnd(source, i);
      if (tagEnd > i) {
        i = tagEnd;
        continue;
      }
    }
    if (ch === "{" && source.slice(i, i + 3) === "{>>") {
      const close = source.indexOf("<<}", i + 3);
      if (close < 0) break;
      out.push({ from: i, to: close + 3 });
      i = close + 3;
      continue;
    }
    i += 1;
  }
  return out;
}

interface SkipAnalysis {
  /** Opaque spans (code, comments, raw literal HTML) skipped for both openers and closers. */
  opaque: SourceSpan[];
  /** Enclosing HTML / Markdown containers whose inner `<details>` openers stay owned by the container. */
  containers: SourceSpan[];
}

function collectSkipSpans(source: string, options?: FindDetailsOptions): SkipAnalysis {
  const tree = options?.tree ?? getFallbackDetailsParser().parse(source);
  const opaqueRaw: SourceSpan[] = [];
  const containersRaw: SourceSpan[] = [];
  tree.iterate({
    enter(node) {
      if (TREE_SKIP_NODES.has(node.name)) {
        opaqueRaw.push({ from: node.from, to: node.to });
        return false;
      }
      if (ENCLOSING_CONTAINER_NODES.has(node.name)) {
        containersRaw.push({ from: node.from, to: node.to });
        return;
      }
      if (node.name === "HTMLTag") {
        const raw = source.slice(node.from, node.to);
        if (
          !DETAILS_OPEN_RE.test(raw) &&
          !SUMMARY_OPEN_RE.test(raw) &&
          !SUMMARY_CLOSE_RE.test(raw) &&
          !DETAILS_CLOSE_RE.test(raw)
        ) {
          opaqueRaw.push({ from: node.from, to: node.to });
          return false;
        }
      }
      if (node.name === "HTMLBlock") {
        const head = source.slice(node.from, node.to).trimStart();
        if (
          !DETAILS_OPEN_RE.test(head) &&
          !SUMMARY_OPEN_RE.test(head) &&
          !DETAILS_CLOSE_RE.test(head)
        ) {
          containersRaw.push({ from: node.from, to: node.to });
        }
      }
      return;
    },
  });
  if (options?.skipRanges) {
    for (const span of options.skipRanges) {
      if (span.to > span.from) opaqueRaw.push({ from: span.from, to: span.to });
    }
  }
  const treeAndCallerSkips = mergeSpans(opaqueRaw);
  const extraSkips: SourceSpan[] = [];

  // Collect raw literal HTML (`<pre>`, `<code>`, `<script>`, `<style>`,
  // `<textarea>`) and HTML comments (`<!--…-->`) outside already-skipped tree
  // ranges, while respecting backslash escapes and backtick code spans (e.g.
  // inside opaque `<summary>` HTMLBlocks which emit no Escape/InlineCode nodes).
  let scanPos = 0;
  while (scanPos < source.length) {
    const inside = findContainingSpan(scanPos, treeAndCallerSkips);
    if (inside) {
      scanPos = inside.to;
      continue;
    }
    const ch = source[scanPos]!;
    if (ch === "\\" && scanPos + 1 < source.length && source[scanPos + 1] !== "\n" && source[scanPos + 1] !== "\r") {
      scanPos += 2;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (source[scanPos + run] === "`") run += 1;
      const close = findMatchingBackticks(source, scanPos + run, run);
      if (close > 0) {
        scanPos = close;
        continue;
      }
      scanPos += run;
      continue;
    }
    if (ch === "<") {
      if (source.slice(scanPos, scanPos + 4) === "<!--") {
        const end = source.indexOf("-->", scanPos + 4);
        if (end < 0) {
          scanPos += 4;
          continue;
        }
        extraSkips.push({ from: scanPos, to: end + 3 });
        scanPos = end + 3;
        continue;
      }
      RAW_LITERAL_HTML_RE.lastIndex = scanPos;
      const rawMatch = RAW_LITERAL_HTML_RE.exec(source);
      if (rawMatch) {
        extraSkips.push({ from: scanPos, to: scanPos + rawMatch[0].length });
        scanPos += rawMatch[0].length;
        continue;
      }
      // Skip complete HTML tags (including quoted attributes such as
      // `data-note="<!--"`) so comment openers inside attribute values never
      // mask real closing tags ahead of a later comment.
      const tagEnd = skipHtmlTagEnd(source, scanPos);
      if (tagEnd > scanPos) {
        scanPos = tagEnd;
        continue;
      }
    }
    scanPos += 1;
  }

  const baseMerged = extraSkips.length > 0 ? mergeSpans([...treeAndCallerSkips, ...extraSkips]) : treeAndCallerSkips;
  const containers = mergeSpans(containersRaw);
  // If caller did not pass a CriticMarkup-aware tree, also skip `{>>…<<}`.
  if (!options?.tree) {
    const cm = collectCriticCommentSpans(source, baseMerged);
    if (cm.length > 0) return { opaque: mergeSpans([...baseMerged, ...cm]), containers };
  }
  return { opaque: baseMerged, containers };
}

/** Find closing run of `tickCount` backticks matching a CommonMark inline code
 *  span starting at `afterOpen`, stopping at blank lines so stray backticks
 *  cannot swallow half a document. */
function findMatchingBackticks(source: string, afterOpen: number, tickCount: number): number {
  let i = afterOpen;
  while (i < source.length) {
    if (
      source[i] === "\n" &&
      (source[i + 1] === "\n" || (source[i + 1] === "\r" && source[i + 2] === "\n"))
    ) {
      return -1;
    }
    if (source[i] === "`") {
      let run = 0;
      while (source[i + run] === "`") run += 1;
      if (run === tickCount) return i + run;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

interface OpenFrame {
  from: number;
  openTagFrom: number;
  openTagTo: number;
  defaultOpen: boolean;
  summary: DetailsSummarySpan | null;
  pendingSummary: { openFrom: number; openTo: number } | null;
  /** Count of mid-prose `<details>` tags seen inside this frame that were
   *  ignored as inline HTML so their matching `</details>` do not close it. */
  ignoredInlineOpens: number;
}

/** Find all balanced `<details>…</details>` blocks in `source`, sorted by
 *  `openTagFrom` (outer blocks precede their nested children). */
export function findDetailsBlocks(
  source: string,
  options?: FindDetailsOptions,
): DetailsBlock[] {
  if (!/<details\b/i.test(source)) return [];

  const { opaque: skips, containers } = collectSkipSpans(source, options);
  const stack: OpenFrame[] = [];
  /** Enclosing-container spans for `<details>` openers we skipped so their
   *  matching `</details>` inside the same container never closes an outer block. */
  const ignoredOpenContainers: SourceSpan[] = [];
  const matched: Omit<DetailsBlock, "depth" | "parentIndex">[] = [];
  let lastCloseEnd = -1;

  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;

    // Fast-skip opaque regions (code blocks, HTML comments, CriticMarkup comments).
    const skip = findContainingSpan(i, skips);
    if (skip) {
      i = skip.to;
      continue;
    }

    // Expire any skipped-opener container records we have already moved past.
    while (ignoredOpenContainers.length > 0 && ignoredOpenContainers.at(-1)!.to <= i) {
      ignoredOpenContainers.pop();
    }

    // Respect backslash escapes, inline backtick code spans, HTML comments, and
    // CriticMarkup comments even inside opaque HTMLBlocks (such as `<summary>`)
    // or plain-text fallback parses.
    if (ch === "\\" && i + 1 < source.length && source[i + 1] !== "\n" && source[i + 1] !== "\r") {
      i += 2;
      continue;
    }

    if (ch === "{") {
      if (source.slice(i, i + 3) === "{>>") {
        const end = source.indexOf("<<}", i + 3);
        if (end >= 0) {
          i = end + 3;
          continue;
        }
      }
      i += 1;
      continue;
    }

    if (ch === "`") {
      let run = 0;
      while (source[i + run] === "`") run += 1;
      const close = findMatchingBackticks(source, i + run, run);
      if (close > 0) {
        i = close;
        continue;
      }
      i += run;
      continue;
    }

    if (ch !== "<") {
      i += 1;
      continue;
    }

    if (source.slice(i, i + 4) === "<!--") {
      const end = source.indexOf("-->", i + 4);
      if (end >= 0) {
        i = end + 3;
        continue;
      }
    }

    const tail = source.slice(i);

    // 1. Opening `<details ...>`
    if (tail.length >= 9 && (tail[1] === "d" || tail[1] === "D")) {
      const openMatch = DETAILS_OPEN_RE.exec(tail);
      if (openMatch) {
        const container = findContainingSpan(i, containers);
        if (container) {
          ignoredOpenContainers.push(container);
          i += openMatch[0].length;
          continue;
        }
        const lineStart = lineStartOf(source, i);
        const prefix = source.slice(lineStart, i);
        const atLineStart = onlyHorizontalSpace(prefix);
        const afterSiblingClose =
          lastCloseEnd >= 0 &&
          lastCloseEnd >= lineStart &&
          onlyHorizontalSpace(source.slice(lastCloseEnd, i));
        const topFrame = stack[stack.length - 1];
        const topHeaderEnd = topFrame
          ? topFrame.summary
            ? topFrame.summary.closeTo
            : topFrame.openTagTo
          : -1;
        const afterParentHeader =
          topFrame !== undefined &&
          topFrame.ignoredInlineOpens === 0 &&
          topHeaderEnd >= lineStart &&
          onlyHorizontalSpace(source.slice(topHeaderEnd, i));
        // `<details>` is a CommonMark Type 6 block tag: it must start its line,
        // directly follow a matched sibling `</details>` on the same line, or
        // directly follow its enclosing parent's header tag — never mid-line
        // after arbitrary prose (`Text <details>…</details>`).
        if (atLineStart || afterSiblingClose || afterParentHeader) {
          const openTagFrom = i;
          const openTagTo = i + openMatch[0].length;
          stack.push({
            from: atLineStart ? lineStart : openTagFrom,
            openTagFrom,
            openTagTo,
            defaultOpen: hasBooleanOpenAttribute(openMatch[1] ?? ""),
            summary: null,
            pendingSummary: null,
            ignoredInlineOpens: 0,
          });
          i = openTagTo;
          continue;
        }
        if (topFrame) {
          topFrame.ignoredInlineOpens += 1;
          i += openMatch[0].length;
          continue;
        }
      }
    }

    // 2. Closing `</details>`
    if (tail.length >= 10 && tail[1] === "/" && (tail[2] === "d" || tail[2] === "D")) {
      const closeMatch = DETAILS_CLOSE_RE.exec(tail);
      if (closeMatch) {
        const closeTagFrom = i;
        const closeTagTo = i + closeMatch[0].length;
        if (ignoredOpenContainers.length > 0) {
          ignoredOpenContainers.pop();
          i = closeTagTo;
          continue;
        }
        if (stack.length > 0 && stack[stack.length - 1]!.ignoredInlineOpens > 0) {
          stack[stack.length - 1]!.ignoredInlineOpens -= 1;
          i = closeTagTo;
          continue;
        }
        if (stack.length > 0) {
          const validTopClose =
            stack.length > 1 || isValidTopLevelDetailsCloseTrailing(source, closeTagTo);
          if (validTopClose) {
            const frame = stack.pop()!;
            const headerTo = frame.summary ? frame.summary.closeTo : frame.openTagTo;
            const singleLine = !source.slice(frame.openTagFrom, closeTagTo).includes("\n");
            matched.push({
              from: frame.from,
              to: closeTagTo,
              openTagFrom: frame.openTagFrom,
              openTagTo: frame.openTagTo,
              closeTagFrom,
              closeTagTo,
              defaultOpen: frame.defaultOpen,
              summary: frame.summary,
              headerTo,
              bodyFrom: headerTo,
              bodyTo: closeTagFrom,
              singleLine,
            });
            lastCloseEnd = closeTagTo;
            i = closeTagTo;
            continue;
          }
        }
      }
    }

    // 3. Direct `<summary>` child of the innermost open `<details>`
    if (stack.length > 0 && tail.length >= 9 && (tail[1] === "s" || tail[1] === "S")) {
      const top = stack[stack.length - 1]!;
      if (top.ignoredInlineOpens === 0 && !top.summary && !top.pendingSummary) {
        const sumOpen = SUMMARY_OPEN_RE.exec(tail);
        if (sumOpen) {
          // Only bind `<summary>` when nothing but whitespace precedes it inside
          // this `<details>` (the HTML first-child disclosure label).
          if (/^\s*$/.test(source.slice(top.openTagTo, i))) {
            top.pendingSummary = { openFrom: i, openTo: i + sumOpen[0].length };
            i += sumOpen[0].length;
            continue;
          }
        }
      }
    }

    // 4. Closing `</summary>` for the active pending `<summary>`
    if (stack.length > 0 && tail.length >= 10 && tail[1] === "/" && (tail[2] === "s" || tail[2] === "S")) {
      const top = stack[stack.length - 1]!;
      if (top.pendingSummary) {
        const sumClose = SUMMARY_CLOSE_RE.exec(tail);
        if (sumClose) {
          const closeFrom = i;
          const closeTo = i + sumClose[0].length;
          top.summary = {
            openFrom: top.pendingSummary.openFrom,
            openTo: top.pendingSummary.openTo,
            closeFrom,
            closeTo,
            text: source.slice(top.pendingSummary.openTo, closeFrom),
          };
          top.pendingSummary = null;
          i = closeTo;
          continue;
        }
      }
    }

    // Skip complete non-details/non-summary HTML tags (including quoted
    // attributes like `<img alt="<details>">` or `<div title="</details>">`).
    const nonDetailsTagEnd = skipHtmlTagEnd(source, i);
    if (nonDetailsTagEnd > i) {
      i = nonDetailsTagEnd;
      continue;
    }

    i += 1;
  }

  if (matched.length === 0) return [];

  matched.sort((a, b) => a.openTagFrom - b.openTagFrom || b.to - a.to);

  // Recompute nesting depth and parentIndex strictly among matched blocks so an
  // unclosed outer `<details>` never skews a matched inner block's depth.
  const blocks: DetailsBlock[] = [];
  const activeParents: number[] = [];
  for (const item of matched) {
    while (activeParents.length > 0 && blocks[activeParents[activeParents.length - 1]!]!.to <= item.openTagFrom) {
      activeParents.pop();
    }
    const parentIndex = activeParents.length > 0 ? activeParents[activeParents.length - 1]! : null;
    const depth = activeParents.length;
    const idx = blocks.length;
    blocks.push({ ...item, depth, parentIndex });
    activeParents.push(idx);
  }
  return blocks;
}

/** Given a top-level `HTMLBlock` `[from, to)`, return the non-details body sub-span
 *  that should still render as an `HtmlBlockWidget`, or `null` if the entire node is
 *  owned by `<details>` markup. When an inner HTML block (e.g. `<table>…</table>`)
 *  ends on the line right before `</details>` without a blank line, Lezer's
 *  `HTMLBlock` absorbs that closing line; trimming at `closeTagFrom` preserves the
 *  inner HTML widget without colliding with the `</details>` footer decoration. */
export function trimDetailsFromHtmlBlock(
  source: string,
  from: number,
  to: number,
  blocks: readonly DetailsBlock[],
): SourceSpan | null {
  let start = from;
  let end = to;

  for (const block of blocks) {
    // Compact single `HTMLBlock` enclosing the entire `<details>` block.
    if (start <= block.openTagFrom && block.closeTagTo <= end) return null;
    // Overlaps `<details>…<summary>…</summary>` header.
    if (start < block.headerTo && block.openTagFrom < end) return null;
    // Overlaps `</details>` footer: keep any preceding body HTML lines before `closeTagFrom`.
    if (start < block.closeTagTo && block.closeTagFrom < end) {
      if (block.closeTagFrom <= start) return null;
      end = Math.min(end, block.closeTagFrom);
    }
  }

  // Strip trailing whitespace / line break separating the body HTML from `</details>`.
  if (end < to) {
    while (end > start && (source[end - 1] === "\n" || source[end - 1] === "\r" || source[end - 1] === " " || source[end - 1] === "\t")) {
      end -= 1;
    }
    if (end <= start) return null;
  }

  return { from: start, to: end };
}

/** True when a top-level `HTMLBlock` `[from, to)` belongs entirely to `<details>` markup
 *  (header, footer, or a compact block enclosing `<details>`) and must not be
 *  turned into a read-only `HtmlBlockWidget`. */
export function htmlBlockOwnedByDetails(
  from: number,
  to: number,
  blocks: readonly DetailsBlock[],
): boolean {
  for (const block of blocks) {
    // Overlaps `<details>…<summary>…</summary>` header
    if (from < block.headerTo && block.openTagFrom < to) return true;
    // Overlaps `</details>` footer
    if (from < block.closeTagTo && block.closeTagFrom < to) return true;
    // Compact single `HTMLBlock` enclosing the entire `<details>` block
    if (from <= block.openTagFrom && block.closeTagTo <= to) return true;
  }
  return false;
}

/** Number of matched `<details>` blocks whose body contains `pos`. */
export function detailsNestingDepthAt(
  pos: number,
  blocks: readonly DetailsBlock[],
): number {
  let depth = 0;
  for (const block of blocks) {
    if (pos >= block.bodyFrom && pos <= block.bodyTo) depth += 1;
  }
  return depth;
}

/** Display label for a `<details>` block: trimmed `<summary>` text, or `"Details"`. */
export function detailsSummaryLabel(block: DetailsBlock): string {
  const raw = block.summary?.text.replace(/\s+/g, " ").trim() ?? "";
  return raw || "Details";
}

// ── Lezer Markdown block extension for compact <details> bodies ───────────────
// CommonMark Type 6 HTML blocks treat `<details>` without a following blank line
// as one opaque `HTMLBlock` through `</details>`, hiding Markdown emphasis, task
// checkboxes, links, math, and CriticMarkup inside compact `<details>` blocks.
// Splitting only the `<details>`, `<summary>…</summary>`, and `</details>` tags
// into individual `HTMLBlock` leaves lets Lezer's normal Markdown, GFM, and
// CriticMarkup parsers run on compact bodies with exact document offsets while
// preserving raw source bytes verbatim.

/** If `text` at `from` begins a complete HTML open/close tag (`<tag …>` or `</tag>`),
 *  return the offset just past its closing `>`, respecting quoted attribute
 *  values (`"…"` / `'…'`). Returns `-1` when `from` does not start a valid tag. */
function skipHtmlTagEnd(text: string, from: number): number {
  if (text[from] !== "<") return -1;
  let i = from + 1;
  if (text[i] === "/") i += 1;
  if (i >= text.length || !/[a-zA-Z]/.test(text[i]!)) return -1;
  i += 1;
  while (i < text.length && /[a-zA-Z0-9:-]/.test(text[i]!)) i += 1;
  if (i < text.length && !/[\s/>]/.test(text[i]!)) return -1;
  let quote = "";
  while (i < text.length) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i + 1;
    } else if (ch === "<") {
      return -1;
    }
    i += 1;
  }
  return -1;
}

/** Find the closing `</details>` matching the current `<details>` frame on `text`,
 *  skipping escaped tags, inline code, CriticMarkup/HTML comments, non-details
 *  HTML tags, and balanced inline `<details>…</details>` pairs in prose. */
function findBalancedDetailsClose(
  text: string,
  from: number,
): { index: number; length: number } | null {
  let i = from;
  let inlineDepth = 0;
  while (i < text.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === "{" && text.slice(i, i + 3) === "{>>") {
      const end = text.indexOf("<<}", i + 3);
      if (end >= 0) {
        i = end + 3;
        continue;
      }
    }
    if (text[i] === "`") {
      let run = 0;
      while (text[i + run] === "`") run += 1;
      const close = findMatchingBackticks(text, i + run, run);
      if (close > 0) {
        i = close;
        continue;
      }
      i += run;
      continue;
    }
    if (text[i] === "<") {
      if (text.slice(i, i + 4) === "<!--") {
        const end = text.indexOf("-->", i + 4);
        if (end >= 0) {
          i = end + 3;
          continue;
        }
      }
      RAW_LITERAL_HTML_RE.lastIndex = i;
      const rawHtml = RAW_LITERAL_HTML_RE.exec(text);
      if (rawHtml) {
        i += rawHtml[0].length;
        continue;
      }
      const slice = text.slice(i);
      const openM = DETAILS_OPEN_RE.exec(slice);
      if (openM) {
        inlineDepth += 1;
        i += openM[0].length;
        continue;
      }
      const closeM = DETAILS_CLOSE_RE.exec(slice);
      if (closeM) {
        if (inlineDepth === 0) return { index: i, length: closeM[0].length };
        inlineDepth -= 1;
        i += closeM[0].length;
        continue;
      }
      const tagEnd = skipHtmlTagEnd(text, i);
      if (tagEnd > i) {
        i = tagEnd;
        continue;
      }
    }
    i += 1;
  }
  return null;
}

/** Scan a single line starting at `from` inside an open `<summary>`, skipping
 *  escapes, inline code, CriticMarkup/HTML comments, and non-details HTML tags.
 *  Returns `"summaryClose"` on a single-line closing `</summary>`,
 *  `"summaryCloseStart"` when a multiline `</summary\n>` begins on this line, or
 *  `"stop"` when an unclosed `<summary>` runs into an enclosing `</details>` or
 *  a leading structural `<details>` / `<summary>` opener. */
function findSummaryBoundaryInLine(
  text: string,
  from: number,
): { kind: "summaryClose" | "summaryCloseStart" | "stop"; index: number; length: number } | null {
  let i = from;
  while (i < text.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === "{" && text.slice(i, i + 3) === "{>>") {
      const end = text.indexOf("<<}", i + 3);
      if (end >= 0) {
        i = end + 3;
        continue;
      }
    }
    if (text[i] === "`") {
      let run = 0;
      while (text[i + run] === "`") run += 1;
      const close = findMatchingBackticks(text, i + run, run);
      if (close > 0) {
        i = close;
        continue;
      }
      i += run;
      continue;
    }
    if (text[i] === "<") {
      if (text.slice(i, i + 4) === "<!--") {
        const end = text.indexOf("-->", i + 4);
        if (end >= 0) {
          i = end + 3;
          continue;
        }
      }
      RAW_LITERAL_HTML_RE.lastIndex = i;
      const rawHtml = RAW_LITERAL_HTML_RE.exec(text);
      if (rawHtml) {
        i += rawHtml[0].length;
        continue;
      }
      const slice = text.slice(i);
      const sumClose = SUMMARY_CLOSE_RE.exec(slice);
      if (sumClose) {
        return { kind: "summaryClose", index: i, length: sumClose[0].length };
      }
      if (
        SUMMARY_CLOSE_START_RE.test(slice) &&
        onlyHorizontalSpace(slice.slice("</summary".length))
      ) {
        return { kind: "summaryCloseStart", index: i, length: slice.length };
      }
      const atLeading = onlyHorizontalSpace(text.slice(from, i));
      const detailsClose = DETAILS_CLOSE_RE.exec(slice);
      if (detailsClose) {
        const after = slice.slice(detailsClose[0].length);
        if (
          atLeading ||
          onlyHorizontalSpace(after) ||
          DETAILS_OPEN_RE.test(after.trimStart()) ||
          DETAILS_CLOSE_RE.test(after.trimStart())
        ) {
          return { kind: "stop", index: i, length: detailsClose[0].length };
        }
      }
      if (
        atLeading &&
        DETAILS_CLOSE_START_RE.test(slice) &&
        onlyHorizontalSpace(slice.slice("</details".length))
      ) {
        return { kind: "stop", index: i, length: slice.length };
      }
      if (atLeading) {
        const opener = DETAILS_OPEN_RE.exec(slice) ?? SUMMARY_OPEN_RE.exec(slice);
        if (opener) {
          return { kind: "stop", index: i, length: opener[0].length };
        }
      }
      const tagEnd = skipHtmlTagEnd(text, i);
      if (tagEnd > i) {
        i = tagEnd;
        continue;
      }
    }
    i += 1;
  }
  return null;
}

/** Advance past `<details…>` plus an optional single-line `<summary>…</summary>`. */
function matchDetailsHeaderLength(text: string): number {
  const openMatch = DETAILS_OPEN_RE.exec(text);
  if (!openMatch) return -1;
  let cursor = openMatch[0].length;
  const afterOpen = text.slice(cursor);
  const wsBeforeSummary = /^[ \t]*/.exec(afterOpen)?.[0].length ?? 0;
  const sumOpen = SUMMARY_OPEN_RE.exec(afterOpen.slice(wsBeforeSummary));
  if (sumOpen) {
    const sumInnerStart = cursor + wsBeforeSummary + sumOpen[0].length;
    const hit = findSummaryBoundaryInLine(text, sumInnerStart);
    if (hit && hit.kind === "summaryClose") cursor = hit.index + hit.length;
  }
  return cursor;
}

function emitInlineBodySlice(
  cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
  bodyStart: number,
  bodyEnd: number,
  bodyText: string,
): void {
  if (bodyEnd <= bodyStart || !bodyText.trim()) return;
  const subTree = cx.parser.parse(bodyText);
  let emitted = false;
  for (let child = subTree.topNode.firstChild; child; child = child.nextSibling) {
    if (child.tree) {
      cx.addElement(cx.elt(child.tree, bodyStart + child.from));
      emitted = true;
    }
  }
  if (!emitted) {
    cx.addElement(
      cx.elt("Paragraph", bodyStart, bodyEnd, cx.parser.parseInline(bodyText, bodyStart)),
    );
  }
}

/** Find a balanced `</details>` inside `[curStartDoc, curEndDoc)` (returning an
 *  index relative to `curStartDoc`) while scanning from `scanFromDoc` with input
 *  look-ahead past `curEndDoc` so multiline inline code spans, HTML comments,
 *  CriticMarkup comments, escapes, and inline `<details>…</details>` pairs
 *  never split at a literal `</details>` on either initial or continuation lines. */
function findBalancedDetailsCloseWithLookahead(
  cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
  scanFromDoc: number,
  curStartDoc: number,
  curEndDoc: number,
  fallbackText: string,
): { index: number; length: number } | null {
  const raw = cx as unknown as {
    input?: { length: number; read(from: number, to: number): string };
    to?: number;
  };
  if (!raw.input || typeof raw.input.read !== "function") {
    return findBalancedDetailsClose(fallbackText, 0);
  }
  const limit = Math.min(raw.to ?? raw.input.length, raw.input.length);
  if (scanFromDoc > curStartDoc || curEndDoc > limit) {
    return findBalancedDetailsClose(fallbackText, 0);
  }
  const window = raw.input.read(scanFromDoc, limit);
  const curStartRel = curStartDoc - scanFromDoc;
  const curEndRel = curEndDoc - scanFromDoc;

  let i = 0;
  let inlineDepth = 0;
  while (i < curEndRel) {
    const ch = window[i]!;
    if (ch === "\\" && i + 1 < window.length && window[i + 1] !== "\n" && window[i + 1] !== "\r") {
      i += 2;
      continue;
    }
    if (ch === "{" && window.slice(i, i + 3) === "{>>") {
      const end = window.indexOf("<<}", i + 3);
      if (end >= 0) {
        i = end + 3;
        continue;
      }
    }
    if (ch === "`") {
      let run = 0;
      while (window[i + run] === "`") run += 1;
      const close = findMatchingBackticks(window, i + run, run);
      if (close > 0) {
        i = close;
        continue;
      }
      i += run;
      continue;
    }
    if (ch === "<") {
      if (window.slice(i, i + 4) === "<!--") {
        const end = window.indexOf("-->", i + 4);
        if (end >= 0) {
          i = end + 3;
          continue;
        }
      }
      RAW_LITERAL_HTML_RE.lastIndex = i;
      const rawHtml = RAW_LITERAL_HTML_RE.exec(window);
      if (rawHtml) {
        i += rawHtml[0].length;
        continue;
      }
      const slice = window.slice(i);
      const openM = DETAILS_OPEN_RE.exec(slice);
      if (openM) {
        inlineDepth += 1;
        i += openM[0].length;
        continue;
      }
      const closeM = DETAILS_CLOSE_RE.exec(slice);
      if (closeM) {
        if (inlineDepth === 0) {
          if (i >= curStartRel && i < curEndRel) {
            return { index: i - curStartRel, length: closeM[0].length };
          }
          i += closeM[0].length;
          continue;
        }
        inlineDepth -= 1;
        i += closeM[0].length;
        continue;
      }
      const tagEnd = skipHtmlTagEnd(window, i);
      if (tagEnd > i) {
        i = tagEnd;
        continue;
      }
    }
    i += 1;
  }
  return null;
}

/** Emit the tag header plus any inline body on the same line, handling nested
 *  inline `<details>`, adjacent same-line compact siblings, and multiline
 *  compact bodies (advancing `line.moveBase` and returning `null` so Lezer's
 *  standard block and leaf parsers parse the remainder natively). */
function emitInlineTagRemainder(
  cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
  line: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[1],
  lineStart: number,
  tagEndOffset: number,
  lineEnd: number,
  rest: string,
  emitFirstHeader = true,
): true | null {
  let pos = 0;
  let tagLen = tagEndOffset;
  let emitHeader = emitFirstHeader;

  while (true) {
    if (emitHeader && tagLen > 0) {
      cx.addElement(cx.elt("HTMLBlock", lineStart + pos, lineStart + pos + tagLen));
    }
    emitHeader = true;
    const bodyOffset = pos + tagLen;
    const tail = rest.slice(bodyOffset);
    if (onlyHorizontalSpace(tail)) {
      cx.nextLine();
      return true;
    }

    // When a nested `<details>` directly follows this header (with only optional
    // horizontal whitespace), hand off to `DetailsMarkup` at the nested opener
    // so both sections parse independently through the same block rules.
    const leadingWs = /^[ \t]*/.exec(tail)?.[0].length ?? 0;
    const afterLeadingWs = tail.slice(leadingWs);
    if (matchDetailsHeaderLength(afterLeadingWs) > 0) {
      line.moveBase(line.pos + bodyOffset + leadingWs);
      return null;
    }
    if (DETAILS_OPEN_START_RE.test(afterLeadingWs)) {
      const raw = cx as unknown as {
        input?: { length: number; read(from: number, to: number): string };
        to?: number;
      };
      const nestedStartDoc = lineStart + bodyOffset + leadingWs;
      const limit = Math.min(raw.to ?? raw.input?.length ?? 0, raw.input?.length ?? 0);
      if (raw.input && nestedStartDoc < limit && DETAILS_OPEN_RE.test(raw.input.read(nestedStartDoc, limit))) {
        line.moveBase(line.pos + bodyOffset + leadingWs);
        return null;
      }
    }

    // A valid CommonMark fenced code opener (` ``` ` or `~~~`) at the body
    // boundary owns the entire rest of its opening line (including any literal
    // `</details>` in its info string) and subsequent lines until its closing
    // fence — delegate directly to Lezer's native `FencedCode` parser.
    if (tryOpenFenceAt(tail, 0)) {
      line.moveBase(line.pos + bodyOffset);
      return null;
    }

    const bodyStart = lineStart + bodyOffset;
    const closeMatch = findBalancedDetailsCloseWithLookahead(cx, bodyStart, bodyStart, lineEnd, tail);
    if (closeMatch) {
      const afterCloseOffset = closeMatch.index + closeMatch.length;
      const bodyEnd = bodyStart + closeMatch.index;
      emitInlineBodySlice(cx, bodyStart, bodyEnd, tail.slice(0, closeMatch.index));

      // Multiline `</details\n>` starting after inline body text: hand the
      // `</details` opener directly to `DetailsTag` -> `consumeMultilineDetailsTag`
      // so the full closing tag is consumed and any trailing sibling parses cleanly.
      if (afterCloseOffset > tail.length) {
        const target = line.pos + bodyOffset + closeMatch.index;
        line.moveBase(target);
        line.pos = target;
        line.indent = line.baseIndent;
        line.next = line.text.charCodeAt(target);
        return true;
      }

      const afterClose = tail.slice(afterCloseOffset);

      let closeFrom = bodyEnd;
      let closeEnd = closeFrom + closeMatch.length;
      let remOffset = bodyOffset + afterCloseOffset;
      let remText = afterClose;
      while (true) {
        if (onlyHorizontalSpace(remText)) {
          cx.addElement(cx.elt("HTMLBlock", closeFrom, lineEnd));
          cx.nextLine();
          return true;
        }
        cx.addElement(cx.elt("HTMLBlock", closeFrom, closeEnd));
        const remWs = /^[ \t]*/.exec(remText)?.[0].length ?? 0;
        const nextClose = DETAILS_CLOSE_RE.exec(remText.slice(remWs));
        if (nextClose) {
          closeFrom = lineStart + remOffset + remWs;
          closeEnd = closeFrom + nextClose[0].length;
          remOffset += remWs + nextClose[0].length;
          remText = rest.slice(remOffset);
          continue;
        }
        const nextSiblingLen = matchDetailsHeaderLength(remText.slice(remWs));
        if (nextSiblingLen > 0) {
          pos = remOffset + remWs;
          tagLen = nextSiblingLen;
          break;
        }
        const remStartDoc = lineStart + remOffset;
        if (findBalancedDetailsCloseWithLookahead(cx, remStartDoc, remStartDoc, lineEnd, remText) !== null) {
          pos = remOffset;
          tagLen = 0;
          emitHeader = false;
          break;
        }
        line.moveBase(line.pos + remOffset);
        return null;
      }
      continue;
    }

    // No closing `</details>` ending this section on the same line: advance the
    // line base past the emitted header tag and return `null` so Lezer's own
    // block and leaf parsers handle headings (ATX & Setext), lists, tables,
    // code blocks, and multiline paragraphs natively.
    line.moveBase(line.pos + bodyOffset);
    return null;
  }
}

/** Look ahead within the current parse range to verify whether a multiline
 *  `<summary>` actually closes before any `<details>`/`</details>`/`<summary>`
 *  tag or EOF, so blank lines inside a real summary are consumed while an
 *  unclosed `<summary>` still stops safely at its first blank line. */
function hasMatchingSummaryCloseAhead(
  cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
  fromOffset: number,
): boolean {
  const raw = cx as unknown as {
    input?: { length: number; read(from: number, to: number): string };
    to?: number;
  };
  if (!raw.input || typeof raw.input.read !== "function") return false;
  const limit = Math.min(raw.to ?? raw.input.length, raw.input.length);
  if (fromOffset >= limit) return false;
  const slice = raw.input.read(fromOffset, limit);
  let i = 0;
  while (i < slice.length) {
    const ch = slice[i]!;
    if (ch === "\\" && i + 1 < slice.length && slice[i + 1] !== "\n" && slice[i + 1] !== "\r") {
      i += 2;
      continue;
    }
    if (ch === "{") {
      if (slice.slice(i, i + 3) === "{>>") {
        const end = slice.indexOf("<<}", i + 3);
        if (end >= 0) {
          i = end + 3;
          continue;
        }
      }
      i += 1;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (slice[i + run] === "`") run += 1;
      const close = findMatchingBackticks(slice, i + run, run);
      if (close > 0) {
        i = close;
        continue;
      }
      i += run;
      continue;
    }
    if (ch === "<") {
      if (slice.slice(i, i + 4) === "<!--") {
        const end = slice.indexOf("-->", i + 4);
        if (end >= 0) {
          i = end + 3;
          continue;
        }
      }
      RAW_LITERAL_HTML_RE.lastIndex = i;
      const rawHtml = RAW_LITERAL_HTML_RE.exec(slice);
      if (rawHtml) {
        i += rawHtml[0].length;
        continue;
      }
      const tail = slice.slice(i);
      if (SUMMARY_CLOSE_RE.test(tail)) return true;
      if (
        DETAILS_CLOSE_RE.test(tail) ||
        DETAILS_OPEN_RE.test(tail) ||
        SUMMARY_OPEN_RE.test(tail)
      ) {
        return false;
      }
      const tagEnd = skipHtmlTagEnd(slice, i);
      if (tagEnd > i) {
        i = tagEnd;
        continue;
      }
    }
    i += 1;
  }
  return false;
}

function matchMultilineSummaryCloseDocEnd(
  cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
  docOffset: number,
): number | null {
  const raw = cx as unknown as {
    input?: { length: number; read(from: number, to: number): string };
    to?: number;
  };
  if (!raw.input || typeof raw.input.read !== "function") return null;
  const limit = Math.min(raw.to ?? raw.input.length, raw.input.length);
  if (docOffset >= limit) return null;
  const ahead = raw.input.read(docOffset, limit);
  const m = SUMMARY_CLOSE_RE.exec(ahead);
  return m ? docOffset + m[0].length : null;
}

function consumeMultilineSummary(
  cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
  line: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[1],
  start: number,
  initialEnd: number,
  scanFromInLine: number,
): true | null {
  const finishMultilineSummaryClose = (tagStartDoc: number): true | null | false => {
    const tagEndDoc = matchMultilineSummaryCloseDocEnd(cx, tagStartDoc);
    if (tagEndDoc === null) return false;
    while (cx.lineStart + line.text.length < tagEndDoc) {
      if (!cx.nextLine()) {
        cx.addElement(cx.elt("HTMLBlock", start, cx.lineStart + line.text.length));
        return true;
      }
      const lineDepth = (line as unknown as { depth: number }).depth;
      if (lineDepth < cx.depth) {
        cx.addElement(cx.elt("HTMLBlock", start, cx.prevLineEnd()));
        return true;
      }
    }
    const closeEndInLine = tagEndDoc - cx.lineStart;
    const closeLineStart = cx.lineStart + line.pos;
    const closeLineEnd = cx.lineStart + line.text.length;
    const tail = line.text.slice(closeEndInLine);
    if (onlyHorizontalSpace(tail)) {
      cx.addElement(cx.elt("HTMLBlock", start, closeLineEnd));
      cx.nextLine();
      return true;
    }
    cx.addElement(cx.elt("HTMLBlock", start, tagEndDoc));
    return emitInlineTagRemainder(
      cx,
      line,
      closeLineStart,
      closeEndInLine - line.pos,
      closeLineEnd,
      line.text.slice(line.pos),
      false,
    );
  };

  // Check the opening line itself for a multiline `</summary\n>` or an unclosed
  // `<summary>` terminated on the same line by `</details>` / structural opener.
  const initialHit = findSummaryBoundaryInLine(line.text, scanFromInLine);
  if (initialHit) {
    if (initialHit.kind === "summaryCloseStart") {
      const done = finishMultilineSummaryClose(cx.lineStart + initialHit.index);
      if (done !== false) return done;
    } else if (initialHit.kind === "stop") {
      cx.addElement(cx.elt("HTMLBlock", start, cx.lineStart + initialHit.index));
      line.moveBase(initialHit.index);
      line.pos = initialHit.index;
      line.indent = line.baseIndent;
      line.next = line.text.charCodeAt(initialHit.index);
      return true;
    }
  }

  let end = initialEnd;
  let allowBlankLines: boolean | null = null;
  while (cx.nextLine()) {
    const lineDepth = (line as unknown as { depth: number }).depth;
    if (lineDepth < cx.depth) break;
    const cur = line.text.slice(line.pos);
    if (onlyHorizontalSpace(cur)) {
      if (allowBlankLines === null) {
        allowBlankLines = hasMatchingSummaryCloseAhead(cx, cx.lineStart + line.pos);
      }
      if (!allowBlankLines) break;
      end = cx.lineStart + line.text.length;
      continue;
    }
    const hit = findSummaryBoundaryInLine(cur, 0);
    if (hit) {
      if (hit.kind === "summaryClose") {
        const closeEndOffset = hit.index + hit.length;
        const closeLineStart = cx.lineStart + line.pos;
        const closeLineEnd = cx.lineStart + line.text.length;
        const tail = cur.slice(closeEndOffset);
        if (onlyHorizontalSpace(tail)) {
          cx.addElement(cx.elt("HTMLBlock", start, closeLineEnd));
          cx.nextLine();
          return true;
        }
        cx.addElement(cx.elt("HTMLBlock", start, closeLineStart + closeEndOffset));
        return emitInlineTagRemainder(cx, line, closeLineStart, closeEndOffset, closeLineEnd, cur, false);
      }
      if (hit.kind === "summaryCloseStart") {
        const done = finishMultilineSummaryClose(cx.lineStart + line.pos + hit.index);
        if (done !== false) return done;
      } else if (line.indent < line.baseIndent + 4) {
        // Unclosed `<summary>` reached an enclosing `</details>` footer or a new
        // structural `<details>`/`<summary>` opener: bound the HTMLBlock before
        // that tag so the footer and following content parse independently.
        if (onlyHorizontalSpace(cur.slice(0, hit.index))) break;
        const target = line.pos + hit.index;
        cx.addElement(cx.elt("HTMLBlock", start, cx.lineStart + target));
        line.moveBase(target);
        line.pos = target;
        line.indent = line.baseIndent;
        line.next = line.text.charCodeAt(target);
        return true;
      }
    }
    end = cx.lineStart + line.text.length;
  }
  cx.addElement(cx.elt("HTMLBlock", start, end));
  return true;
}

function insideBlockquote(cx: { depth: number; parentType(depth?: number): { name: string } }): boolean {
  for (let d = 0; d < cx.depth; d += 1) {
    if (cx.parentType(d).name === "Blockquote") return true;
  }
  return false;
}

const VOID_HTML_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

/** CommonMark Type 6/7 HTML block opener (excluding Types 1-5: pre/script/style,
 *  comments, processing instructions, declarations, CDATA, and excluding details/summary). */
const TYPE6_HTML_BLOCK_RE =
  /^<\/?(address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|source|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[\s/>]|$)/i;
const TYPE7_HTML_BLOCK_RE =
  /^(?:<\/([a-z][\w-]*)\s*>|<([a-z][\w-]*)(\s+[a-z:_][\w-.]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>)[ \t]*\r?$/i;

interface HtmlContainerState {
  openStack: string[];
  inComment: boolean;
  pendingTag:
    | { kind: "open"; name: string; quote: string | null }
    | { kind: "close"; name: string }
    | null;
}

/** Track balanced open/close state for ALL non-void HTML container elements
 *  across one HTML line, ignoring HTML comments and quoted attribute values,
 *  and retaining incomplete multiline opening or closing tags across lines.
 *  When `openStack` is empty (every enclosing HTML container has closed) and a
 *  structural `</details>` or `<details>` tag follows on the same line, returns
 *  `splitAt` (offset of that tag in `lineText`) so `parseNonDetailsHtmlBlock`
 *  can close the HTMLBlock before the `<details>` boundary and hand the
 *  remainder back to `DetailsTag`. */
function scanHtmlContainerLine(
  lineText: string,
  state: HtmlContainerState,
): { state: HtmlContainerState; splitAt: number } {
  const openStack = state.openStack.slice();
  let inComment = state.inComment;
  let pendingTag = state.pendingTag ? { ...state.pendingTag } : null;
  let i = 0;
  let sawTag = false;
  let lastTagEnd = 0;

  while (i < lineText.length) {
    if (inComment) {
      const end = lineText.indexOf("-->", i);
      if (end < 0) {
        return { state: { openStack, inComment: true, pendingTag }, splitAt: -1 };
      }
      inComment = false;
      sawTag = true;
      lastTagEnd = end + 3;
      i = end + 3;
      continue;
    }
    if (pendingTag !== null) {
      if (pendingTag.kind === "close") {
        let j = i;
        while (j < lineText.length && (lineText[j] === " " || lineText[j] === "\t" || lineText[j] === "\r")) {
          j += 1;
        }
        if (j >= lineText.length) {
          return { state: { openStack, inComment: false, pendingTag }, splitAt: -1 };
        }
        if (lineText[j] === ">") {
          const idx = openStack.lastIndexOf(pendingTag.name);
          if (idx >= 0) openStack.length = idx;
          pendingTag = null;
          sawTag = true;
          lastTagEnd = j + 1;
          i = j + 1;
          continue;
        }
        // Not a valid multiline closing tag; abandon pending state and resume scanning.
        pendingTag = null;
        i = j;
        continue;
      }

      let quote = pendingTag.quote;
      let closedAt = -1;
      for (let j = i; j < lineText.length; j += 1) {
        const ch = lineText[j]!;
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ">") {
          closedAt = j;
          break;
        }
      }
      if (closedAt < 0) {
        return {
          state: {
            openStack,
            inComment: false,
            pendingTag: { kind: "open", name: pendingTag.name, quote },
          },
          splitAt: -1,
        };
      }
      const selfClosing = closedAt > i && lineText[closedAt - 1] === "/";
      if (!selfClosing && !VOID_HTML_TAGS.has(pendingTag.name)) {
        openStack.push(pendingTag.name);
      }
      pendingTag = null;
      sawTag = true;
      lastTagEnd = closedAt + 1;
      i = closedAt + 1;
      continue;
    }

    if (lineText[i] !== "<") {
      i += 1;
      continue;
    }
    if (lineText.slice(i, i + 4) === "<!--") {
      const end = lineText.indexOf("-->", i + 4);
      if (end < 0) {
        return { state: { openStack, inComment: true, pendingTag: null }, splitAt: -1 };
      }
      sawTag = true;
      lastTagEnd = end + 3;
      i = end + 3;
      continue;
    }
    if (openStack.length === 0 && (sawTag || i === 0)) {
      const tail = lineText.slice(i);
      const closeM = DETAILS_CLOSE_RE.exec(tail);
      if (closeM) {
        const after = tail.slice(closeM[0].length);
        if (
          onlyHorizontalSpace(after) ||
          DETAILS_OPEN_RE.test(after.trimStart()) ||
          DETAILS_CLOSE_RE.test(after.trimStart())
        ) {
          return { state: { openStack, inComment: false, pendingTag: null }, splitAt: i };
        }
      }
      if (
        onlyHorizontalSpace(lineText.slice(lastTagEnd, i)) &&
        DETAILS_OPEN_RE.test(tail)
      ) {
        return { state: { openStack, inComment: false, pendingTag: null }, splitAt: i };
      }
    }
    const end = skipHtmlTagEnd(lineText, i);
    if (end <= i) {
      const tail = lineText.slice(i);
      const closeStart = /^<\/([a-zA-Z][a-zA-Z0-9:-]*)(?=\s|$)/.exec(tail);
      if (closeStart && onlyHorizontalSpace(tail.slice(closeStart[0].length))) {
        return {
          state: {
            openStack,
            inComment: false,
            pendingTag: { kind: "close", name: closeStart[1]!.toLowerCase() },
          },
          splitAt: -1,
        };
      }
      const openStart = /^<([a-zA-Z][a-zA-Z0-9:-]*)(?=\s|$)/.exec(tail);
      if (openStart) {
        let quote: string | null = null;
        for (let j = i + openStart[0].length; j < lineText.length; j += 1) {
          const ch = lineText[j]!;
          if (quote) {
            if (ch === quote) quote = null;
          } else if (ch === '"' || ch === "'") {
            quote = ch;
          }
        }
        return {
          state: {
            openStack,
            inComment: false,
            pendingTag: { kind: "open", name: openStart[1]!.toLowerCase(), quote },
          },
          splitAt: -1,
        };
      }
      i += 1;
      continue;
    }
    const raw = lineText.slice(i, end);
    const closeM = /^<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>$/.exec(raw);
    if (closeM) {
      const closedName = closeM[1]!.toLowerCase();
      const idx = openStack.lastIndexOf(closedName);
      if (idx >= 0) openStack.length = idx;
    } else {
      const openM = /^<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>])/.exec(raw);
      if (openM && !raw.endsWith("/>")) {
        const openedName = openM[1]!.toLowerCase();
        if (!VOID_HTML_TAGS.has(openedName)) {
          openStack.push(openedName);
        }
      }
    }
    sawTag = true;
    lastTagEnd = end;
    i = end;
  }
  return { state: { openStack, inComment, pendingTag }, splitAt: -1 };
}

/** Parse a top-level CommonMark Type 6/7 non-details HTML block (`<table>`,
 *  `<div>`, `<hr>`, etc.) like Lezer's built-in `HTMLBlock`, except stopping
 *  before a `</details>` or `<details>` boundary (on the same line or the next
 *  line) once every enclosing HTML container element has closed. Keeps
 *  `<details>` genuinely inside table cells or open `<div>`s (including
 *  consecutive containers like `<div>…</div>\n<table>…`) owned by their
 *  container, while letting a following `</details>` and adjacent `<details>`
 *  section parse normally without a blank line. */
function parseNonDetailsHtmlBlock(
  cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
  line: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[1],
  rest: string,
  lineStart: number,
): boolean {
  if (cx.depth > 1 || line.next !== 60 /* '<' */) return false;
  if (/^<!--|^<\?|^<![A-Z]|^<!\[CDATA\[/i.test(rest)) {
    return false;
  }
  // CommonMark Type 1 raw-text blocks (`<script>`, `<pre>`, `<style>`,
  // `<textarea>`): consume all raw content until the matching closing tag, then
  // hand any trailing `</details>` or `<details>` boundary on the closing line
  // back to `DetailsTag` instead of letting Lezer's built-in `HTMLBlock` swallow
  // adjacent sections on the closing line.
  const type1Match = /^<(script|pre|style|textarea)(?=[\s>]|$)/i.exec(rest);
  if (type1Match) {
    const closeRe = new RegExp(`</${type1Match[1]!}\\s*>`, "i");
    const handleType1Line = (curText: string, curPos: number): boolean => {
      const m = closeRe.exec(curText);
      if (!m) return false;
      const afterOffset = m.index + m[0].length;
      const tail = curText.slice(afterOffset);
      const trimmedTail = tail.trimStart();
      if (
        onlyHorizontalSpace(tail) ||
        (!DETAILS_CLOSE_RE.test(trimmedTail) &&
          !DETAILS_OPEN_RE.test(trimmedTail) &&
          !DETAILS_CLOSE_START_RE.test(trimmedTail) &&
          !DETAILS_OPEN_START_RE.test(trimmedTail))
      ) {
        cx.addElement(cx.elt("HTMLBlock", lineStart, cx.lineStart + line.text.length));
        cx.nextLine();
        return true;
      }
      const ws = tail.length - trimmedTail.length;
      const splitOffset = afterOffset + ws;
      cx.addElement(cx.elt("HTMLBlock", lineStart, cx.lineStart + curPos + afterOffset));
      const target = curPos + splitOffset;
      line.moveBase(target);
      line.pos = target;
      line.indent = line.baseIndent;
      line.next = line.text.charCodeAt(target);
      return true;
    };
    if (handleType1Line(rest, line.pos)) return true;
    let end = cx.lineStart + line.text.length;
    while (cx.nextLine()) {
      const cur = line.text.slice(line.pos);
      if (handleType1Line(cur, line.pos)) return true;
      end = cx.lineStart + line.text.length;
    }
    cx.addElement(cx.elt("HTMLBlock", lineStart, end));
    return true;
  }
  const m6 = TYPE6_HTML_BLOCK_RE.exec(rest);
  const m7 = m6 ? null : TYPE7_HTML_BLOCK_RE.exec(rest);
  if (!m6 && !m7) return false;
  const tagName = (m6?.[1] ?? m7?.[1] ?? m7?.[2] ?? "").toLowerCase();
  if (!tagName || tagName === "details" || tagName === "summary") return false;

  const initialState: HtmlContainerState = {
    openStack: [],
    inComment: false,
    pendingTag: null,
  };
  const firstScan = scanHtmlContainerLine(rest, initialState);
  if (firstScan.splitAt > 0) {
    let blockEnd = firstScan.splitAt;
    while (blockEnd > 0 && (rest[blockEnd - 1] === " " || rest[blockEnd - 1] === "\t")) {
      blockEnd -= 1;
    }
    cx.addElement(cx.elt("HTMLBlock", lineStart, cx.lineStart + line.pos + blockEnd));
    const target = line.pos + firstScan.splitAt;
    line.moveBase(target);
    line.pos = target;
    line.indent = line.baseIndent;
    line.next = line.text.charCodeAt(target);
    return true;
  }

  let containerState = firstScan.state;
  let end = cx.lineStart + line.text.length;
  while (cx.nextLine()) {
    const cur = line.text.slice(line.pos);
    if (onlyHorizontalSpace(cur)) break;
    const canSplitAtDetails =
      containerState.openStack.length === 0 &&
      !containerState.inComment &&
      containerState.pendingTag === null;
    if (
      canSplitAtDetails &&
      line.indent < line.baseIndent + 4 &&
      (DETAILS_CLOSE_RE.test(cur) ||
        DETAILS_OPEN_RE.test(cur) ||
        DETAILS_CLOSE_START_RE.test(cur) ||
        DETAILS_OPEN_START_RE.test(cur))
    ) {
      break;
    }
    const scan = scanHtmlContainerLine(cur, containerState);
    if (scan.splitAt >= 0 && line.indent < line.baseIndent + 4) {
      if (scan.splitAt === 0) break;
      let blockEnd = scan.splitAt;
      while (blockEnd > 0 && (cur[blockEnd - 1] === " " || cur[blockEnd - 1] === "\t")) {
        blockEnd -= 1;
      }
      cx.addElement(cx.elt("HTMLBlock", lineStart, cx.lineStart + line.pos + blockEnd));
      const target = line.pos + scan.splitAt;
      line.moveBase(target);
      line.pos = target;
      line.indent = line.baseIndent;
      line.next = line.text.charCodeAt(target);
      return true;
    }
    containerState = scan.state;
    end = cx.lineStart + line.text.length;
  }
  cx.addElement(cx.elt("HTMLBlock", lineStart, end));
  return true;
}

/** Check if `source` opens a CommonMark fenced code block at `pos` (either at
 *  a physical line start or directly after an emitted inline `<details>` /
 *  `<summary>` / `</summary>` / `</details>` boundary). */
function tryOpenFenceAt(
  source: string,
  pos: number,
): { fenceChar: string; fenceLen: number; nextIdx: number } | null {
  const lineEnd = lineEndOf(source, pos);
  const seg = source.slice(pos, lineEnd);
  const openFence = /^[ ]{0,3}(`{3,}|~{3,})/.exec(seg);
  if (
    !openFence ||
    (openFence[1]![0] === "`" && seg.slice(openFence[0].length).includes("`"))
  ) {
    return null;
  }
  return {
    fenceChar: openFence[1]![0]!,
    fenceLen: openFence[1]!.length,
    nextIdx: lineEnd < source.length ? lineEnd + 1 : lineEnd,
  };
}

/** Count open block `<details>` frames preceding `pos` in the current Lezer
 *  input, matching `findDetailsBlocks`'s block-boundary and skip rules so
 *  mid-line `</details>` is split only when it genuinely closes an open block. */
function openDetailsDepthBefore(
  cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
  pos: number,
): number {
  const raw = cx as unknown as {
    input?: { length: number; read(from: number, to: number): string };
  };
  if (!raw.input || typeof raw.input.read !== "function" || pos <= 0) return 0;
  const prefix = raw.input.read(0, Math.min(pos, raw.input.length));
  if (!/<details\b/i.test(prefix)) return 0;

  let depth = 0;
  let ignoredInline = 0;
  let lastCloseEnd = -1;
  let lastHeaderEnd = -1;
  let fenceChar = "";
  let fenceLen = 0;
  let i = 0;

  while (i < prefix.length) {
    if (i === 0 || prefix[i - 1] === "\n") {
      const lineEnd = lineEndOf(prefix, i);
      const lineText = prefix.slice(i, lineEnd);
      if (fenceChar) {
        const closeRe =
          fenceChar === "`" ? /^[ ]{0,3}(`{3,})[ \t]*\r?$/ : /^[ ]{0,3}(~{3,})[ \t]*\r?$/;
        const cm = closeRe.exec(lineText);
        if (cm && cm[1]!.length >= fenceLen) {
          fenceChar = "";
          fenceLen = 0;
        }
        i = lineEnd < prefix.length ? lineEnd + 1 : lineEnd;
        continue;
      }
      const fence = tryOpenFenceAt(prefix, i);
      if (fence) {
        fenceChar = fence.fenceChar;
        fenceLen = fence.fenceLen;
        i = fence.nextIdx;
        continue;
      }
      if (/^(?: {4}|\t)/.test(lineText)) {
        i = lineEnd < prefix.length ? lineEnd + 1 : lineEnd;
        continue;
      }
    }

    const ch = prefix[i]!;
    if (ch === "\\" && i + 1 < prefix.length && prefix[i + 1] !== "\n" && prefix[i + 1] !== "\r") {
      i += 2;
      continue;
    }
    if (ch === "{" && prefix.slice(i, i + 3) === "{>>") {
      const end = prefix.indexOf("<<}", i + 3);
      if (end >= 0) {
        i = end + 3;
        continue;
      }
    }
    if (ch === "`") {
      let run = 0;
      while (prefix[i + run] === "`") run += 1;
      const close = findMatchingBackticks(prefix, i + run, run);
      if (close > 0) {
        i = close;
        continue;
      }
      i += run;
      continue;
    }
    if (ch === "<") {
      if (prefix.slice(i, i + 4) === "<!--") {
        const end = prefix.indexOf("-->", i + 4);
        if (end >= 0) {
          i = end + 3;
          continue;
        }
      }
      RAW_LITERAL_HTML_RE.lastIndex = i;
      const rawHtml = RAW_LITERAL_HTML_RE.exec(prefix);
      if (rawHtml) {
        i += rawHtml[0].length;
        continue;
      }
      const tail = prefix.slice(i);
      const openM = DETAILS_OPEN_RE.exec(tail);
      if (openM) {
        const ls = lineStartOf(prefix, i);
        const atLineStart = onlyHorizontalSpace(prefix.slice(ls, i));
        const afterSibling =
          lastCloseEnd >= ls && onlyHorizontalSpace(prefix.slice(lastCloseEnd, i));
        const afterParentHeader =
          depth > 0 && lastHeaderEnd >= ls && onlyHorizontalSpace(prefix.slice(lastHeaderEnd, i));
        if (atLineStart || afterSibling || afterParentHeader) {
          depth += 1;
          const hLen = matchDetailsHeaderLength(tail);
          lastHeaderEnd = i + (hLen > 0 ? hLen : openM[0].length);
          i = lastHeaderEnd;
          const fence = tryOpenFenceAt(prefix, i);
          if (fence) {
            fenceChar = fence.fenceChar;
            fenceLen = fence.fenceLen;
            i = fence.nextIdx;
          }
          continue;
        }
        ignoredInline += 1;
        i += openM[0].length;
        continue;
      }
      const sumCloseM = SUMMARY_CLOSE_RE.exec(tail);
      if (sumCloseM) {
        i += sumCloseM[0].length;
        const fence = tryOpenFenceAt(prefix, i);
        if (fence) {
          fenceChar = fence.fenceChar;
          fenceLen = fence.fenceLen;
          i = fence.nextIdx;
        }
        continue;
      }
      const closeM = DETAILS_CLOSE_RE.exec(tail);
      if (closeM) {
        if (ignoredInline > 0) {
          ignoredInline -= 1;
          i += closeM[0].length;
          continue;
        }
        if (depth > 0) {
          const closeTo = i + closeM[0].length;
          const validClose =
            depth > 1 || isValidTopLevelDetailsCloseTrailing(prefix, closeTo);
          if (validClose) {
            depth -= 1;
            lastCloseEnd = closeTo;
            i = closeTo;
            const fence = tryOpenFenceAt(prefix, i);
            if (fence) {
              fenceChar = fence.fenceChar;
              fenceLen = fence.fenceLen;
              i = fence.nextIdx;
            }
            continue;
          }
        }
      }
      const tagEnd = skipHtmlTagEnd(prefix, i);
      if (tagEnd > i) {
        i = tagEnd;
        continue;
      }
    }
    i += 1;
  }
  return depth;
}

/** Return the start offset of the outermost composite block (e.g. BulletList or
 *  OrderedList) below Document, or null when already at Document depth. */
function outermostCompositeStart(
  cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
): number | null {
  if (cx.depth <= 1) return null;
  const raw = cx as unknown as { stack?: Array<{ from: number; end: number }> };
  const outer = raw.stack?.[1];
  return outer ? outer.from : null;
}

/** Read the trailing text on the closing line immediately after a single-line
 *  or multiline `</details>` match so `isRecognizedMidLineDetailsClose` can see
 *  sibling `<details>` tags following `</details\n>`. */
function afterDetailsCloseOnLine(
  cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
  closeEndDoc: number,
  rest: string,
  localEndOffset: number,
): string {
  if (localEndOffset <= rest.length) return rest.slice(localEndOffset);
  const raw = cx as unknown as {
    input?: { length: number; read(from: number, to: number): string };
    to?: number;
  };
  if (!raw.input || typeof raw.input.read !== "function") return "";
  const limit = Math.min(raw.to ?? raw.input.length, raw.input.length);
  if (closeEndDoc >= limit) return "";
  const ahead = raw.input.read(closeEndDoc, limit);
  const nl = ahead.indexOf("\n");
  return nl >= 0 ? ahead.slice(0, nl) : ahead;
}

function isRecognizedMidLineDetailsClose(
  cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
  pos: number,
  closeEndDoc: number,
  afterClose: string,
): boolean {
  const compositeStart = outermostCompositeStart(cx);
  // Inside a Markdown list (depth > 1), only treat `</details>` as a structural
  // closure when a `<details>` opened *before* the enclosing list started —
  // keeping `<details>` genuinely nested inside list items owned by those items.
  const depth = openDetailsDepthBefore(cx, compositeStart ?? pos);
  if (depth <= 0) return false;
  if (depth > 1 || onlyHorizontalSpace(afterClose)) return true;
  if (/^[ \t]*<\/?details(?=\s|>)/i.test(afterClose)) return true;
  const ws = /^[ \t]*/.exec(afterClose)?.[0].length ?? 0;
  const raw = cx as unknown as {
    input?: { length: number; read(from: number, to: number): string };
    to?: number;
  };
  if (raw.input && typeof raw.input.read === "function") {
    const limit = Math.min(raw.to ?? raw.input.length, raw.input.length);
    const startDoc = closeEndDoc + ws;
    if (startDoc < limit) {
      const ahead = raw.input.read(startDoc, limit);
      return DETAILS_OPEN_RE.test(ahead) || DETAILS_CLOSE_RE.test(ahead);
    }
  }
  return false;
}

/** Position `line` directly at `target` (the `</details>` boundary) and close
 *  any enclosing composite blocks (`ListItem`, `BulletList`, `OrderedList`) at
 *  `closeOffset` so Lezer's next advance() step parses `</details>` and any
 *  following sibling `<details>` at Document level. */
function handoffLineAtDetailsClose(
  cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
  line: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[1],
  target: number,
  closeOffset: number,
): void {
  const rawCx = cx as unknown as { stack?: Array<{ end: number }> };
  if (rawCx.stack) {
    for (let d = 1; d < rawCx.stack.length; d += 1) {
      rawCx.stack[d]!.end = Math.min(rawCx.stack[d]!.end, closeOffset);
    }
  }
  line.moveBase(target);
  line.pos = target;
  line.indent = line.baseIndent;
  line.next = line.text.charCodeAt(target);
  (line as unknown as { depth: number }).depth = 1;
}

/** Consume a `<details …>`, `<summary …>`, `</details>`, or `</summary>` tag
 *  whose opening and closing `>` span multiple lines (e.g. `<details\n open>`),
 *  then hand any trailing content on the closing `>` line to the same summary /
 *  inline-body paths as single-line tags. */
function consumeMultilineDetailsTag(
  cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
  line: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[1],
  lineStart: number,
  rest: string,
): true | false | null {
  if (
    !DETAILS_OPEN_START_RE.test(rest) &&
    !SUMMARY_OPEN_START_RE.test(rest) &&
    !DETAILS_CLOSE_START_RE.test(rest) &&
    !SUMMARY_CLOSE_START_RE.test(rest)
  ) {
    return false;
  }
  const raw = cx as unknown as {
    input?: { length: number; read(from: number, to: number): string };
    to?: number;
  };
  if (!raw.input || typeof raw.input.read !== "function") return false;
  const limit = Math.min(raw.to ?? raw.input.length, raw.input.length);
  if (lineStart >= limit) return false;
  const ahead = raw.input.read(lineStart, limit);
  const openM = DETAILS_OPEN_RE.exec(ahead);
  const sumOpenM = openM ? null : SUMMARY_OPEN_RE.exec(ahead);
  const closeM = openM || sumOpenM ? null : DETAILS_CLOSE_RE.exec(ahead);
  const sumCloseM = openM || sumOpenM || closeM ? null : SUMMARY_CLOSE_RE.exec(ahead);
  const match = openM ?? sumOpenM ?? closeM ?? sumCloseM;
  if (!match) return false;

  const tagEndDoc = lineStart + match[0].length;
  while (cx.lineStart + line.text.length < tagEndDoc) {
    if (!cx.nextLine()) {
      cx.addElement(cx.elt("HTMLBlock", lineStart, cx.lineStart + line.text.length));
      return true;
    }
    const lineDepth = (line as unknown as { depth: number }).depth;
    if (lineDepth < cx.depth) {
      cx.addElement(cx.elt("HTMLBlock", lineStart, cx.prevLineEnd()));
      return true;
    }
  }

  const closeOffsetInLine = tagEndDoc - cx.lineStart;
  const closingLineEnd = cx.lineStart + line.text.length;
  const afterTag = line.text.slice(closeOffsetInLine);

  if (sumOpenM) {
    const hit = findSummaryBoundaryInLine(line.text, closeOffsetInLine);
    if (hit && hit.kind === "summaryClose") {
      const sumCloseEnd = hit.index + hit.length;
      const tail = line.text.slice(sumCloseEnd);
      if (onlyHorizontalSpace(tail)) {
        cx.addElement(cx.elt("HTMLBlock", lineStart, closingLineEnd));
        cx.nextLine();
        return true;
      }
      cx.addElement(cx.elt("HTMLBlock", lineStart, cx.lineStart + sumCloseEnd));
      return emitInlineTagRemainder(
        cx,
        line,
        cx.lineStart + line.pos,
        sumCloseEnd - line.pos,
        closingLineEnd,
        line.text.slice(line.pos),
        false,
      );
    }
    return consumeMultilineSummary(cx, line, lineStart, closingLineEnd, closeOffsetInLine);
  }

  if (onlyHorizontalSpace(afterTag)) {
    cx.addElement(cx.elt("HTMLBlock", lineStart, closingLineEnd));
    cx.nextLine();
    return true;
  }

  cx.addElement(cx.elt("HTMLBlock", lineStart, tagEndDoc));
  if (
    openM &&
    (SUMMARY_OPEN_RE.test(afterTag.trimStart()) ||
      SUMMARY_OPEN_START_RE.test(afterTag.trimStart()))
  ) {
    const ws = afterTag.length - afterTag.trimStart().length;
    const target = closeOffsetInLine + ws;
    line.moveBase(target);
    line.pos = target;
    line.indent = line.baseIndent;
    line.next = line.text.charCodeAt(target);
    return true;
  }
  return emitInlineTagRemainder(
    cx,
    line,
    cx.lineStart + line.pos,
    closeOffsetInLine - line.pos,
    closingLineEnd,
    line.text.slice(line.pos),
    false,
  );
}

export const DetailsMarkup: MarkdownConfig = {
  parseBlock: [
    {
      // Registered before `LinkReference` so this leaf parser runs ahead of all
      // other leaf parsers (`LinkReference`, `Table`, `SetextHeading`, `TaskList`),
      // letting them process a clipped view of any continuation line ending in a
      // recognized `</details>` before handing off the closing tag.
      name: "DetailsLeafClose",
      before: "LinkReference",
      leaf(cx) {
        if (insideBlockquote(cx)) return null;
        const parser = {
          nextLine(
            cx: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[0],
            line: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["parse"]>>[1],
            leaf: Parameters<NonNullable<NonNullable<MarkdownConfig["parseBlock"]>[number]["leaf"]>>[1],
          ) {
            if (insideBlockquote(cx)) return false;
            if (line.indent >= line.baseIndent + 4) return false;
            const rest = line.text.slice(line.pos);
            if (!/<\/details\b/i.test(rest)) return false;
            const closeMatch = findBalancedDetailsCloseWithLookahead(
              cx,
              leaf.start,
              cx.lineStart + line.pos,
              cx.lineStart + line.text.length,
              rest,
            );
            if (!closeMatch || closeMatch.index === 0) return false;
            const localEnd = closeMatch.index + closeMatch.length;
            const closeEndDoc = cx.lineStart + line.pos + localEnd;
            const afterClose = afterDetailsCloseOnLine(
              cx,
              closeEndDoc,
              rest,
              localEnd,
            );
            if (!isRecognizedMidLineDetailsClose(cx, cx.lineStart + line.pos, closeEndDoc, afterClose)) {
              return false;
            }
            const target = line.pos + closeMatch.index;
            const closeOffset = cx.lineStart + target;
            const prefixBeforeClose = line.text.slice(0, target);
            const clippedLine = Object.create(line) as typeof line;
            clippedLine.text = prefixBeforeClose;
            clippedLine.next = line.pos < target ? line.text.charCodeAt(line.pos) : -1;

            let consumedCurrentLine = false;
            const rawCx = cx as unknown as {
              addNode?: (block: unknown, from: number, to?: number) => void;
            };
            const clippedCx = Object.create(cx) as typeof cx & {
              addNode?: (block: unknown, from: number, to?: number) => void;
            };
            clippedCx.nextLine = () => {
              consumedCurrentLine = true;
              return true;
            };
            clippedCx.prevLineEnd = () => closeOffset;
            clippedCx.addLeafElement = (l, e) => cx.addLeafElement(l, e);
            clippedCx.addElement = (e) => cx.addElement(e);
            if (rawCx.addNode) {
              clippedCx.addNode = (b, f, t) => rawCx.addNode!(b, f, t);
            }

            // Let sibling leaf parsers (LinkReference, Table, SetextHeading,
            // TaskList) inspect the clipped final line before closing the leaf.
            for (const other of leaf.parsers) {
              if (other === parser) continue;
              if (other.nextLine(clippedCx, clippedLine, leaf)) {
                if (consumedCurrentLine) {
                  handoffLineAtDetailsClose(cx, line, target, closeOffset);
                }
                return true;
              }
            }

            const scrubbed = line.baseIndent
              ? " ".repeat(line.basePos) + prefixBeforeClose.slice(line.basePos)
              : prefixBeforeClose;
            leaf.content += "\n" + scrubbed;
            const lineMarkers = (line as unknown as { markers?: unknown[] }).markers;
            const leafMarks = (leaf as unknown as { marks?: unknown[] }).marks;
            if (lineMarkers && leafMarks) {
              for (const m of lineMarkers) leafMarks.push(m);
            }

            let handledByLeaf = false;
            for (const other of leaf.parsers) {
              if (other !== parser && other.finish(cx, leaf)) {
                handledByLeaf = true;
                break;
              }
            }
            if (!handledByLeaf) {
              cx.addLeafElement(
                leaf,
                cx.elt(
                  "Paragraph",
                  leaf.start,
                  closeOffset,
                  cx.parser.parseInline(leaf.content, leaf.start),
                ),
              );
            }
            handoffLineAtDetailsClose(cx, line, target, closeOffset);
            return true;
          },
          finish() {
            return false;
          },
        };
        return parser;
      },
    },
    {
      name: "DetailsTag",
      before: "HTMLBlock",
      endLeaf: (cx, line, leaf) => {
        if (insideBlockquote(cx)) return false;
        if (line.indent >= line.baseIndent + 4) return false;
        const rest = line.text.slice(line.pos);
        if (DETAILS_CLOSE_START_RE.test(rest)) {
          const hit = findBalancedDetailsCloseWithLookahead(
            cx,
            leaf.start,
            cx.lineStart + line.pos,
            cx.lineStart + line.text.length,
            rest,
          );
          return hit !== null && hit.index === 0;
        }
        return (
          DETAILS_OPEN_START_RE.test(rest) ||
          SUMMARY_OPEN_START_RE.test(rest) ||
          SUMMARY_CLOSE_START_RE.test(rest)
        );
      },
      parse(cx, line) {
        if (insideBlockquote(cx)) return false;
        if (line.indent >= line.baseIndent + 4) return false;
        const rest = line.text.slice(line.pos);
        const lineStart = cx.lineStart + line.pos;
        const lineEnd = cx.lineStart + line.text.length;

        const headerLen = matchDetailsHeaderLength(rest);
        if (headerLen > 0) {
          const tail = rest.slice(headerLen);
          if (onlyHorizontalSpace(tail)) {
            cx.addElement(cx.elt("HTMLBlock", lineStart, lineEnd));
            cx.nextLine();
            return true;
          }
          // `<details><summary>` whose `</summary>` sits on a later line (or is missing),
          // or a multiline `<summary\n>` opening right after `<details>`.
          const trimmedTail = tail.trimStart();
          const tailSumOpen = SUMMARY_OPEN_RE.exec(trimmedTail);
          if (tailSumOpen) {
            const leadingWs = tail.length - trimmedTail.length;
            const scanFrom = line.pos + headerLen + leadingWs + tailSumOpen[0].length;
            return consumeMultilineSummary(cx, line, lineStart, lineEnd, scanFrom);
          }
          if (SUMMARY_OPEN_START_RE.test(trimmedTail)) {
            const leadingWs = tail.length - trimmedTail.length;
            const target = line.pos + headerLen + leadingWs;
            cx.addElement(cx.elt("HTMLBlock", lineStart, cx.lineStart + line.pos + headerLen));
            line.moveBase(target);
            line.pos = target;
            line.indent = line.baseIndent;
            line.next = line.text.charCodeAt(target);
            return true;
          }
          // Split inline tail (handling same-line closes, adjacent siblings, and
          // multiline compact bodies via Lezer's native block/leaf parsers).
          return emitInlineTagRemainder(cx, line, lineStart, headerLen, lineEnd, rest);
        }

        const sumOpen = SUMMARY_OPEN_RE.exec(rest);
        if (sumOpen) {
          const hit = findSummaryBoundaryInLine(rest, sumOpen[0].length);
          if (hit && hit.kind === "summaryClose") {
            const cursor = hit.index + hit.length;
            const tail = rest.slice(cursor);
            if (onlyHorizontalSpace(tail)) {
              cx.addElement(cx.elt("HTMLBlock", lineStart, lineEnd));
              cx.nextLine();
              return true;
            }
            return emitInlineTagRemainder(cx, line, lineStart, cursor, lineEnd, rest);
          }
          // Multi-line `<summary>\n…\n</summary>` (preserving any inline body after `</summary>`).
          return consumeMultilineSummary(cx, line, lineStart, lineEnd, line.pos + sumOpen[0].length);
        }

        const sumCloseMatch = SUMMARY_CLOSE_RE.exec(rest);
        if (sumCloseMatch) {
          const afterClose = rest.slice(sumCloseMatch[0].length);
          if (onlyHorizontalSpace(afterClose)) {
            cx.addElement(cx.elt("HTMLBlock", lineStart, lineEnd));
            cx.nextLine();
            return true;
          }
          return emitInlineTagRemainder(cx, line, lineStart, sumCloseMatch[0].length, lineEnd, rest);
        }

        const closeMatch = DETAILS_CLOSE_RE.exec(rest);
        if (closeMatch) {
          const afterClose = rest.slice(closeMatch[0].length);
          if (onlyHorizontalSpace(afterClose)) {
            cx.addElement(cx.elt("HTMLBlock", lineStart, lineEnd));
            cx.nextLine();
            return true;
          }
          return emitInlineTagRemainder(cx, line, lineStart, closeMatch[0].length, lineEnd, rest);
        }

        const multilineTag = consumeMultilineDetailsTag(cx, line, lineStart, rest);
        if (multilineTag !== false) return multilineTag;

        if (/<\/details\b/i.test(rest)) {
          const midClose = findBalancedDetailsCloseWithLookahead(
            cx,
            lineStart,
            lineStart,
            lineEnd,
            rest,
          );
          if (midClose && midClose.index > 0) {
            const localEnd = midClose.index + midClose.length;
            const closeEndDoc = lineStart + localEnd;
            const afterMid = afterDetailsCloseOnLine(
              cx,
              closeEndDoc,
              rest,
              localEnd,
            );
            if (isRecognizedMidLineDetailsClose(cx, lineStart, closeEndDoc, afterMid)) {
              if (cx.depth <= 1) {
                return emitInlineTagRemainder(cx, line, lineStart, 0, lineEnd, rest, false);
              }
              const bodyText = rest.slice(0, midClose.index);
              const bodyEnd = lineStart + midClose.index;
              if (cx.parentType().name === "ListItem" && /^\[[ xX]\][ \t]/.test(bodyText)) {
                cx.addElement(
                  cx.elt("Task", lineStart, bodyEnd, [
                    cx.elt("TaskMarker", lineStart, lineStart + 3),
                    ...cx.parser.parseInline(bodyText.slice(3), lineStart + 3),
                  ]),
                );
              } else {
                emitInlineBodySlice(cx, lineStart, bodyEnd, bodyText);
              }
              handoffLineAtDetailsClose(cx, line, line.pos + midClose.index, bodyEnd);
              return true;
            }
          }
        }

        if (parseNonDetailsHtmlBlock(cx, line, rest, lineStart)) return true;

        return false;
      },
    },
  ],
};

let fallbackDetailsParser: ReturnType<typeof baseMarkdownParser.configure> | null = null;

function getFallbackDetailsParser() {
  if (!fallbackDetailsParser) {
    fallbackDetailsParser = baseMarkdownParser.configure([GFM, DetailsMarkup]);
  }
  return fallbackDetailsParser;
}
