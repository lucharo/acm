// ── Pure edit models for floating Link, Math, and Image popovers ──────────────
// Keeps Markdown syntax rewriting, validation, and single-transaction planning
// completely decoupled from DOM/React UI so every edge case is unit-tested
// directly against Lezer's syntax tree and CodeMirror transactions.

import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import type { ChangeSpec, Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";

import {
  collectLinkDefinitions,
  decodeMarkdownDestination,
  normalizeLinkLabel,
  resolveAutolinkNode,
  resolveLinkNode,
  resolveUrlNode,
} from "./markdownLinks";
import { imageDestinationUrlNode } from "./markdownHiddenRanges";
import { findMathRanges } from "./math";
import { standaloneInsertionTokensField } from "./standaloneInsertion";

export type EditableLink =
  | {
      kind: "inline";
      from: number;
      to: number;
      text: string;
      url: string;
      title: string | null;
      href: string | null;
    }
  | {
      kind: "autolink";
      from: number;
      to: number;
      text: string;
      url: string;
      href: string;
    }
  | {
      kind: "reference";
      from: number;
      to: number;
      text: string;
      label: string;
      url: string;
      href: string | null;
      style: "full" | "collapsed" | "shortcut";
      defUrlFrom: number;
      defUrlTo: number;
    }
  | {
      kind: "bare";
      from: number;
      to: number;
      text: string;
      url: string;
      href: string;
    };

export interface EditableMath {
  from: number;
  to: number;
  latex: string;
  display: boolean;
  multiline: boolean;
}

export interface EditableImage {
  from: number;
  to: number;
  alt: string;
  url: string;
  title: string | null;
}

export type EditPlan = { changes: ChangeSpec[]; anchor: number } | { error: string };

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EXPLICIT_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const EMAIL_ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const AUTOLINK_EMAIL = /^[^\s@]+@[^\s@]+$/;
const FOOTNOTE_LABEL = /^\^[^\s]+$/;
const IGNORED_ANCESTORS = new Set(["Table", "FencedCode", "CodeBlock", "CMComment"]);
const NON_CONTAINER_BLOCKS = new Set([
  "Paragraph",
  "FencedCode",
  "CodeBlock",
  "Table",
  "HTMLBlock",
  "HorizontalRule",
  "ATXHeading1",
  "ATXHeading2",
  "ATXHeading3",
  "ATXHeading4",
  "ATXHeading5",
  "ATXHeading6",
  "SetextHeading1",
  "SetextHeading2",
  "CMComment",
]);
const PARSE_BUDGET_MS = 200;

function hasIgnoredAncestor(node: SyntaxNode | null): boolean {
  for (let cur = node; cur; cur = cur.parent) {
    if (IGNORED_ANCESTORS.has(cur.name)) return true;
  }
  return false;
}

function extractLabelText(doc: Text, tree: Tree, from: number, to: number): string {
  const quoteMarks: { from: number; to: number }[] = [];
  tree.iterate({
    from,
    to,
    enter(node) {
      if (node.name === "QuoteMark" && node.from >= from && node.to <= to) {
        quoteMarks.push({ from: node.from, to: node.to });
        return false;
      }
      return;
    },
  });
  if (quoteMarks.length === 0) return doc.sliceString(from, to);
  let out = "";
  let pos = from;
  for (const mark of quoteMarks) {
    if (mark.from > pos) out += doc.sliceString(pos, mark.from);
    pos = mark.to;
  }
  if (pos < to) out += doc.sliceString(pos, to);
  return out;
}

interface LinkDefinitionRange {
  urlFrom: number;
  urlTo: number;
}

function collectLinkDefinitionRanges(state: EditorState): Map<string, LinkDefinitionRange> {
  const doc = state.doc;
  const tree = ensureSyntaxTree(state, doc.length, PARSE_BUDGET_MS) ?? syntaxTree(state);
  const defs = new Map<string, LinkDefinitionRange>();
  tree.iterate({
    enter(node) {
      if (node.name === "LinkReference") {
        const labelNode = node.node.getChild("LinkLabel");
        const urlNode = node.node.getChild("URL");
        if (labelNode && urlNode && labelNode.to - labelNode.from >= 2) {
          const rawLabel = extractLabelText(doc, tree, labelNode.from + 1, labelNode.to - 1);
          if (!FOOTNOTE_LABEL.test(rawLabel.trim())) {
            const normalized = normalizeLinkLabel(rawLabel);
            if (normalized && !defs.has(normalized)) {
              defs.set(normalized, { urlFrom: urlNode.from, urlTo: urlNode.to });
            }
          }
        }
        return false;
      }
      if (NON_CONTAINER_BLOCKS.has(node.name)) return false;
      return;
    },
  });
  return defs;
}

function hasUnbalancedParens(text: string): boolean {
  // Evaluate parentheses directly on the decoded URL: escapeMarkdownDestination
  // escapes literal backslashes (`\` before `(` becomes `\\(`), so a backslash
  // in decoded text does NOT escape the following parenthesis in Markdown.
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")") {
      depth -= 1;
      if (depth < 0) return true;
    }
  }
  return depth !== 0;
}

