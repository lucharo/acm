// ── Prose link resolution & Cmd/Ctrl-click navigation ─────────────────────────
// Lezer parses any `[text]` as a shortcut reference `Link` node without checking
// whether `[text]: url` is defined in the document. This module resolves real
// Markdown links (inline links, defined reference links, autolinks, and GFM bare
// URLs) against the document's reference definitions so plain bracketed notes
// like `**[run C]**` stay ordinary text, while real links render with a hover
// hint and open in a new tab on Cmd/Ctrl-click.

import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";

import { isMac } from "../lib/platform";
import { standaloneInsertionTokensField } from "./standaloneInsertion";

export interface ResolvedLink {
  from: number;
  to: number;
  /** External browser-openable URL (`http:`, `https:`, `mailto:`), or null for relative/fragment links. */
  href: string | null;
  displayUrl: string;
}

export interface ResolvedExternalLink extends ResolvedLink {
  href: string;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EXPLICIT_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const EMAIL_ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const AUTOLINK_EMAIL = /^[^\s@]+@[^\s@]+$/;
const FOOTNOTE_LABEL = /^\^[^\s]+$/;
const CRITIC_DELIMITER = /\{(?:\+\+|--|~~|==|>>)|(?:\+\+|--|~~|==|<<)\}/;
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
const IGNORED_ANCESTORS = new Set(["Table", "FencedCode", "CodeBlock", "CMComment"]);
const IGNORED_LINK_HOST_SELECTOR =
  "a, .cm-md-table-wrap, .cm-md-html-block, .cm-md-code-block, .cm-crit-comment, .cm-crit-block";

const PARSE_BUDGET_MS = 200;

interface CachedDefinitions {
  complete: boolean;
  tree: Tree;
  defs: ReadonlyMap<string, string>;
}

const definitionsCache = new WeakMap<Text, CachedDefinitions>();
const EMPTY_DEFINITIONS: ReadonlyMap<string, string> = new Map();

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

/** Slice `[from, to)` excluding embedded `QuoteMark` continuation markers inside
 *  blockquotes (`> [multi\n> line]: url` or `> [multi\n> line]`). */
export function extractLabelText(doc: Text, tree: Tree, from: number, to: number): string {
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

/** Fast check for `]:` across CM6 rope chunks without flattening the whole doc. */
function docContainsReferenceMarker(doc: Text): boolean {
  let prevEndedWithBracket = false;
  const iter = doc.iter();
  for (iter.next(); !iter.done; iter.next()) {
    const chunk = iter.value;
    if (!chunk) continue;
    if (prevEndedWithBracket && chunk.startsWith(":")) return true;
    if (chunk.includes("]:")) return true;
    prevEndedWithBracket = chunk.endsWith("]");
  }
  return false;
}

/** Collect `[label]: url` definitions across the whole document (first wins).
 *  Footnotes (`[^id]: …`) are excluded so a single-word footnote body never
 *  masquerades as a reference link destination. */
export function collectLinkDefinitions(state: EditorState): ReadonlyMap<string, string> {
  const doc = state.doc;
  const cached = definitionsCache.get(doc);
  if (cached?.complete) return cached.defs;

  if (!docContainsReferenceMarker(doc)) {
    const tree = syntaxTree(state);
    definitionsCache.set(doc, { complete: true, tree, defs: EMPTY_DEFINITIONS });
    return EMPTY_DEFINITIONS;
  }

  const tree = ensureSyntaxTree(state, doc.length, PARSE_BUDGET_MS) ?? syntaxTree(state);
  if (cached && cached.tree === tree) return cached.defs;

  const defs = new Map<string, string>();
  tree.iterate({
    enter(node) {
      if (node.name === "LinkReference") {
        const labelNode = node.node.getChild("LinkLabel");
        const urlNode = node.node.getChild("URL");
        if (labelNode && urlNode && labelNode.to - labelNode.from >= 2) {
          const rawLabel = extractLabelText(doc, tree, labelNode.from + 1, labelNode.to - 1);
          if (!FOOTNOTE_LABEL.test(rawLabel.trim())) {
            const label = normalizeLinkLabel(rawLabel);
            if (label && !defs.has(label)) {
              defs.set(label, doc.sliceString(urlNode.from, urlNode.to));
            }
          }
        }
        return false;
      }
      if (NON_CONTAINER_BLOCKS.has(node.name)) return false;
      return;
    },
  });

  definitionsCache.set(doc, {
    complete: tree.length === doc.length,
    tree,
    defs,
  });
  return defs;
}

function unwrapAngleBrackets(raw: string): string {
  return raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;
}

// Map (not a plain object) so inherited Object.prototype keys like
// `&constructor;` or `&toString;` never match as entities.
const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", "\u00a0"],
  ["Tab", "\t"],
  ["NewLine", "\n"],
  ["colon", ":"],
  ["sol", "/"],
  ["bsol", "\\"],
  ["num", "#"],
  ["percnt", "%"],
  ["quest", "?"],
  ["equals", "="],
  ["plus", "+"],
  ["commat", "@"],
  ["lpar", "("],
  ["rpar", ")"],
  ["lsqb", "["],
  ["rsqb", "]"],
  ["lcub", "{"],
  ["rcub", "}"],
  ["verbar", "|"],
  ["semi", ";"],
  ["comma", ","],
  ["period", "."],
  ["excl", "!"],
  ["ast", "*"],
  ["dollar", "$"],
  ["Hat", "^"],
  ["lowbar", "_"],
  ["grave", "`"],
  ["tilde", "~"],
  ["ndash", "\u2013"],
  ["mdash", "\u2014"],
  ["lsquo", "\u2018"],
  ["rsquo", "\u2019"],
  ["ldquo", "\u201c"],
  ["rdquo", "\u201d"],
  ["hellip", "\u2026"],
  ["copy", "\u00a9"],
  ["reg", "\u00ae"],
  ["trade", "\u2122"],
]);

