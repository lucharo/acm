// ── The table of contents ─────────────────────────────────────────────────────
// The document's headings as they read now, before any pending change is decided (#134).

import { scanTokens } from "./criticmarkup";
import type { CritToken } from "./types";

export interface Heading {
  level: number;
  /** The wording the document has now; a heading that is only proposed has its proposed one. */
  text: string;
  /** Document offset to jump to. */
  from: number;
  /** The whole heading is a pending addition. */
  added: boolean;
}

/** What `[from, to)` reads now: deletions stay, additions and comments are left out. */
function currentText(source: string, tokens: readonly CritToken[], from: number, to: number): string {
  let text = "";
  let at = from;
  for (const token of tokens) {
    if (token.to <= at || token.from >= to) continue;
    text += source.slice(at, Math.max(at, token.from));
    // Of a mark that starts before the heading's line or runs on past it, only what is on it.
    const onLine = (inner: string) => inner.slice(Math.max(0, from - token.from - 3), Math.max(0, to - token.from - 3));
    if (token.type === "delete") text += onLine(token.inner);
    else if (token.type === "substitute") text += onLine(token.oldText);
    else if (token.type === "highlight") {
      const inner = onLine(token.inner);
      text += currentText(inner, scanTokens(inner), 0, inner.length);
    }
    at = token.to;
  }
  return at < to ? text + source.slice(at, to) : text;
}

const LINE = /^(?:(?:\{(?:\+\+|--|~~))? {0,3}(`{3,}|~{3,})(.*)|((?:\{(?:\+\+|--|~~))?)(#{1,6})[ \t]+(.+))$/gm;

export function documentHeadings(doc: string, tokens: readonly CritToken[]): Heading[] {
  const headings: Heading[] = [];
  const blocks = tokens.filter((t) => t.type === "insert" || t.type === "delete" || t.type === "substitute");
  // The code block being read, and where the mark it opened in ends: it never runs past that.
  let fence: { mark: string; end: number } | null = null;
  for (const line of doc.matchAll(LINE)) {
    const [, mark, info, open, hashes, words] = line;
    if (fence && line.index >= fence.end) fence = null;
    if (mark) {
      const after = info.replace(/(?:\+\+|--|~~)\}.*$|~>.*$/, "").trim(); // the end of a mark is no part of it
      if (!fence) {
        const lineEnd = line.index + line[0].length;
        const block = blocks.find((t) => t.from <= line.index && lineEnd < t.to);
        if (mark[0] === "~" || !after.includes("`")) fence = { mark, end: block?.to ?? Infinity };
      } else if (mark[0] === fence.mark[0] && mark.length >= fence.mark.length && !after) fence = null;
      continue;
    }
    if (fence) continue; // a `# comment` in a code block
    const from = line.index + open.length;
    const start = line.index + line[0].length - words.length;
    const end = line.index + line[0].length;
    const block = blocks.find((t) => t.from < from && from < t.to);
    if (open && !block) continue; // `{++# …` that is not a mark
    if (tokens.some((t) => t.type === "comment" && t.from < from && from < t.to)) continue; // quoted in a comment
    const add = (text: string, added: boolean) =>
      headings.push({ level: hashes.length, text: text.trim(), from: line.index, added });
    if (!block) {
      const text = currentText(doc, tokens, start, end);
      const proposed = text.trim() ? undefined : blocks.find((t) => t.type === "insert" && t.from >= start && t.from < end);
      add(proposed?.type === "insert" ? proposed.inner.split("\n")[0] : text, !!proposed);
      continue;
    }
    // The heading is inside a mark that spans lines: a whole section added, removed or replaced.
    const oldEnd = block.type === "substitute" ? block.from + 3 + block.oldText.length : block.to - 3;
    if (from >= oldEnd) continue; // the new side of a replacement, not there yet
    const inner = doc.slice(start, Math.min(end, oldEnd));
    add(currentText(inner, scanTokens(inner), 0, inner.length), block.type === "insert");
  }
  return headings;
}