/** Match a complete inline image (`![alt](dest)`) starting at `start` so
 *  `escapeLinkLabel` can preserve nested image links like `[![alt](img.png)](url)`. */
function matchInlineImageSpan(text: string, start: number): number {
  if (text[start] !== "!" || text[start + 1] !== "[") return -1;
  let i = start + 2;
  let slashes = 0;
  let depth = 0;
  let closeBracket = -1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\n") return -1;
    if (ch === "\\") {
      slashes += 1;
      i += 1;
      continue;
    }
    if (slashes % 2 === 0) {
      if (ch === "[") depth += 1;
      else if (ch === "]") {
        if (depth === 0) {
          closeBracket = i;
          break;
        }
        depth -= 1;
      }
    }
    slashes = 0;
    i += 1;
  }
  if (closeBracket < 0 || text[closeBracket + 1] !== "(") return -1;
  let j = closeBracket + 2;
  slashes = 0;
  let parenDepth = 0;
  while (j < text.length) {
    const ch = text[j]!;
    if (ch === "\n") return -1;
    if (ch === "\\") {
      slashes += 1;
      j += 1;
      continue;
    }
    if (slashes % 2 === 0) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") {
        if (parenDepth === 0) return j + 1;
        parenDepth -= 1;
      }
    }
    slashes = 0;
    j += 1;
  }
  return -1;
}

/** Match a CommonMark inline code span starting at a backtick run (`start`),
 *  returning the index immediately past its matching closing backtick run, or -1. */
function matchInlineCodeSpan(text: string, start: number): number {
  if (text[start] !== "`") return -1;
  let ticks = 0;
  while (start + ticks < text.length && text[start + ticks] === "`") ticks += 1;
  let i = start + ticks;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") run += 1;
      if (run === ticks) return i + run;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

/** Escape unescaped `[` and `]` in a Markdown link/image label so brackets never
 *  break link syntax while preserving existing escapes, inline code spans, and
 *  nested inline images (`![alt](src)`). */
export function escapeLinkLabel(text: string): string {
  let out = "";
  let slashes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\\") {
      slashes += 1;
      out += ch;
      continue;
    }
    if (ch === "`" && slashes % 2 === 0) {
      const codeEnd = matchInlineCodeSpan(text, i);
      if (codeEnd > i) {
        out += text.slice(i, codeEnd);
        i = codeEnd - 1;
        slashes = 0;
        continue;
      }
    }
    if (ch === "!" && slashes % 2 === 0) {
      const imgEnd = matchInlineImageSpan(text, i);
      if (imgEnd > i) {
        out += text.slice(i, imgEnd);
        i = imgEnd - 1;
        slashes = 0;
        continue;
      }
    }
    if ((ch === "[" || ch === "]") && slashes % 2 === 0) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    slashes = 0;
  }
  // An odd number of trailing backslashes would escape the closing `]` of
  // `[label](url)` / `![alt](url)`, invalidating the Markdown syntax.
  if (slashes % 2 === 1) out += "\\";
  return out;
}

