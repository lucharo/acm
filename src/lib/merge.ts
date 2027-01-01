// ── 3-way line merge (the two-writer safety net) ──────────────────────────────
// ACM has two writers — the human's editor (full-document saves) and the `acm`
// agent verbs (direct file rewrites). When they touch the doc concurrently a plain
// last-write-wins overwrite DESTROYS one side's content (issue #38: a stale editor
// autosave clobbered an agent's just-written card). This module is the missing
// primitive: a line-based diff3 that keeps BOTH sides when their edits are disjoint
// and reports an honest conflict only when they touch the SAME lines.
//
// Why line-based: it's the granularity `git merge-file`/`diff3` use, and it can
// never garble the inside of a line by interleaving two edits — the failure mode
// that silently corrupts prose. The price is that two edits to the SAME line read
// as a conflict even if textually disjoint; that is SAFE (a false conflict loses
// nothing) for an agent write, which retries. The human editor's save cannot
// retry its way out of one, so it uses `mergeKeepingBoth` (#88).
//
// Used identically on both ends (it's pure, isomorphic TS): the server merges every
// write through it (server.ts), and the editor uses it to rebase its in-flight
// buffer onto a server-merged result without dropping the keystrokes typed during
// the save round-trip (useDocSync.ts).

import { scanTokens } from "./criticmarkup";

/** How many recent document versions the server can still merge from. */
export const KEEP_VERSIONS = 32;

/** Split preserving exact bytes: `s.split("\n")` ↔ `parts.join("\n")` round-trips
 *  perfectly, including a trailing newline (→ a final "" element) or its absence. */
function lines(s: string): string[] {
  return s.split("\n");
}