let entityDecoderEl: HTMLTextAreaElement | null = null;

function decodeNamedEntity(name: string, match: string): string {
  const known = NAMED_ENTITIES.get(name);
  if (known !== undefined) return known;
  if (typeof document === "undefined" || typeof document.createElement !== "function") {
    return match;
  }
  if (!entityDecoderEl || entityDecoderEl.ownerDocument !== document) {
    entityDecoderEl = document.createElement("textarea");
  }
  entityDecoderEl.innerHTML = match;
  const decoded = entityDecoderEl.value;
  // HTML5 legacy prefix decoding leaves the original trailing `;` intact (e.g.
  // `&notit;` → `¬it;`). Since `&semi;` is already in NAMED_ENTITIES, any
  // decoded string still ending in `;` is a partial/unrecognized match.
  return decoded.endsWith(";") ? match : decoded;
}

function decodeNumericEntity(raw: string, radix: 10 | 16): string {
  const code = Number.parseInt(raw, radix);
  if (
    !Number.isFinite(code) ||
    code <= 0 ||
    code > 0x10ffff ||
    (code >= 0xd800 && code <= 0xdfff)
  ) {
    return "\uFFFD";
  }
  return String.fromCodePoint(code);
}

const DESTINATION_TOKEN =
  /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])|&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]+));/g;

/** Single-pass CommonMark destination decoding: backslash-escaped ASCII
 *  punctuation and HTML character references are decoded together so an escaped
 *  literal like `\&amp;` becomes `&amp;` rather than `&`. */
export function decodeMarkdownDestination(raw: string): string {
  return raw.replace(
    DESTINATION_TOKEN,
    (match, escaped?: string, dec?: string, hex?: string, named?: string) => {
      if (escaped !== undefined) return escaped;
      if (dec !== undefined) return decodeNumericEntity(dec, 10);
      if (hex !== undefined) return decodeNumericEntity(hex, 16);
      if (named !== undefined) return decodeNamedEntity(named, match);
      return match;
    },
  );
}

/** Trim CriticMarkup delimiters and trailing sentence punctuation from a bare GFM URL. */
function trimBareUrl(raw: string): string {
  let end = raw.length;
  const criticAt = raw.search(CRITIC_DELIMITER);
  if (criticAt >= 0) {
    end = criticAt;
    if (end > 0 && raw[end - 1] === ")" && !raw.slice(0, end - 1).includes("(")) {
      end -= 1;
    }
  }
  while (end > 0) {
    const last = raw[end - 1];
    if (last && ".,;:!?'\"".includes(last)) {
      end -= 1;
      continue;
    }
    if (last === ")") {
      const slice = raw.slice(0, end);
      const opens = slice.split("(").length - 1;
      const closes = slice.split(")").length - 1;
      if (closes > opens) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return raw.slice(0, end);
}

/** Validate an explicit external URL (`http:`, `https:`, `mailto:`). */
function resolveExternalHref(raw: string): { href: string; displayUrl: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed) || !EXPLICIT_SCHEME.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return { href: parsed.href, displayUrl: trimmed };
    }
    return null;
  } catch {
    return null;
  }
}

