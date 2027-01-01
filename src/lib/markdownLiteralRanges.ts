import type { Tree } from "@lezer/common";
import { GFM, parser as baseMarkdownParser } from "@lezer/markdown";
import { DetailsMarkup } from "./detailsBlocks";

export interface SourceRange {
  from: number;
  to: number;
  /** Where a selection touching this range must widen to (a link's `[`), when it
   *  starts before `from`. Only set with the `wholeLinks` option. */
  widenFrom?: number;
  /** A block literal (fenced or indented code, an HTML block): nothing may be
   *  anchored in it, and a comment goes on its own paragraph after it. */
  block?: boolean;
}

const markdownParser = baseMarkdownParser.configure([GFM, DetailsMarkup]);
/** Lezer node names whose bytes are literal (code, HTML, URLs, escapes). */
export const LITERAL_NODES: ReadonlySet<string> = new Set([
  "FencedCode",
  "CodeBlock",
  "InlineCode",
  "HTMLBlock",
  "HTMLTag",
  "URL",
  "Autolink",
  "Escape",
]);
const CRITIC_DELIMITER = /\{(?:\+\+|--|~~|==|>>)|(?:\+\+|--|~~|==|<<)\}/;
const BLOCK_NODES = new Set(["FencedCode", "CodeBlock", "HTMLBlock"]);
const RAW_CODE_ELEMENT = /<(code|pre|script|style|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

// One key press asks for the literals of the same few texts several times: the
// document, and the document with its comments blanked, each with and without
// `wholeLinks`. Each text is parsed once.
const KEPT_TREES = 4;
const trees = new Map<string, Tree>(); // least recently used first

function parseMarkdown(source: string): Tree {
  const tree = trees.get(source) ?? markdownParser.parse(source);
  trees.delete(source);
  trees.set(source, tree);
  if (trees.size > KEPT_TREES) trees.delete(trees.keys().next().value!);
  return tree;
}

/** CommonMark §4.7 label normalisation: trim, collapse whitespace runs, and
 *  Unicode case-fold. Splitting on `ı` (U+0131) keeps Turkish dotless i distinct
 *  from ASCII `i` (the sole Unicode equivalence-class collision of
 *  lower→upper→lower) while preserving `ß`/`ẞ` → `ss` and final sigma `ς` → `σ`. */
export function normalizeLinkLabel(label: string): string {
  return label
    .trim()
    .replace(/\s+/g, " ")
    .split("\u0131")
    .map((part) => part.toLowerCase().toUpperCase().toLowerCase())
    .join("\u0131");
}

/** Markdown regions whose bytes are examples/transport rather than review prose.
 * CriticMarkup-shaped text inside these ranges must stay literal for export and
 * reference discovery. */
export function markdownLiteralRanges(
  source: string,
  /** `linkTargets` adds everything after a link's text, `](url "title")` or `][ref]`,
   *  with the link's start as its `widenFrom`. For `[text]` that a definition makes a
   *  link, that is its `]`. */
  options: { wholeLinks?: boolean; linkTargets?: boolean } = {},
): SourceRange[] {
  const ranges: SourceRange[] = [];
  const tree = parseMarkdown(source);
  const defined = new Set<string>();
  // A label over several lines of a quote has their `>` in it.
  const label = (from: number, to: number) =>
    normalizeLinkLabel(source.slice(from, to).replace(/\n(?:[ \t]*>)+/g, "\n"));
  if (options.linkTargets) {
    tree.iterate({
      enter({ node }) {
        const name = node.name === "LinkReference" && node.getChild("LinkLabel");
        if (name) defined.add(label(name.from + 1, name.to - 1));
      },
    });
  }
  tree.iterate({
    enter(node) {
      // For annotation placement a link's destination is not a span of its own:
      // wrapping or splitting `](url)`, `]()` or `][ref]` breaks the link, so a
      // selection touching it widens to the whole link. The link text stays prose.
      if (options.wholeLinks && (node.name === "Link" || node.name === "Image")) {
        const textEnd = node.node.getChildren("LinkMark")[1];
        if (textEnd && node.to > textEnd.to) {
          ranges.push({ from: textEnd.from, to: node.to, widenFrom: node.from });
        }
        return; // descend: the link text may hold code spans of its own
      }
      // A reference definition (`[ref]: url`) is a block for annotation: any
      // text after its URL stops it parsing, so nothing may be placed inside (#114).
      if ((options.wholeLinks || options.linkTargets) && node.name === "LinkReference") {
        ranges.push({ from: node.from, to: node.to, block: true });
        return false;
      }
      if (options.linkTargets && (node.name === "Link" || node.name === "Image")) {
        const textEnd = node.node.getChildren("LinkMark")[1];
        // `[^1][^2]` parses as a reference link and is two footnote marks.
        if (textEnd && node.to > textEnd.to && !source.startsWith("[^", textEnd.to)) {
          ranges.push({ from: textEnd.from, to: node.to, widenFrom: node.from });
        } else if (textEnd && node.to === textEnd.to && !source.startsWith("[^", node.from)) {
          if (defined.has(label(source.indexOf("[", node.from) + 1, textEnd.from))) ranges.push({ from: textEnd.from, to: node.to, widenFrom: node.from });
        }
      }
      if (!LITERAL_NODES.has(node.name)) return;
      let to = node.to;
      const host = node.node.parent?.name;
      if (node.name === "URL" && host !== "Link" && host !== "Image" && host !== "LinkReference") {
        // Only a bare GFM URL (no link brackets) is cut: it runs on through `)==}{>>…` when CriticMarkup follows it
        // with no space; a URL never holds a CriticMarkup delimiter, so it ends there.
        const cut = source.slice(node.from, to).search(CRITIC_DELIMITER);
        if (cut >= 0) to = node.from + cut;
        // …and a trailing `)` closing the markup around it is not part of the URL.
        if (cut >= 0 && source[to - 1] === ")" && !source.slice(node.from, to - 1).includes("(")) to -= 1;
        if (to <= node.from) return false;
      }
      ranges.push({ from: node.from, to, block: BLOCK_NODES.has(node.name) || undefined });
      return false;
    },
  });

  for (const match of source.matchAll(RAW_CODE_ELEMENT)) {
    const from = match.index;
    ranges.push({ from, to: from + match[0].length, block: match[0].includes("\n") || undefined });
  }

  ranges.sort((a, b) => a.from - b.from || b.to - a.to);
  const merged: SourceRange[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    // Code right beside a link is not part of it: the link's own end says where a mark goes.
    const ownEnd = options.linkTargets && (previous?.widenFrom ?? range.widenFrom) !== undefined;
    if (previous && (ownEnd ? range.from < previous.to : range.from <= previous.to)) {
      previous.to = Math.max(previous.to, range.to);
      if (range.widenFrom !== undefined) {
        previous.widenFrom = Math.min(previous.widenFrom ?? previous.from, range.widenFrom);
      }
      if (range.block) previous.block = true;
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

export function positionInRanges(position: number, ranges: readonly SourceRange[]): boolean {
  return ranges.some((range) => position >= range.from && position < range.to);
}

/** The end of the top-level block (paragraph, heading, whole list, table…) that
 *  `position` is in, or of `source` when it is in none. */
export function markdownBlockEnd(source: string, position: number): number {
  const top = parseMarkdown(source).topNode;
  for (let block = top.firstChild; block; block = block.nextSibling) {
    if (block.from <= position && position < block.to) return block.to;
  }
  return source.length;
}