const ASCII_PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const HTML_ENTITY_IN_DEST = /&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]+);/g;

function escapeMarkdownDestination(url: string): string {
  // Escape any backslash preceding ASCII punctuation or the end of the
  // destination so CommonMark decoding restores literal backslashes and a
  // trailing `\` never escapes the closing `)` or `>`.
  let out = "";
  for (let i = 0; i < url.length; i += 1) {
    const ch = url[i]!;
    if (ch === "\\") {
      const next = url[i + 1];
      if (next === undefined || ASCII_PUNCT.test(next)) {
        out += "\\\\";
        continue;
      }
    }
    out += ch;
  }
  // Escape `&` starting any HTML character reference (`&copy;`, `&#38;`, ...)
  // as `\&` so CommonMark decodes it back to literal `&` rather than the entity.
  return out.replace(HTML_ENTITY_IN_DEST, (match) => `\\${match}`);
}

/** Format a destination for `[text](dest)` or `[ref]: dest`, preserving literal
 *  backslashes and HTML-entity-shaped substrings, and wrapping in `<…>` when
 *  whitespace or unbalanced parentheses would break CommonMark parsing. */
export function formatMarkdownDestination(url: string): string {
  if (/[\s<>]/.test(url) || hasUnbalancedParens(url)) {
    const safe = url.replace(/[<>]/g, (ch) => (ch === "<" ? "%3C" : "%3E"));
    return `<${escapeMarkdownDestination(safe)}>`;
  }
  return escapeMarkdownDestination(url);
}

export function validateLinkUrl(
  rawInput: string,
): { ok: true; url: string; href: string | null } | { ok: false; reason: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) return { ok: false, reason: "Enter a URL or path." };
  if (CONTROL_CHARS.test(trimmed)) return { ok: false, reason: "URL cannot contain control characters." };

  if (EXPLICIT_SCHEME.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol === "http:" ||
        parsed.protocol === "https:" ||
        parsed.protocol === "mailto:"
      ) {
        return { ok: true, url: trimmed, href: parsed.href };
      }
      return {
        ok: false,
        reason: `Unsupported URL scheme (${parsed.protocol}). Use http:, https:, mailto:, or a relative path.`,
      };
    } catch {
      return { ok: false, reason: "Enter a valid URL." };
    }
  }

  if (/^www\./i.test(trimmed)) {
    try {
      const normalized = `https://${trimmed}`;
      const parsed = new URL(normalized);
      return { ok: true, url: normalized, href: parsed.href };
    } catch {
      return { ok: false, reason: "Enter a valid URL." };
    }
  }

  if (EMAIL_ADDRESS.test(trimmed)) {
    const normalized = `mailto:${trimmed}`;
    return { ok: true, url: normalized, href: normalized };
  }

  try {
    new URL(trimmed, "https://acm.invalid/");
    return { ok: true, url: trimmed, href: null };
  } catch {
    return { ok: false, reason: "Enter a valid URL or relative path." };
  }
}

