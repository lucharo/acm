// Passages put away (#98): taken out of the document, with their comments, and kept in an
// ordinary Markdown file beside it. Here is what a selection takes along, where a passage
// goes back, and how that file is written and read.

import { GFM, parser } from "@lezer/markdown";
import { anchorThreadEnd, groupCards, groupThreads, inLiteral, scanTokens, suggestionAnchorStart, suggestionReplacement, threadAnchorHighlightFor, widenToLiterals, wrappableSpan } from "./criticmarkup";
import { isComment, type CommentToken, type SuggestionToken } from "./types";
import { documentHeadings, type Heading } from "./headings";

export interface Passage {
  id: string;
  /** When it was put away. */
  at: string;
  /** The heading it stood under, "" before the first. */
  under: string;
  /** The headings that one is in, outermost first: a long text has several called "Notes". */
  within?: string[];
  text: string;
  /** The blank space that went with it, so that putting it back changes nothing. */
  lead: string;
  tail: string;
  /** Whole lines, and not a part of a paragraph. */
  block: boolean;
  /** What the document says around the place it left, and where that was. */
  before: string;
  after: string;
  from: number;
}

const AROUND = 80;
const markdown = parser.configure(GFM);
const LABEL = "(?:\\d{1,9}|[a-zA-Z]|[ivxlcdm]{2,15}|[IVXLCDM]{2,15})"; // those listRenumber knows
const MARKERS = new RegExp(`^\\s*(?:#{1,6}\\s+|>\\s?|[-*+]\\s+(?:\\[[ xX]\\]\\s+)?|${LABEL}[.)]\\s+)*$`);

/** A tracked change with the comments of its card, and a highlight that holds nothing else.
 *  When the comments are about more than the change, they stay. */
function wholeChange(content: string, change: { from: number; to: number }, cardEnd: number): { from: number; to: number } {
  const between = content.slice(change.to, cardEnd).replace(/\{>>[^]*?<<\}/g, "");
  let open = between.split("==}").length - between.split("{==").length;
  let { from } = change;
  for (; open > 0 && content.slice(0, from).endsWith("{=="); open--) from -= 3;
  return open > 0 ? { from: change.from, to: change.to } : { from, to: cardEnd };
}

/** The formatted words, links and images in `content`, with what is between their marks. */
function formatted(content: string) {
  const found: { from: number; to: number; open: number; close: number }[] = [];
  markdown.parse(content).iterate({
    enter: ({ name, node }) => {
      const mark = /^(?:Strong)?Emphasis$/.test(name) ? "EmphasisMark" : name === "Strikethrough" ? "StrikethroughMark" : /^(?:Link|Image)$/.test(name) ? "LinkMark" : null;
      if (!mark) return;
      const marks = node.getChildren(mark);
      if (marks.length > 1) found.push({ from: node.from, to: node.to, open: marks[0].to, close: marks[1].from });
    },
  });
  return found;
}

/** What is taken out for a selection: never half of a comment, of a tracked change, of a link
 *  or of a code span, never one of the two marks around formatted words, and no marks left around nothing. Null when it holds no text. */
function whole(content: string, from: number, to: number): { from: number; to: number } | null {
  let a = from;
  let b = to;
  while (a < b && /\s/.test(content[a])) a++;
  while (b > a && /\s/.test(content[b - 1])) b--;
  if (a === b) return null;
  const tokens = scanTokens(content);
  // A tracked change has its own comments with it, not one further on that is about nothing.
  const cards = groupCards(tokens, content).filter((card) => card.kind === "suggestion");
  const spans = formatted(content);
  for (let was = ""; was !== `${a} ${b}`; ) {
    was = `${a} ${b}`;
    ({ from: a, to: b } = widenToLiterals(content, a, b));
    for (const token of tokens) {
      if (token.to <= a || token.from >= b) continue;
      const open = token.from + 3;
      const close = token.to - 3;
      const within = a >= open && b <= close;
      if (within && (content.slice(open, a).trim() || content.slice(b, close).trim())) continue; // a part of it
      const card = cards.find((one) => one.id === token.id);
      const all =
        token.type === "comment" ? token
        : card ? wholeChange(content, token, card.to)
        : { from: suggestionAnchorStart(content, token), to: anchorThreadEnd(content, token.to, tokens) };
      a = Math.min(a, all.from);
      b = Math.max(b, all.to);
    }
    for (const span of spans) {
      if (span.to <= a || span.from >= b) continue;
      if (a >= span.open && b <= span.close && b - a < span.close - span.open) continue; // a part of it
      a = Math.min(a, span.from);
      b = Math.max(b, span.to);
    }
  }
  return { from: a, to: b };
}