/** Equality of two line slices. */
function sameLines(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Longest common subsequence of two line arrays, returned as matched index pairs
 *  [oi, xi] in increasing order. Straightforward O(n·m) DP + backtrack — chosen for
 *  obvious correctness over cleverness; ACM docs are prose (hundreds–thousands of
 *  lines), well within budget. */
function lcsPairs(o: string[], x: string[]): Array<[number, number]> {
  const n = o.length;
  const m = x.length;
  // dp[i][j] = LCS length of o[i:] and x[j:].
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = o[i] === x[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (o[i] === x[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

interface Hunk {
  side: "a" | "b";
  oStart: number; // start in base (o)
  oLen: number; // length in base
  sideStart: number; // start in the side buffer (a or b)
  sideLen: number; // length in the side buffer
}

/** Differing regions between base `o` and variant `x`, as the gaps between LCS
 *  matches (and the head/tail beyond the first/last match). */
function diffHunks(o: string[], x: string[], side: "a" | "b"): Hunk[] {
  const pairs = lcsPairs(o, x);
  const hunks: Hunk[] = [];
  let oi = 0;
  let xi = 0;
  const push = (oStart: number, oEnd: number, xStart: number, xEnd: number) => {
    if (oEnd > oStart || xEnd > xStart) {
      hunks.push({ side, oStart, oLen: oEnd - oStart, sideStart: xStart, sideLen: xEnd - xStart });
    }
  };
  for (const [po, px] of pairs) {
    push(oi, po, xi, px);
    oi = po + 1;
    xi = px + 1;
  }
  push(oi, o.length, xi, x.length);
  return hunks;
}

type Region =
  | { stable: true; buffer: "o" | "a" | "b"; start: number; len: number }
  | { stable: false; aStart: number; aLen: number; oStart: number; oLen: number; bStart: number; bLen: number };

/** Align mine (a) and theirs (b) against base (o) into stable runs (taken verbatim
 *  from one buffer) and unstable runs (both sides changed → needs reconciliation).
 *  Mirrors the classic diff3 region algorithm: collect both sides' hunks, sort by
 *  base position, and coalesce hunks whose base ranges touch into one region. */
function regions(a: string[], o: string[], b: string[]): Region[] {
  const hunks = [...diffHunks(o, a, "a"), ...diffHunks(o, b, "b")].sort(
    (p, q) => p.oStart - q.oStart || (p.side < q.side ? -1 : 1),
  );

  const out: Region[] = [];
  let cur = 0; // pointer into base
  const emitStableBase = (end: number) => {
    if (end > cur) out.push({ stable: true, buffer: "o", start: cur, len: end - cur });
    cur = end;
  };

  let idx = 0;
  while (idx < hunks.length) {
    const first = hunks[idx++];
    const regionStart = first.oStart;
    let regionEnd = first.oStart + first.oLen;
    const group: Hunk[] = [first];
    emitStableBase(regionStart);
    // Coalesce every later hunk whose base range overlaps OR TOUCHES this region (`<=`).
    // Touching is deliberately included: line-based diff3 over prose treats edits to
    // ADJACENT lines and competing same-anchor insertions CONSERVATIVELY as one conflict
    // region rather than risk corrupting text by interleaving them. A false conflict is
    // SAFE; a wrong merge is not — and a stricter `<` was shown to silently duplicate AND
    // drop lines on duplicate-line transpositions (git conflicts on those too). Two
    // same-side hunks never coalesce (diffHunks separates them by ≥1 common line), so a
    // multi-hunk group always spans BOTH sides → a genuine conflict.
    while (idx < hunks.length && hunks[idx].oStart <= regionEnd) {
      const next = hunks[idx++];
      regionEnd = Math.max(regionEnd, next.oStart + next.oLen);
      group.push(next);
    }

    if (group.length === 1) {
      // Only one side changed here → take that side's lines verbatim (a pure
      // deletion has sideLen 0 and emits nothing).
      if (first.sideLen > 0) out.push({ stable: true, buffer: first.side, start: first.sideStart, len: first.sideLen });
    } else {
      // Both sides changed overlapping base lines. Map the region's base bounds onto
      // each side via the constant offset of its first/last hunk (base lines outside
      // a side's hunks are common, so they map 1:1).
      const sideBounds = (s: "a" | "b") => {
        const hs = group.filter((h) => h.side === s);
        const f = hs[0];
        const l = hs[hs.length - 1];
        const start = f.sideStart - (f.oStart - regionStart);
        const end = l.sideStart + l.sideLen + (regionEnd - (l.oStart + l.oLen));
        return { start, len: end - start };
      };
      const av = sideBounds("a");
      const bv = sideBounds("b");
      out.push({
        stable: false,
        aStart: av.start,
        aLen: av.len,
        oStart: regionStart,
        oLen: regionEnd - regionStart,
        bStart: bv.start,
        bLen: bv.len,
      });
    }
    cur = regionEnd;
  }
  emitStableBase(o.length);
  return out;
}

export interface MergeResult {
  /** True when no region needed a human decision. `result` is authoritative only
   *  when clean — never write `result` on a conflict. */
  clean: boolean;
  result: string;
}

/**
 * 3-way merge of `mine` and `theirs` against their common ancestor `base`.
 * Disjoint edits (different lines) both survive; edits to the SAME line(s) that
 * differ between the two sides are reported as `clean: false`.
 */
export function merge3(mine: string, base: string, theirs: string): MergeResult {
  // Fast paths — also make the no-op and one-sided cases exact and cheap.
  if (mine === theirs) return { clean: true, result: mine };
  if (base === theirs) return { clean: true, result: mine }; // only `mine` moved
  if (base === mine) return { clean: true, result: theirs }; // only `theirs` moved

  const m = mergeTokens(lines(mine), lines(base), lines(theirs), () => null);
  return { clean: m.clean, result: m.tokens.join("\n") };
}

/** diff3 over any token arrays. Each unstable region (both sides changed it,
 * differently) goes to `onConflict`: its tokens resolve it, `null` leaves it a
 * conflict (mine's tokens stand in, and the result is not clean). */
function mergeTokens(
  a: string[],
  o: string[],
  b: string[],
  onConflict: (mine: string[], base: string[], theirs: string[]) => string[] | null,
): { clean: boolean; tokens: string[] } {
  let clean = true;
  const merged: string[] = [];
  for (const r of regions(a, o, b)) {
    if (r.stable) {
      const buf = r.buffer === "a" ? a : r.buffer === "b" ? b : o;
      for (let k = 0; k < r.len; k++) merged.push(buf[r.start + k]);
      continue;
    }
    const aSlice = a.slice(r.aStart, r.aStart + r.aLen);
    const bSlice = b.slice(r.bStart, r.bStart + r.bLen);
    const oSlice = o.slice(r.oStart, r.oStart + r.oLen);
    if (sameLines(aSlice, bSlice)) {
      merged.push(...aSlice); // both made the identical change
    } else if (sameLines(aSlice, oSlice)) {
      merged.push(...bSlice); // a == base here → only b really changed
    } else if (sameLines(bSlice, oSlice)) {
      merged.push(...aSlice); // b == base here → only a really changed
    } else {
      const resolved = onConflict(aSlice, oSlice, bSlice);
      if (resolved === null) {
        clean = false;
        merged.push(...aSlice); // tentative only; result is ignored when !clean
      } else {
        merged.push(...resolved);
      }
    }
  }
  return { clean, tokens: merged };
}

/** Words and whitespace runs, with each CriticMarkup construct ONE token, so
 * an inline merge never splits a word or moves prose into (or out of) a
 * comment or change. */
function inlineTokens(text: string): string[] {
  const words = (part: string) => part.split(/(\s+)/).filter((token) => token !== "");
  const tokens: string[] = [];
  let at = 0;
  for (const construct of scanTokens(text)) {
    if (construct.from < at) continue; // nested inside the previous construct
    tokens.push(...words(text.slice(at, construct.from)));
    tokens.push(text.slice(construct.from, construct.to));
    at = construct.to;
  }
  tokens.push(...words(text.slice(at)));
  return tokens;
}

// The word-level merge of a clashing region is quadratic in its length; past
// this many characters per side it is skipped and both versions are kept.
const MAX_INLINE_MERGE_CHARS = 4000;

/**
 * The human editor's save (#88): a 3-way merge that always produces a document
 * keeping BOTH sides, so a same-line clash with an agent write can never stall
 * the editor's saves. Lines merge as in merge3. A clashing line region is then
 * merged word by word (review markup kept whole): edits to different words both apply, and two
 * insertions at the same point keep the agent's text first (a comment attaches
 * to the text before it, the human's words follow). Only when both rewrote the
 * same words are both versions of the lines kept, the human's first, for
 * the human to tidy. Nothing either side wrote is dropped.
 */
export function mergeKeepingBoth(mine: string, base: string, theirs: string): string {
  const m = mergeTokens(units(mine), units(base), units(theirs), (aUnits, oUnits, bUnits) => {
    // A save re-sent after its first merge already landed: theirs holds mine.
    if (containsRun(bUnits, aUnits)) return bUnits;
    // Whole lines inserted at one place: keep them as lines, the agent's first.
    if (oUnits.length === 0) return [...bUnits, ...aUnits];
    // Theirs kept these base lines and only added lines before or after them
    // (an earlier keep-both): mine's edit applies to those lines.
    if (bUnits.length > oUnits.length) {
      if (containsRunAt(bUnits, oUnits, 0)) return [...aUnits, ...bUnits.slice(oUnits.length)];
      if (containsRunAt(bUnits, oUnits, bUnits.length - oUnits.length)) {
        return [...bUnits.slice(0, bUnits.length - oUnits.length), ...aUnits];
      }
    }
    const a = aUnits.join("\n");
    const o = oUnits.join("\n");
    const b = bUnits.join("\n");
    if (Math.max(a.length, o.length, b.length) <= MAX_INLINE_MERGE_CHARS) {
      const inline = mergeTokens(inlineTokens(a), inlineTokens(o), inlineTokens(b), (ai, oi, bi) => {
        if (oi.length !== 0) return null;
        return containsRun(bi, ai) ? bi : [...bi, ...ai];
      });
      if (inline.clean) return [inline.tokens.join("")];
    }
    return [...aUnits, ...bUnits];
  });
  return m.tokens.join("\n");
}

/** Lines, except that a CriticMarkup construct spanning lines stays in ONE
 * unit (with every line it shares with another such construct), so no merge
 * region can split markup between two kept versions. */
function units(text: string): string[] {
  const lineList = lines(text);
  const lineOf = (pos: number) => {
    let count = 0;
    for (let i = text.indexOf("\n"); i !== -1 && i < pos; i = text.indexOf("\n", i + 1)) count++;
    return count;
  };
  const joins: Array<[number, number]> = [];
  for (const construct of scanTokens(text)) {
    if (!text.slice(construct.from, construct.to).includes("\n")) continue;
    const span: [number, number] = [lineOf(construct.from), lineOf(construct.to)];
    const last = joins.at(-1);
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else joins.push(span);
  }
  const out: string[] = [];
  let line = 0;
  for (const [start, end] of joins) {
    out.push(...lineList.slice(line, start));
    out.push(lineList.slice(start, end + 1).join("\n"));
    line = end + 1;
  }
  out.push(...lineList.slice(line));
  return out;
}

function containsRunAt(haystack: string[], needle: string[], at: number): boolean {
  return at >= 0 && at + needle.length <= haystack.length && needle.every((unit, k) => haystack[at + k] === unit);
}

function containsRun(haystack: string[], needle: string[]): boolean {
  if (needle.length === 0) return false;
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    if (containsRunAt(haystack, needle, i)) return true;
  }
  return false;
}

/**
 * The single contiguous span by which `content` differs from `base`, as a
 * shared-prefix/suffix trim. `from`/`to` are the touched range in `base`. For an edit
 * of SEVERAL separated regions this span covers the untouched text between them too:
 * use `changedSpans` for a cursor guard and `changedFragments` for a containment check.
 */
export function changedSpan(base: string, content: string): { from: number; to: number; inserted: string } {
  let p = 0;
  const max = Math.min(base.length, content.length);
  while (p < max && base.charCodeAt(p) === content.charCodeAt(p)) p++;
  let s = 0;
  while (s < max - p && base.charCodeAt(base.length - 1 - s) === content.charCodeAt(content.length - 1 - s)) s++;
  return { from: p, to: base.length - s, inserted: content.slice(p, content.length - s) };
}

/** One changed place: its range in the base, and `now`, the range that replaced it. */
export interface ChangedPlace {
  from: number;
  to: number;
  now: { from: number; to: number };
}

/**
 * Each separate place where `content` changes `base`, as ranges in `base`: one per run
 * of changed lines, trimmed to what differs in it. The cursor guard compares the caret
 * with each of these, so a write that answers comments all over a document is refused
 * only for a caret in one of its places, not for one anywhere between the first and the
 * last (#82). Two changes on one line stay one place: a card wrapped around a span
 * touches the text inside it.
 */
export function changedSpans(base: string, content: string): ChangedPlace[] {
  if (base === content) return [];
  const o = lines(base);
  const x = lines(content);
  const oStarts = lineStarts(base);
  const xStarts = lineStarts(content);
  return diffHunks(o, x, "a").map((h) => {
    // A last line has no newline of its own: what adds or removes one is the newline
    // before it, so a change that reaches the end takes that newline in.
    const atEnd = h.oStart + h.oLen === o.length && h.oStart > 0 && h.sideStart > 0;
    const start = (text: string, starts: number[], line: number) =>
      atEnd && line < starts.length ? starts[line] - 1 : lineBoundary(text, starts, line);
    const from = start(base, oStarts, h.oStart);
    const to = lineBoundary(base, oStarts, h.oStart + h.oLen);
    const nowFrom = start(content, xStarts, h.sideStart);
    const after = content.slice(nowFrom, lineBoundary(content, xStarts, h.sideStart + h.sideLen));
    const span = changedSpan(base.slice(from, to), after);
    const now = { from: nowFrom + span.from, to: nowFrom + span.from + span.inserted.length };
    return { from: from + span.from, to: from + span.to, now };
  });
}

/**
 * The content-side text of each line-hunk by which `content` differs from `base` —
 * one entry per contiguous changed region, pure deletions (no new lines) omitted.
 *
 * This is the containment guard for agent writes: after a clean merge EACH fragment
 * must still be present. Using per-hunk fragments (not one contiguous span) means a
 * multi-region agent edit isn't falsely rejected just because the human concurrently
 * edited the untouched text BETWEEN the agent's regions — `merge3` keeps all three,
 * and each agent fragment still appears, so the guard passes as it should.
 */
export function changedFragments(base: string, content: string): string[] {
  if (base === content) return [];
  const o = lines(base);
  const x = lines(content);
  return diffHunks(o, x, "a")
    .filter((h) => h.sideLen > 0)
    .map((h) => x.slice(h.sideStart, h.sideStart + h.sideLen).join("\n"));
}

/** One exact changed region, expressed in both the old and new documents. */
export interface TextChangeHunk {
  beforeFrom: number;
  beforeTo: number;
  afterFrom: number;
  afterTo: number;
}

type CharacterEdit = "equal" | "delete" | "insert";

/** Myers diff over UTF-16 code units (the same offsets CodeMirror uses). Large
 * rewrites deliberately fall back to one conservative range instead of building
 * an unbounded trace; ordinary prose edits stay exact down to the changed text. */
function characterEdits(before: string, after: string, maxDistance = 512): CharacterEdit[] | null {
  const n = before.length;
  const m = after.length;
  const limit = Math.min(n + m, maxDistance);
  let frontier = new Map<number, number>([[1, 0]]);
  const trace: Map<number, number>[] = [];

  for (let distance = 0; distance <= limit; distance++) {
    trace.push(new Map(frontier));
    const next = new Map(frontier);
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const down = frontier.get(diagonal + 1) ?? Number.NEGATIVE_INFINITY;
      const right = frontier.get(diagonal - 1) ?? Number.NEGATIVE_INFINITY;
      let x = diagonal === -distance || (diagonal !== distance && right < down)
        ? Math.max(0, down)
        : Math.max(0, right + 1);
      let y = x - diagonal;
      while (x < n && y < m && before.charCodeAt(x) === after.charCodeAt(y)) {
        x++;
        y++;
      }
      next.set(diagonal, x);
      if (x >= n && y >= m) {
        const edits: CharacterEdit[] = [];
        let bx = n;
        let ay = m;
        for (let d = distance; d >= 0; d--) {
          const prior = trace[d];
          const k = bx - ay;
          const priorDown = prior.get(k + 1) ?? Number.NEGATIVE_INFINITY;
          const priorRight = prior.get(k - 1) ?? Number.NEGATIVE_INFINITY;
          const previousK = k === -d || (k !== d && priorRight < priorDown) ? k + 1 : k - 1;
          const previousX = Math.max(0, prior.get(previousK) ?? 0);
          const previousY = previousX - previousK;
          while (bx > previousX && ay > previousY) {
            edits.push("equal");
            bx--;
            ay--;
          }
          if (d === 0) break;
          if (bx === previousX) {
            edits.push("insert");
            ay--;
          } else {
            edits.push("delete");
            bx--;
          }
        }
        return edits.reverse();
      }
    }
    frontier = next;
  }
  return null;
}

function characterChangeHunks(
  before: string,
  after: string,
  beforeOffset: number,
  afterOffset: number,
): TextChangeHunk[] {
  let prefix = 0;
  const maxPrefix = Math.min(before.length, after.length);
  while (prefix < maxPrefix && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;

  let suffix = 0;
  const maxSuffix = maxPrefix - prefix;
  while (
    suffix < maxSuffix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix++;
  }

  const oldMiddle = before.slice(prefix, before.length - suffix);
  const newMiddle = after.slice(prefix, after.length - suffix);
  if (oldMiddle.length === 0 && newMiddle.length === 0) return [];
  const edits = characterEdits(oldMiddle, newMiddle);
  if (!edits) {
    return [{
      beforeFrom: beforeOffset + prefix,
      beforeTo: beforeOffset + before.length - suffix,
      afterFrom: afterOffset + prefix,
      afterTo: afterOffset + after.length - suffix,
    }];
  }

  const hunks: TextChangeHunk[] = [];
  let oldPos = prefix;
  let newPos = prefix;
  let open: TextChangeHunk | null = null;
  const close = () => {
    if (open) hunks.push(open);
    open = null;
  };
  for (const edit of edits) {
    if (edit === "equal") {
      close();
      oldPos++;
      newPos++;
      continue;
    }
    open ??= {
      beforeFrom: beforeOffset + oldPos,
      beforeTo: beforeOffset + oldPos,
      afterFrom: afterOffset + newPos,
      afterTo: afterOffset + newPos,
    };
    if (edit === "delete") {
      oldPos++;
      open.beforeTo = beforeOffset + oldPos;
    } else {
      newPos++;
      open.afterTo = afterOffset + newPos;
    }
  }
  close();
  return hunks;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function lineBoundary(text: string, starts: number[], line: number): number {
  if (line <= 0) return 0;
  if (line >= starts.length) return text.length;
  return starts[line];
}

const MAX_TEXT_CHANGE_LINE_CELLS = 250_000;

/** Exact changed ranges between two document states. Line LCS keeps the search
 * bounded to changed paragraphs; a character diff inside each line hunk preserves
 * independently-authored edits even when they share one Markdown line. Large
 * rewrites use the bounded character diff instead of allocating an unbounded
 * quadratic line matrix; that diff itself falls back to one conservative range
 * when its edit-distance budget is exceeded. */
export function textChangeHunks(
  before: string,
  after: string,
  maxLineDiffCells = MAX_TEXT_CHANGE_LINE_CELLS,
): TextChangeHunk[] {
  if (before === after) return [];
  const oldLines = lines(before);
  const newLines = lines(after);
  const oldStarts = lineStarts(before);
  const newStarts = lineStarts(after);

  let prefixLines = 0;
  while (
    prefixLines < oldLines.length &&
    prefixLines < newLines.length &&
    oldLines[prefixLines] === newLines[prefixLines]
  ) {
    prefixLines++;
  }
  let suffixLines = 0;
  while (
    suffixLines < oldLines.length - prefixLines &&
    suffixLines < newLines.length - prefixLines &&
    oldLines[oldLines.length - 1 - suffixLines] === newLines[newLines.length - 1 - suffixLines]
  ) {
    suffixLines++;
  }

  const oldEndLine = oldLines.length - suffixLines;
  const newEndLine = newLines.length - suffixLines;
  const oldWindow = oldLines.slice(prefixLines, oldEndLine);
  const newWindow = newLines.slice(prefixLines, newEndLine);
  const beforeWindowFrom = lineBoundary(before, oldStarts, prefixLines);
  const beforeWindowTo = lineBoundary(before, oldStarts, oldEndLine);
  const afterWindowFrom = lineBoundary(after, newStarts, prefixLines);
  const afterWindowTo = lineBoundary(after, newStarts, newEndLine);

  if (oldWindow.length * newWindow.length > Math.max(0, maxLineDiffCells)) {
    return characterChangeHunks(
      before.slice(beforeWindowFrom, beforeWindowTo),
      after.slice(afterWindowFrom, afterWindowTo),
      beforeWindowFrom,
      afterWindowFrom,
    );
  }

  return diffHunks(oldWindow, newWindow, "a").flatMap((hunk) => {
    const beforeFrom = lineBoundary(before, oldStarts, prefixLines + hunk.oStart);
    const beforeTo = lineBoundary(before, oldStarts, prefixLines + hunk.oStart + hunk.oLen);
    const afterFrom = lineBoundary(after, newStarts, prefixLines + hunk.sideStart);
    const afterTo = lineBoundary(after, newStarts, prefixLines + hunk.sideStart + hunk.sideLen);
    return characterChangeHunks(
      before.slice(beforeFrom, beforeTo),
      after.slice(afterFrom, afterTo),
      beforeFrom,
      afterFrom,
    );
  });
}