function resolveEditableLinkFromNode(
  state: EditorState,
  start: SyntaxNode | null,
  pos: number,
  defs: ReadonlyMap<string, string>,
): EditableLink | null {
  if (!start || hasIgnoredAncestor(start)) return null;
  const tree = syntaxTree(state);

  for (let cur: SyntaxNode | null = start; cur; cur = cur.parent) {
    if (cur.name === "LinkReference") return null;

    if (cur.name === "Link") {
      const resolved = resolveLinkNode(state, cur, defs);
      if (!resolved || pos < resolved.from || pos > resolved.to) return null;
      const marks = cur.getChildren("LinkMark");
      if (marks.length < 2) return null;
      const text = state.doc.sliceString(marks[0].to, marks[1].from);

      if (marks.length >= 3 && state.doc.sliceString(marks[2].from, marks[2].to) === "(") {
        const titleNode = cur.getChild("LinkTitle");
        return {
          kind: "inline",
          from: cur.from,
          to: cur.to,
          text,
          url: resolved.displayUrl,
          title: titleNode ? state.doc.sliceString(titleNode.from, titleNode.to) : null,
          href: resolved.href,
        };
      }

      const labelNode = cur.getChild("LinkLabel");
      let style: "full" | "collapsed" | "shortcut";
      let rawLabel: string;
      if (labelNode && labelNode.to - labelNode.from > 2) {
        style = "full";
        rawLabel = extractLabelText(state.doc, tree, labelNode.from + 1, labelNode.to - 1);
      } else if (labelNode && labelNode.to - labelNode.from === 2) {
        style = "collapsed";
        rawLabel = extractLabelText(state.doc, tree, marks[0].to, marks[1].from);
      } else {
        style = "shortcut";
        rawLabel = extractLabelText(state.doc, tree, marks[0].to, marks[1].from);
      }
      const defRange = collectLinkDefinitionRanges(state).get(normalizeLinkLabel(rawLabel));
      if (!defRange) return null;
      return {
        kind: "reference",
        from: cur.from,
        to: cur.to,
        text,
        label: rawLabel,
        url: resolved.displayUrl,
        href: resolved.href,
        style,
        defUrlFrom: defRange.urlFrom,
        defUrlTo: defRange.urlTo,
      };
    }

    if (cur.name === "Autolink") {
      const resolved = resolveAutolinkNode(state, cur, defs);
      if (resolved && pos >= resolved.from && pos <= resolved.to) {
        return {
          kind: "autolink",
          from: resolved.from,
          to: resolved.to,
          text: resolved.displayUrl,
          url: resolved.displayUrl,
          href: resolved.href,
        };
      }
      continue;
    }

    if (cur.name === "URL") {
      if (cur.parent?.name === "LinkReference") return null;
      const resolved = resolveUrlNode(state, cur, defs);
      if (resolved && pos >= resolved.from && pos <= resolved.to) {
        return {
          kind: "bare",
          from: resolved.from,
          to: resolved.to,
          text: resolved.displayUrl,
          url: resolved.displayUrl,
          href: resolved.href,
        };
      }
      continue;
    }
  }
  return null;
}

/** Resolve the editable prose link covering `pos`, or null (never resolves
 *  unresolved brackets like `[run C]`, unsafe URLs, or `[ref]: url` lines). */
export function editableLinkAtPos(state: EditorState, pos: number): EditableLink | null {
  if (pos < 0 || pos > state.doc.length) return null;
  const standaloneInsertions = state.field(standaloneInsertionTokensField, false) ?? [];
  if (standaloneInsertions.some((ins) => ins.from <= pos && pos <= ins.to)) return null;

  const tree = syntaxTree(state);
  const defs = collectLinkDefinitions(state);
  return (
    resolveEditableLinkFromNode(state, tree.resolveInner(pos, 1), pos, defs) ??
    (pos > 0 ? resolveEditableLinkFromNode(state, tree.resolveInner(pos, -1), pos, defs) : null)
  );
}