/** The headings that `heading` is in, outermost first. */
function outer(headings: readonly Heading[], heading: Heading): string[] {
  const found: string[] = [];
  let { level } = heading;
  for (let i = headings.indexOf(heading) - 1; i >= 0; i -= 1) {
    if (headings[i].level >= level) continue;
    ({ level } = headings[i]);
    found.unshift(headings[i].text);
  }
  return found;
}

/** A passage that leaves `cut.from` to `cut.to`, for the document without it. */
function passageOf(content: string, cut: { from: number; to: number }, kept: Pick<Passage, "text" | "lead" | "tail" | "block">) {
  const headings = documentHeadings(content, scanTokens(content));
  const heading = headings.findLast((one) => one.from <= cut.from);
  return {
    ...kept,
    under: heading?.text ?? "",
    within: heading ? outer(headings, heading) : [],
    before: content.slice(Math.max(0, cut.from - AROUND), cut.from),
    after: content.slice(cut.to, cut.to + AROUND),
    from: cut.from,
  };
}

export type Taken = Omit<Passage, "id" | "at">;

/** What putting the selection away takes out of the document, or null when there is no text in it. */
export function takeOut(content: string, from: number, to: number): { from: number; to: number; passage: Taken } | null {
  const range = whole(content, from, to);
  if (!range) return null;
  let { from: a, to: b } = range;
  const lineStart = content.lastIndexOf("\n", a - 1) + 1;
  const lineEnd = content.indexOf("\n", b) < 0 ? content.length : content.indexOf("\n", b);
  let lead = "";
  let tail = "";
  const lines = MARKERS.test(content.slice(lineStart, a)) && !content.slice(b, lineEnd).trim();
  if (lines) {
    a = lineStart;
    b = lineEnd;
    const ownParagraph = a === 0 || /\n[ \t]*\n$/.test(content.slice(0, a));
    if (!content.slice(b).trim()) lead = /\n*$/.exec(content.slice(0, a))![0];
    else tail = ownParagraph ? /^(?:\n[ \t]*)*\n/.exec(content.slice(b))![0] : "\n";
  } else {
    const spaceBefore = a === lineStart || /\s/.test(content[a - 1]);
    if (spaceBefore && content[b] === " ") tail = " ";
    else if (content[a - 1] === " " && /^(?:$|[\n.,;:!?)])/.test(content.slice(b, b + 1))) lead = " ";
  }
  const text = content.slice(a, b);
  const cut = { from: a - lead.length, to: b + tail.length };
  return { ...cut, passage: passageOf(content, cut, { text, lead, tail, block: lines || /\n[ \t]*\n/.test(text) }) };
}

/** The same for a suggested deletion, or null for another suggestion: its text, with all that
 *  was said there but the suggestion itself. */
export function takenByDeletion(content: string, suggestion: CommentToken | SuggestionToken): { from: number; to: number; passage: Taken } | null {
  const tokens = scanTokens(content);
  let { from, to } = suggestion;
  let text = "";
  let comments: CommentToken[] = [];
  if (isComment(suggestion)) {
    const anchor = threadAnchorHighlightFor(content, suggestion, tokens);
    const thread = groupThreads(tokens.filter(isComment), content).find((one) => one.comments.some((c) => c.from === suggestion.from));
    if (anchor?.type !== "highlight" || !thread || suggestionReplacement(suggestion.body) !== "") return null;
    from = suggestionAnchorStart(content, anchor);
    ({ to } = thread);
    text = anchor.inner;
    comments = thread.comments.filter((c) => c.from !== suggestion.from);
  } else if (suggestion.type === "delete") {
    const card = groupCards(tokens, content).find((one) => one.id === suggestion.id);
    if (!card) return null;
    ({ from, to } = wholeChange(content, suggestion, card.to));
    comments = to === card.to ? card.comments : [];
    text = suggestion.inner;
  }
  if (!text.trim()) return null;
  const lineStart = content.lastIndexOf("\n", from - 1) + 1;
  const lineEnd = content.indexOf("\n", to) < 0 ? content.length : content.indexOf("\n", to);
  const block = /\n[ \t]*\n/.test(text) || (!content.slice(lineStart, from).trim() && !content.slice(to, lineEnd).trim());
  const said = comments.map((c) => c.raw).join("");
  if (said) text = (wrappableSpan(text, 0, text.length) ? `{==${text}==}` : text) + said;
  return { from, to, passage: passageOf(content, { from, to }, { text, lead: "", tail: "", block }) };
}

interface Insertion {
  from: number;
  insert: string;
  /** Where the passage itself starts in the document after it. */
  textFrom: number;
}