/** Validate a bare GFM URL (`https://…`, `http://…`, `mailto:…`, `www.…`, or `user@host`). */
function resolveBareExternalHref(raw: string): { href: string; displayUrl: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return null;
  // Handle explicit schemes first so bare `mailto:hi@example.com` (or an unsafe
  // scheme containing `@`) is never prefixed with a second `mailto:`.
  if (EXPLICIT_SCHEME.test(trimmed)) return resolveExternalHref(trimmed);
  if (/^www\./i.test(trimmed)) {
    const resolved = resolveExternalHref(`https://${trimmed}`);
    return resolved ? { href: resolved.href, displayUrl: trimmed } : null;
  }
  if (EMAIL_ADDRESS.test(trimmed)) {
    const resolved = resolveExternalHref(`mailto:${trimmed}`);
    return resolved ? { href: resolved.href, displayUrl: trimmed } : null;
  }
  return null;
}

/** Classify a Markdown link destination: safe external URL (openable), safe
 *  relative/fragment destination (styled only), or unsafe/invalid (null). */
function classifyDestination(
  rawInput: string,
): { href: string | null; displayUrl: string } | null {
  const raw = decodeMarkdownDestination(unwrapAngleBrackets(rawInput.trim())).trim();
  if (!raw || CONTROL_CHARS.test(raw)) return null;
  if (EXPLICIT_SCHEME.test(raw)) return resolveExternalHref(raw);
  try {
    new URL(raw, "https://acm.invalid/");
    return { href: null, displayUrl: raw };
  } catch {
    return null;
  }
}

function enclosingLinkAncestor(node: SyntaxNode): SyntaxNode | null {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.name === "Link") return cur;
    if (cur.name === "Document" || IGNORED_ANCESTORS.has(cur.name)) return null;
  }
  return null;
}

function isOwnedByEnclosingLink(
  state: EditorState,
  node: SyntaxNode,
  defs?: ReadonlyMap<string, string>,
): boolean {
  const link = enclosingLinkAncestor(node);
  if (!link) return false;
  const marks = link.getChildren("LinkMark");
  if (
    marks.length >= 3 &&
    state.doc.sliceString(marks[2].from, marks[2].to) === "(" &&
    node.from >= marks[2].to
  ) {
    return true;
  }
  return resolveLinkNode(state, link, defs ?? collectLinkDefinitions(state)) !== null;
}

/** Resolve a lezer `Link` node (inline or reference) against document definitions.
 *  Resolution intentionally follows `@lezer/markdown`'s AST so the editor agrees
 *  with ACM's other Markdown surfaces (tables, print, comment placement) rather
 *  than maintaining a parallel inline parser for upstream lezer's single-pass
 *  limit on unescaped nested brackets (`[see [note]](url)`). */
export function resolveLinkNode(
  state: EditorState,
  node: SyntaxNode,
  defs: ReadonlyMap<string, string>,
): ResolvedLink | null {
  if (node.name !== "Link") return null;
  const marks = node.getChildren("LinkMark");
  if (marks.length < 2) return null;

  // Inline link `[text](url)` has `(` as the third LinkMark.
  if (marks.length >= 3 && state.doc.sliceString(marks[2].from, marks[2].to) === "(") {
    // Only the URL after `(` is the destination; the link text itself may contain a bare URL.
    const urlNode = node.getChildren("URL").find((child) => child.from >= marks[2].to);
    if (!urlNode) return null; // `[text]()` has no destination
    const dest = classifyDestination(state.doc.sliceString(urlNode.from, urlNode.to));
    return dest ? { from: node.from, to: node.to, ...dest } : null;
  }

  // Reference link: full `[text][label]`, collapsed `[label][]`, or shortcut `[label]`.
  const tree = syntaxTree(state);
  const labelNode = node.getChild("LinkLabel");
  let rawLabel: string;
  if (labelNode && labelNode.to - labelNode.from > 2) {
    rawLabel = extractLabelText(state.doc, tree, labelNode.from + 1, labelNode.to - 1);
  } else {
    rawLabel = extractLabelText(state.doc, tree, marks[0].to, marks[1].from);
  }
  const normalized = normalizeLinkLabel(rawLabel);
  if (!normalized) return null;

  const defUrl = defs.get(normalized);
  if (defUrl === undefined) return null;

  const dest = classifyDestination(defUrl);
  return dest ? { from: node.from, to: node.to, ...dest } : null;
}