/** Plan a single undoable transaction updating an existing link. */
export function planLinkEdit(target: EditableLink, nextText: string, nextUrl: string): EditPlan {
  const validated = validateLinkUrl(nextUrl);
  if (!validated.ok) return { error: validated.reason };
  const cleanText = nextText.trim() || validated.url;

  if (target.kind === "inline") {
    const dest = formatMarkdownDestination(validated.url);
    const titlePart = target.title ? ` ${target.title}` : "";
    const label = nextText === target.text ? target.text : escapeLinkLabel(cleanText);
    const insert = `[${label}](${dest}${titlePart})`;
    return {
      changes: [{ from: target.from, to: target.to, insert }],
      anchor: target.from + insert.length,
    };
  }

  if (target.kind === "autolink") {
    const rawTrimmed = nextUrl.trim();
    const candidate =
      cleanText === validated.url
        ? `<${validated.url}>`
        : cleanText === rawTrimmed
          ? `<${rawTrimmed}>`
          : null;
    const keepAuto =
      candidate !== null &&
      parsesAsCompleteGfmLink(candidate, "Autolink", validated.url, validated.href);
    const insert = keepAuto
      ? candidate
      : `[${escapeLinkLabel(cleanText)}](${formatMarkdownDestination(validated.url)})`;
    return {
      changes: [{ from: target.from, to: target.to, insert }],
      anchor: target.from + insert.length,
    };
  }

  if (target.kind === "bare") {
    const rawTrimmed = nextUrl.trim();
    const bareLabel = nextText.trim() || rawTrimmed;
    const keepBare =
      (bareLabel === rawTrimmed || bareLabel === validated.url) &&
      parsesAsCompleteGfmLink(rawTrimmed, "URL", validated.url, validated.href);
    const insert = keepBare
      ? rawTrimmed
      : `[${escapeLinkLabel(bareLabel)}](${formatMarkdownDestination(validated.url)})`;
    return {
      changes: [{ from: target.from, to: target.to, insert }],
      anchor: target.from + insert.length,
    };
  }

  // Reference link: update text usage and/or the definition URL in one transaction.
  const changes: ChangeSpec[] = [];
  let deltaBeforeAnchor = 0;
  let usageEnd = target.to;

  if (nextText !== target.text && cleanText !== target.text) {
    const usageInsert = `[${escapeLinkLabel(cleanText)}][${target.label}]`;
    changes.push({ from: target.from, to: target.to, insert: usageInsert });
    usageEnd = target.from + usageInsert.length;
  }

  if (validated.url !== target.url) {
    const destInsert = formatMarkdownDestination(validated.url);
    changes.push({ from: target.defUrlFrom, to: target.defUrlTo, insert: destInsert });
    if (target.defUrlTo <= target.from) {
      deltaBeforeAnchor += destInsert.length - (target.defUrlTo - target.defUrlFrom);
    }
  }

  return { changes, anchor: usageEnd + deltaBeforeAnchor };
}

/** Plan a single undoable transaction inserting a new inline link over `[from, to)`. */
export function planLinkCreate(
  from: number,
  to: number,
  text: string,
  url: string,
): EditPlan {
  const validated = validateLinkUrl(url);
  if (!validated.ok) return { error: validated.reason };
  const label = escapeLinkLabel(text.trim() || url.trim());
  const insert = `[${label}](${formatMarkdownDestination(validated.url)})`;
  return {
    changes: [{ from, to, insert }],
    anchor: from + insert.length,
  };
}

/** True when `raw` parses as a single complete GFM `URL` or `Autolink` spanning
 *  the whole string and resolving to the intended destination. */
function parsesAsCompleteGfmLink(
  raw: string,
  expectedKind: "URL" | "Autolink",
  expectedUrl: string,
  expectedHref: string | null,
): boolean {
  if (!raw || /\s/.test(raw)) return false;
  const probe = EditorState.create({
    doc: raw,
    extensions: [markdown({ base: markdownLanguage })],
  });
  const emptyDefs = new Map<string, string>();
  let matched = false;
  syntaxTree(probe).iterate({
    enter(node) {
      if (node.name !== expectedKind) return;
      if (node.from !== 0 || node.to !== raw.length) return false;
      const resolved =
        expectedKind === "URL"
          ? resolveUrlNode(probe, node.node, emptyDefs)
          : resolveAutolinkNode(probe, node.node, emptyDefs);
      if (
        resolved &&
        resolved.from === 0 &&
        resolved.to === raw.length &&
        (resolved.displayUrl === expectedUrl ||
          (expectedHref !== null && resolved.href === expectedHref))
      ) {
        matched = true;
      }
      return false;
    },
  });
  return matched;
}