const inserted = (from: number, lead: string, text: string, tail: string): Insertion => ({
  from,
  insert: lead + text + tail,
  textFrom: from + lead.length,
});

/** Out of any comment, tracked change or code span that `pos` is inside. */
function outside(content: string, pos: number): number {
  const tokens = scanTokens(content);
  for (const token of tokens) {
    if (token.from < pos && pos < token.to) pos = anchorThreadEnd(content, token.to, tokens);
  }
  if (pos > 0 && pos < content.length && inLiteral(content, pos) && inLiteral(content, pos - 1)) pos = widenToLiterals(content, pos - 1, pos + 1).to;
  return pos;
}

/** `text` as a paragraph of its own: where `pos` is, or after the paragraph it is in. */
function asParagraph(content: string, pos: number, text: string): Insertion {
  const lineStart = content.lastIndexOf("\n", pos - 1) + 1;
  const rest = content.slice(lineStart);
  const apart = lineStart === 0 || /\n[ \t]*\n$/.test(content.slice(0, lineStart));
  const free = !content.slice(lineStart, pos).trim() && (apart || /^[ \t]*(?:\n|$)/.test(rest));
  if (free && outside(content, lineStart) === lineStart && !(lineStart > 0 && inLiteral(content, lineStart) && inLiteral(content, lineStart - 1))) {
    return inserted(lineStart, apart ? "" : "\n", text, !rest.trim() ? "" : /^[ \t]*\n/.test(rest) ? "\n" : "\n\n");
  }
  let end = outside(content, pos);
  for (;;) {
    const gap = /\n[ \t]*(?=\n|$|#{1,6}[ \t])/.exec(content.slice(end));
    const at = gap ? end + gap.index : content.length;
    if (at >= content.length || (outside(content, at) === at && !(inLiteral(content, at) && inLiteral(content, at - 1)))) {
      end = at;
      break;
    }
    end = at + 1;
  }
  const close = /^\n[ \t]*#/.test(content.slice(end)); // a heading right below
  return inserted(end, content.slice(0, end).trim() ? "\n\n" : "", text, close ? "\n" : "");
}

function within(content: string, pos: number, text: string): Insertion {
  const at = outside(content, pos);
  const marks = "(?:[*_]{1,3}|~~|`+|\\[)?"; // that open just there
  const lead = new RegExp(`(?:^|[\\s([{"'“‘])${marks}$`).test(content.slice(0, at)) ? "" : " ";
  const tail = new RegExp(`^${marks}[\\p{L}\\p{N}]`, "u").test(content.slice(at, at + 8)) ? " " : "";
  return inserted(at, lead, text, tail);
}

export function atCursor(content: string, pos: number, passage: Passage): Insertion {
  const at = outside(content, pos);
  const lineStart = content.lastIndexOf("\n", at - 1) + 1;
  const indented = /^(?: {4}|\t)[ \t]*/.exec(content.slice(lineStart))?.[0].length ?? 0;
  const beforeFence = !content.slice(lineStart, at).trim() && (/^[ \t]*(?:`{3}|~{3})/.test(content.slice(at)) || (indented > 0 && inLiteral(content, lineStart + indented)));
  const onFence = /^[ \t]*(?:`{3}|~{3})/.test(content.slice(lineStart));
  const inCodeBlock = beforeFence || (at > 0 && (inLiteral(content, at) || onFence) && inLiteral(content, at - 1));
  return (passage.block || inCodeBlock ? asParagraph : within)(content, pos, passage.text);
}

/** Every position in `content` that has `before` just before it and `after` just after. */
function places(content: string, before: string, after: string): number[] {
  // The labels of a list change when one of its items leaves, so they are left out.
  const labels = new RegExp(`(?<=^[ \\t]*)${LABEL}(?=[.)][ \\t])`, "gm");
  const left = [...content.matchAll(labels)];
  const original = (at: number) => {
    for (const label of left) if (label.index < at) at += label[0].length;
    return at;
  };
  content = content.replace(labels, "");
  before = before.replace(labels, "");
  const around = before + after.replace(labels, "");
  const found: number[] = [];
  for (let at = content.indexOf(around); at >= 0; at = content.indexOf(around, at + 1)) found.push(original(at + before.length));
  return found;
}

/** Where a passage goes back: where it was, as far as the text around it still says so, else
 *  at the end of its section ("section") or of the document ("end"). */
export function whereItWas(content: string, passage: Passage): Insertion & { found: "place" | "section" | "end" } {
  const { before, after, text, lead, tail } = passage;
  const nearest = (all: number[]) => all.reduce((best, one) => (Math.abs(one - passage.from) < Math.abs(best - passage.from) ? one : best));
  for (const length of [AROUND, 40, 20, 10]) {
    const all = before || after ? places(content, before.slice(-length), after.slice(0, length)) : content ? [] : [0];
    if (all.length > 0) return { ...inserted(nearest(all), lead, text, tail), found: "place" };
  }
  for (const length of [AROUND, 40, 20]) {
    for (const [left, right] of [[before.slice(-length), ""], ["", after.slice(0, length)]]) {
      const all = (left + right).trim().length >= 10 ? places(content, left, right) : [];
      if (all.length === 0) continue;
      const at = nearest(all);
      // Whole lines go back as such, also between the items of a list, which were numbered anew.
      const apart = (tail.match(/\n/g)?.length ?? 0) < 2 || /(?:^|\n[ \t]*\n)$/.test(content.slice(0, at));
      const asLines = tail.endsWith("\n") && apart && (at === 0 || content[at - 1] === "\n") && outside(content, at) === at;
      return { ...(asLines ? inserted(at, lead, text, tail) : atCursor(content, at, passage)), found: "place" };
    }
  }
  const headings = documentHeadings(content, scanTokens(content));
  const named = headings.filter((one) => passage.under && one.text === passage.under);
  const there = named.filter((one) => outer(headings, one).join("\n") === passage.within?.join("\n"));
  const [under] = (there.length > 0 ? there : named).sort((x, y) => Math.abs(x.from - passage.from) - Math.abs(y.from - passage.from));
  const at = under ? headings.indexOf(under) : -1;
  const next = at < 0 ? undefined : headings.slice(at + 1).find((one) => one.level <= headings[at].level);
  const end = (next ? content.slice(0, content.lastIndexOf("\n", next.from - 1) + 1) : content).trimEnd().length;
  const apart = /^(?:\n[ \t]*(?:\n|$)|$)/.test(content.slice(end));
  return { ...inserted(end, end > 0 ? "\n\n" : "", text, apart ? "" : "\n"), found: at < 0 ? "end" : "section" };
}

// ── The file ─────────────────────────────────────────────────────────────────────

/** What the file of `name` starts with. */
export const awayFileStart = (name: string) =>
  `# Put away from ${name}\n\nPassages taken out of the document in ACM and kept for later. They are not part of it.\n`;

/** One passage as it is written there: under a heading for a reader, between two comments
 *  that Markdown does not show. */
export function awayEntry(passage: Passage): string {
  const { id, text, ...rest } = passage;
  const about = JSON.stringify(rest).replace(/--/g, "-\\u002d").replace(/>/g, "\\u003e"); // may not end the comment
  const day = new Date(passage.at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
  const title = passage.under ? `From “${passage.under}”, ${day}` : `From the start, ${day}`;
  return `\n## ${title}\n\n<!-- put-away ${id} ${about} -->\n${text}\n<!-- /put-away ${id} -->\n`;
}

export function parsePassage(value: unknown): Passage | null {
  const p = value as Passage | null;
  if (!p || typeof p !== "object") return null;
  const texts = [p.id, p.at, p.under, p.text, p.lead, p.tail, p.before, p.after].every((one) => typeof one === "string");
  return texts && /^[\w-]{1,40}$/.test(p.id) && !Number.isNaN(Date.parse(p.at)) && typeof p.block === "boolean" && Number.isInteger(p.from)
    ? { id: p.id, at: p.at, under: p.under, ...(Array.isArray(p.within) && p.within.every((one) => typeof one === "string") ? { within: p.within } : {}), text: p.text, lead: p.lead, tail: p.tail, block: p.block, before: p.before, after: p.after, from: p.from }
    : null;
}

/** The passages in the file, with where each is in it, from its heading to its end. What a
 *  person changed between the two comments is the passage now. */
export function readAwayFile(file: string): { passage: Passage; from: number; to: number }[] {
  const found: { passage: Passage; from: number; to: number }[] = [];
  const start = /(?:\r?\n## From [^\n]*\n\r?\n)?<!-- put-away ([\w-]+) (\{[^\n]*\}) -->\r?\n/g;
  for (let match = start.exec(file); match; match = start.exec(file)) {
    const open = match.index + match[0].length;
    const end = new RegExp(`\\r?\\n<!-- /put-away ${match[1]} -->(?:\\r?\\n)?`).exec(file.slice(open - 1));
    if (!end) continue;
    const close = open - 1 + end.index;
    let passage: Passage | null = null;
    try {
      passage = parsePassage({ ...JSON.parse(match[2]), id: match[1], text: file.slice(open, close).replace(/\r\n/g, "\n") });
    } catch {
      // Not as it was written: left alone in the file.
    }
    const to = close + end[0].length;
    if (passage) found.push({ passage, from: match.index, to });
    start.lastIndex = to;
  }
  return found;
}