/** Resolve a lezer `Autolink` node (`<https://…>`, `<mailto:…>`, `<user@host>`). */
export function resolveAutolinkNode(
  state: EditorState,
  node: SyntaxNode,
  defs?: ReadonlyMap<string, string>,
): ResolvedExternalLink | null {
  if (node.name !== "Autolink") return null;
  // CommonMark forbids links inside links: an autolink inside a resolved Link's
  // label belongs to the enclosing Link, not a separate nested link.
  if (isOwnedByEnclosingLink(state, node, defs)) return null;
  const urlNode = node.getChild("URL");
  if (!urlNode) return null;
  const raw = state.doc.sliceString(urlNode.from, urlNode.to).trim();
  const resolved = EXPLICIT_SCHEME.test(raw)
    ? resolveExternalHref(raw)
    : AUTOLINK_EMAIL.test(raw)
      ? (() => {
          const mailto = resolveExternalHref(`mailto:${raw}`);
          return mailto ? { href: mailto.href, displayUrl: raw } : null;
        })()
      : null;
  return resolved ? { from: node.from, to: node.to, ...resolved } : null;
}

/** Resolve a standalone GFM `URL` node in prose or inside a `LinkReference` definition. */
export function resolveUrlNode(
  state: EditorState,
  node: SyntaxNode,
  defs?: ReadonlyMap<string, string>,
): ResolvedExternalLink | null {
  if (node.name !== "URL") return null;
  const parentName = node.parent?.name;
  if (parentName === "Autolink" || parentName === "Image") return null;
  // Inside a real link (even nested in **bold**, *italic*, etc.), the enclosing
  // Link owns styling and navigation. Inside an unresolved bracketed note like
  // `[**Note https://example.com**]`, a bare URL in the text still resolves.
  if (isOwnedByEnclosingLink(state, node, defs)) return null;

  const raw = state.doc.sliceString(node.from, node.to);
  if (parentName === "LinkReference") {
    const angle = raw.startsWith("<") && raw.endsWith(">");
    const inner = decodeMarkdownDestination(angle ? raw.slice(1, -1) : raw).trim();
    const resolved = resolveExternalHref(inner);
    if (!resolved) return null;
    return {
      from: angle ? node.from + 1 : node.from,
      to: angle ? node.to - 1 : node.to,
      ...resolved,
    };
  }

  const trimmed = trimBareUrl(raw);
  if (!trimmed) return null;
  const resolved = resolveBareExternalHref(trimmed);
  if (!resolved) return null;
  return {
    from: node.from,
    to: node.from + trimmed.length,
    ...resolved,
  };
}

/** Hover tooltip text explaining how to follow an external prose link. */
export function linkHoverTitle(displayUrl: string, mac = isMac): string {
  return `${mac ? "⌘" : "Ctrl"}-click to open ${displayUrl}`;
}

/** Style decoration for a resolved Markdown link (openable links carry the hover hint). */
export function linkMarkDecoration(resolved: ResolvedLink): Decoration {
  if (resolved.href) {
    return Decoration.mark({
      class: "cm-md-link cm-md-link-openable",
      attributes: { title: linkHoverTitle(resolved.displayUrl) },
    });
  }
  return Decoration.mark({ class: "cm-md-link" });
}

function hasIgnoredAncestor(node: SyntaxNode | null): boolean {
  for (let cur = node; cur; cur = cur.parent) {
    if (IGNORED_ANCESTORS.has(cur.name)) return true;
  }
  return false;
}

function resolveLinkFromNode(
  state: EditorState,
  start: SyntaxNode | null,
  pos: number,
  defs: ReadonlyMap<string, string>,
): ResolvedExternalLink | null {
  if (!start || hasIgnoredAncestor(start)) return null;
  for (let cur: SyntaxNode | null = start; cur; cur = cur.parent) {
    if (cur.name === "Link") {
      const resolved = resolveLinkNode(state, cur, defs);
      if (resolved?.href && pos >= resolved.from && pos <= resolved.to) {
        return { ...resolved, href: resolved.href };
      }
      return null;
    }
    if (cur.name === "Autolink") {
      const resolved = resolveAutolinkNode(state, cur, defs);
      if (resolved && pos >= resolved.from && pos <= resolved.to) return resolved;
      continue;
    }
    if (cur.name === "URL") {
      const resolved = resolveUrlNode(state, cur, defs);
      if (resolved && pos >= resolved.from && pos <= resolved.to) return resolved;
      // Keep walking up in case this URL sits inside an Autolink, Link (possibly
      // nested under StrongEmphasis/Emphasis/etc.), or Image-in-Link.
      continue;
    }
  }
  return null;
}

