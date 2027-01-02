// ── The table of contents ─────────────────────────────────────────────────────
// The document's headings as they read now, before any pending change is decided (#134).
// The marks are taken out first and the headings read from the plain text that is left, so
// a mark can never be mistaken for part of a heading or of a code block.

import { replacedTextOffset, scanTokens } from "./criticmarkup";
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

/** A run of the document's text without marks: where it is, and whether it is only proposed. */
interface Run {
  text: string;
  from: number;
  added: boolean;
}

/** Deleted and replaced words are still there, comments are not, added words are flagged. */
function runsOf(source: string, tokens: readonly CritToken[], offset: number): Run[] {
  const runs: Run[] = [];
  const add = (text: string, from: number, added = false) => {
    if (text) runs.push({ text, from: offset + from, added });
  };
  let at = 0;
  for (const token of tokens) {
    if (token.from < at) continue;
    add(source.slice(at, token.from), at);
    const inner = token.from + 3;
    if (token.type === "delete") add(token.inner, inner);
    else if (token.type === "insert") add(token.inner, inner, true);
    else if (token.type === "substitute") add(token.oldText, token.from + replacedTextOffset(token));
    else if (token.type === "highlight") runs.push(...runsOf(token.inner, scanTokens(token.inner), offset + inner));
    at = token.to;
  }
  add(source.slice(at), at);
  return runs;
}

const LINE = /^(?: {0,3}(`{3,}|~{3,})(.*)|(#{1,6})[ \t]+(.+))$/gm;

/** The headings in the text of `runs`, read as plain Markdown. A heading without words is left out. */
function headingsIn(runs: readonly Run[]): Heading[] {
  const starts: number[] = [];
  let length = 0;
  for (const run of runs) {
    starts.push(length);
    length += run.text.length;
  }
  const headings: Heading[] = [];
  let fence = "";
  let first = 0; // the run the current line starts in
  for (const line of runs.map((run) => run.text).join("").matchAll(LINE)) {
    const [, mark, info, hashes, words] = line;
    if (mark) {
      if (!fence) fence = mark[0] === "~" || !info.includes("`") ? mark : "";
      else if (mark[0] === fence[0] && mark.length >= fence.length && !info.trim()) fence = "";
      continue;
    }
    if (fence || !words.trim()) continue; // a `# comment` in a code block
    while (first + 1 < runs.length && starts[first + 1] <= line.index) first++;
    const end = line.index + line[0].length;
    const start = end - words.trimStart().length;
    let added = true;
    for (let i = first; added && i < runs.length && starts[i] < end; i++) {
      const part = runs[i].text.slice(Math.max(0, start - starts[i]), Math.max(0, end - starts[i]));
      added = runs[i].added || !part.trim();
    }
    headings.push({ level: hashes.length, text: words.trim(), from: runs[first].from + line.index - starts[first], added });
  }
  return headings;
}

export function documentHeadings(doc: string, tokens: readonly CritToken[]): Heading[] {
  const runs = runsOf(doc, tokens, 0);
  const there = headingsIn(runs.filter((run) => !run.added));
  if (!runs.some((run) => run.added)) return there;
  const proposed = headingsIn(runs).filter((heading) => heading.added);
  return [...there, ...proposed].sort((a, b) => a.from - b.from);
}

/** The heading whose section holds `pos`: the last one at or before it. */
export function headingAt(headings: readonly Heading[], pos: number): number | null {
  let low = 0;
  let high = headings.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (headings[middle].from <= pos) low = middle + 1;
    else high = middle;
  }
  return low > 0 ? headings[low - 1].from : null;
}

/** The headings there is room for a bar each: in a very long document the deepest levels
 *  go first, and the top level stays however many it has. */
export function railHeadings(headings: readonly Heading[], room: number): readonly Heading[] {
  let shown = headings;
  while (shown.length > room) {
    const deepest = Math.max(...shown.map((h) => h.level));
    const fewer = shown.filter((h) => h.level < deepest);
    if (fewer.length === 0) break;
    shown = fewer;
  }
  return shown;
}