/** True when plain `text` would immediately re-parse as a GFM bare URL or
 *  autolink, meaning replacing a link with `text` cannot unlink it visibly. */
function parsesAsGfmLink(text: string): boolean {
  const probe = EditorState.create({
    doc: text,
    extensions: [markdown({ base: markdownLanguage })],
  });
  const emptyDefs = new Map<string, string>();
  let found = false;
  syntaxTree(probe).iterate({
    enter(node) {
      if (found) return false;
      if (node.name === "InlineCode" || node.name === "FencedCode" || node.name === "CodeBlock") {
        return false;
      }
      if (node.name === "URL" && resolveUrlNode(probe, node.node, emptyDefs)) {
        found = true;
        return false;
      }
      if (node.name === "Autolink" && resolveAutolinkNode(probe, node.node, emptyDefs)) {
        found = true;
        return false;
      }
      return;
    },
  });
  return found;
}

/** Plan replacing a link with its plain visible text, or null when the visible
 *  label would immediately re-parse as a GFM bare URL / autolink. */
export function planLinkUnlink(target: EditableLink): { changes: ChangeSpec[]; anchor: number } | null {
  if (target.kind === "bare") return null;
  if (parsesAsGfmLink(target.text)) return null;
  return {
    changes: [{ from: target.from, to: target.to, insert: target.text }],
    anchor: target.from + target.text.length,
  };
}

/** Resolve the rendered math range covering `pos`, or null. */
export function editableMathAtPos(state: EditorState, pos: number): EditableMath | null {
  if (pos < 0 || pos > state.doc.length) return null;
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
  const standaloneInsertions = state.field(standaloneInsertionTokensField, false) ?? [];
  const source = state.doc.toString();
  const eligible = findMathRanges(source).filter(
    (math) =>
      !tableRanges.some((r) => r.from <= math.from && math.to <= r.to) &&
      !standaloneInsertions.some((ins) => ins.from <= math.from && math.to <= ins.to),
  );
  // Prefer `[from, to)` so adjacent equations (`$x$$y$`) resolve to the clicked
  // second equation when `pos === first.to === second.from`.
  const match =
    eligible.find((math) => math.from <= pos && pos < math.to) ??
    eligible.find((math) => math.to === pos);
  if (!match) return null;
  return {
    from: match.from,
    to: match.to,
    latex: match.latex.trim(),
    display: match.display,
    multiline: source.slice(match.from, match.to).includes("\n"),
  };
}

function hasUnescapedDollar(text: string): boolean {
  let slashes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      slashes += 1;
      continue;
    }
    if (ch === "$" && slashes % 2 === 0) return true;
    slashes = 0;
  }
  return false;
}

/** Plan a single undoable transaction updating a math expression's LaTeX. */
export function planMathEdit(target: EditableMath, nextLatex: string): EditPlan {
  const trimmed = nextLatex.trim();
  if (!trimmed) return { error: "Enter a LaTeX expression." };

  if (!target.display) {
    if (trimmed.includes("\n")) {
      return { error: "Inline math must stay on one line." };
    }
    if (hasUnescapedDollar(trimmed)) {
      return { error: "Escape literal $ as \\$ inside inline math." };
    }
    const candidate = `$${trimmed}$`;
    const parsed = findMathRanges(candidate);
    if (parsed.length !== 1 || parsed[0]!.from !== 0 || parsed[0]!.to !== candidate.length) {
      return { error: "Escape literal $ as \\$ inside inline math." };
    }
    return {
      changes: [{ from: target.from, to: target.to, insert: candidate }],
      anchor: target.from + candidate.length,
    };
  }

  if (trimmed.includes("$$")) {
    return { error: "Display math cannot contain $$." };
  }
  const useMultiline = target.multiline || trimmed.includes("\n");
  const insert = useMultiline ? `$$\n${trimmed}\n$$` : `$$${trimmed}$$`;
  const parsed = findMathRanges(insert);
  if (
    parsed.length !== 1 ||
    parsed[0]!.from !== 0 ||
    parsed[0]!.to !== insert.length ||
    !parsed[0]!.display
  ) {
    return { error: "Display math cannot end with an unescaped backslash." };
  }
  return {
    changes: [{ from: target.from, to: target.to, insert }],
    anchor: target.from + insert.length,
  };
}