/** Resolve the followable external link covering document offset `pos`, or null. */
export function resolveLinkAtPos(state: EditorState, pos: number): ResolvedExternalLink | null {
  if (pos < 0 || pos > state.doc.length) return null;
  const standaloneInsertions = state.field(standaloneInsertionTokensField, false) ?? [];
  if (standaloneInsertions.some((ins) => ins.from <= pos && pos <= ins.to)) return null;

  const tree = syntaxTree(state);
  const defs = collectLinkDefinitions(state);
  return (
    resolveLinkFromNode(state, tree.resolveInner(pos, 1), pos, defs) ??
    (pos > 0 ? resolveLinkFromNode(state, tree.resolveInner(pos, -1), pos, defs) : null)
  );
}

export function openExternalLink(href: string): void {
  window.open(href, "_blank", "noopener,noreferrer");
}

function targetElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== "object") return null;
  if ("closest" in target && typeof target.closest === "function") return target as Element;
  if ("parentElement" in target) {
    const parent = (target as { parentElement: unknown }).parentElement;
    if (parent && typeof parent === "object" && "closest" in parent && typeof parent.closest === "function") {
      return parent as Element;
    }
  }
  return null;
}

function isFollowModifier(event: MouseEvent): boolean {
  return event.button === 0 && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
}

function linkAtPointerEvent(event: MouseEvent, view: EditorView): ResolvedExternalLink | null {
  if (!isFollowModifier(event)) return null;
  const el = targetElement(event.target);
  if (!el || el.closest(IGNORED_LINK_HOST_SELECTOR) || !el.closest(".cm-md-link")) return null;
  const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
  if (pos == null) return null;
  return resolveLinkAtPos(view.state, pos);
}

/** Raw DOM event handler map used by `proseLinkHandler` (exported for direct testing). */
export function proseLinkEventHandlers(open: (href: string) => void = openExternalLink) {
  return {
    mousedown(event: MouseEvent, view: EditorView) {
      if (!linkAtPointerEvent(event, view)) return false;
      event.preventDefault();
      return true;
    },
    click(event: MouseEvent, view: EditorView) {
      const resolved = linkAtPointerEvent(event, view);
      if (!resolved) return false;
      event.preventDefault();
      open(resolved.href);
      return true;
    },
  };
}

/** Cmd/Ctrl-click handler for prose links. Prevents cursor jump on mousedown so
 *  raw Markdown syntax never shifts under the pointer, then opens in a new tab
 *  on click. Plain click falls through to normal cursor placement. */
export function proseLinkHandler(open: (href: string) => void = openExternalLink): Extension {
  return EditorView.domEventHandlers(proseLinkEventHandlers(open));
}

/** Tracks Cmd/Ctrl while held so openable prose links switch to pointer cursor. */
export const modKeyHoverPlugin = ViewPlugin.fromClass(
  class {
    private readonly onKey: (event: KeyboardEvent) => void;
    private readonly onMove: (event: MouseEvent) => void;
    private readonly onClear: () => void;

    constructor(private readonly view: EditorView) {
      this.onKey = (event) => {
        this.view.dom.classList.toggle("cm-mod-held", event.metaKey || event.ctrlKey);
      };
      this.onMove = (event) => {
        this.view.dom.classList.toggle("cm-mod-held", event.metaKey || event.ctrlKey);
      };
      this.onClear = () => {
        this.view.dom.classList.remove("cm-mod-held");
      };
      if (typeof window !== "undefined") {
        window.addEventListener("keydown", this.onKey);
        window.addEventListener("keyup", this.onKey);
        window.addEventListener("blur", this.onClear);
        this.view.dom.addEventListener("mousemove", this.onMove);
      }
    }

    destroy() {
      if (typeof window !== "undefined") {
        window.removeEventListener("keydown", this.onKey);
        window.removeEventListener("keyup", this.onKey);
        window.removeEventListener("blur", this.onClear);
        this.view.dom.removeEventListener("mousemove", this.onMove);
      }
      this.view.dom.classList.remove("cm-mod-held");
    }
  },
);