/** Resolve the inline image covering `pos`, or null. */
export function editableImageAtPos(state: EditorState, pos: number): EditableImage | null {
  if (pos < 0 || pos > state.doc.length) return null;
  const standaloneInsertions = state.field(standaloneInsertionTokensField, false) ?? [];
  if (standaloneInsertions.some((ins) => ins.from <= pos && pos <= ins.to)) return null;

  const tree = syntaxTree(state);
  const findFrom = (start: SyntaxNode | null): SyntaxNode | null => {
    if (!start || hasIgnoredAncestor(start)) return null;
    for (let cur: SyntaxNode | null = start; cur; cur = cur.parent) {
      if (cur.name === "Image" && pos >= cur.from && pos <= cur.to) return cur;
    }
    return null;
  };
  const imgNode = findFrom(tree.resolveInner(pos, 1)) ?? (pos > 0 ? findFrom(tree.resolveInner(pos, -1)) : null);
  if (!imgNode) return null;
  const urlNode = imageDestinationUrlNode(state.doc, imgNode);
  if (!urlNode) return null;

  const rawSource = state.doc.sliceString(imgNode.from, imgNode.to);
  const marks = imgNode.getChildren("LinkMark");
  const rawAlt =
    marks.length >= 2
      ? state.doc.sliceString(marks[0].to, marks[1].from)
      : /^!\[([^\]]*)\]/.exec(rawSource)?.[1] ?? "";
  const rawUrl = state.doc.sliceString(urlNode.from, urlNode.to).trim();
  const unwrapped = rawUrl.startsWith("<") && rawUrl.endsWith(">") ? rawUrl.slice(1, -1) : rawUrl;
  const titleNode = imgNode.getChild("LinkTitle");

  return {
    from: imgNode.from,
    to: imgNode.to,
    alt: rawAlt,
    url: decodeMarkdownDestination(unwrapped),
    title: titleNode ? state.doc.sliceString(titleNode.from, titleNode.to) : null,
  };
}

function validateImageUrl(
  rawInput: string,
): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) return { ok: false, reason: "Enter an image path or URL." };
  if (CONTROL_CHARS.test(trimmed)) return { ok: false, reason: "Image path cannot contain control characters." };
  if (EXPLICIT_SCHEME.test(trimmed)) {
    if (/^data:image\//i.test(trimmed)) return { ok: true, url: trimmed };
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return { ok: true, url: trimmed };
      }
      return {
        ok: false,
        reason: `Unsupported image URL scheme (${parsed.protocol}). Use a relative path, http:, or https:.`,
      };
    } catch {
      return { ok: false, reason: "Enter a valid image URL or path." };
    }
  }
  return { ok: true, url: trimmed };
}

/** Plan a single undoable transaction updating an image's alt text and path/URL. */
export function planImageEdit(
  target: EditableImage,
  nextAlt: string,
  nextUrl: string,
): EditPlan {
  const validated = validateImageUrl(nextUrl);
  if (!validated.ok) return { error: validated.reason };
  const dest = formatMarkdownDestination(validated.url);
  const titlePart = target.title ? ` ${target.title}` : "";
  const insert = `![${escapeLinkLabel(nextAlt)}](${dest}${titlePart})`;
  return {
    changes: [{ from: target.from, to: target.to, insert }],
    anchor: target.from + insert.length,
  };
}

/** Plan removing an inline image in one undoable transaction. */
export function planImageRemove(target: EditableImage): { changes: ChangeSpec[]; anchor: number } {
  return {
    changes: [{ from: target.from, to: target.to, insert: "" }],
    anchor: target.from,
  };
}
