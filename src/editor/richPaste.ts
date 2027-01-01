// ── Pasting formatted text as Markdown ────────────────────────────────────────
// A draft copied from a word processor, a writing app or a web page carries its headings,
// lists, links and emphasis as HTML beside the plain text. CodeMirror takes the plain text
// and they are lost, so this writes them as Markdown. Pasting without formatting
// (Cmd+Shift+V) gives the page no HTML, and code keeps the plain text.

import { markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { escapeLinkLabel, formatMarkdownDestination } from "./inlineEditModels";

interface Block {
  kind: "paragraph" | "list" | "other";
  text: string;
  /** A paragraph without its marks, for where they could not be read. */
  plain?: string;
}

interface Format {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  href?: string;
}
type Run = Format & { text: string };

const BLOCKS =
  "h1,h2,h3,h4,h5,h6,p,div,ul,ol,li,blockquote,pre,hr,table,caption,tr,th,td,dl,dt,dd,section,article,main,header,footer,aside,figure,figcaption";
const FORMATTED = "h1,h2,h3,h4,h5,h6,ul,ol,blockquote,pre,table,hr,a[href],b,strong,i,em,code,del,s,strike,[style]";
const SKIPPED = "style,script,meta,title,link,svg,button,template";

const isText = (node: Node): node is Text => node.nodeType === 3;
const isElement = (node: Node): node is HTMLElement => node.nodeType === 1;

/** The formatting inside an element, given what is around it. A style wins over a tag:
 *  Google Docs wraps a whole document in `<b style="font-weight: normal">`. */
function formatIn(element: HTMLElement, around: Format): Format {
  const { fontWeight, fontStyle } = element.style;
  const href = element.matches("a") ? (element.getAttribute("href") ?? "") : "";
  return {
    bold: fontWeight ? /^bold/.test(fontWeight) || Number(fontWeight) >= 600 : around.bold || element.matches("b,strong"),
    italic: fontStyle ? fontStyle === "italic" : around.italic || element.matches("i,em"),
    strike: around.strike || element.matches("del,s,strike"),
    code: around.code || element.matches("code"),
    href: /^(https?|mailto):/i.test(href) ? href : around.href,
  };
}

/** Text as it is written, for code: a `<br>` is a line's end there too. */
function literal(node: Node): string {
  if (isText(node)) return node.data;
  return node.nodeName === "BR" ? "\n" : Array.from(node.childNodes, literal).join("");
}

function runsIn(node: Node, around: Format): Run[] {
  // Text is taken as written: what looks like Markdown is read as Markdown, as when plain
  // text is pasted. Escaping it would put backslashes on the page, which ACM shows.
  if (isText(node)) return [{ ...around, text: around.code ? node.data : node.data.replace(/[ \t\r\n\f]+/g, " ") }];
  if (!isElement(node) || node.matches(SKIPPED)) return [];
  if (node.matches("br")) return [{ ...around, text: "\n" }];
  if (node.matches("img")) {
    const src = node.getAttribute("src") ?? "";
    return /^https?:/i.test(src)
      ? [{ text: `![${escapeLinkLabel(node.getAttribute("alt") ?? "")}](${formatMarkdownDestination(src)})` }]
      : [];
  }
  const format = formatIn(node, around);
  if (node.matches("code")) {
    // Code in a sentence is one line, with no marks inside and no indent.
    return [{ ...format, text: literal(node).replace(/\s*\n\s*/g, " ").replace(/^\s+|\s+$/g, " ") }];
  }
  return Array.from(node.childNodes).flatMap((child) => runsIn(child, format));
}

/** A row of ticks longer than any in `text`, so nothing in it ends the code early. */
function fence(text: string, shortest: number): string {
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), ([ticks]) => ticks.length));
  return "`".repeat(Math.max(shortest, longest + 1));
}

function asCode(text: string): string {
  const ticks = fence(text, 1);
  const space = /^`|`$/.test(text) ? " " : "";
  return `${ticks}${space}${text}${space}${ticks}`;
}

type Kind = "href" | "bold" | "italic" | "strike";

/** `**word** `, never `**word **`: Markdown does not read that as bold. */
function wrap(text: string, inMarks: (words: string) => string): string {
  const [, before, words, after] = text.match(/^(\s*)([\s\S]*?)(\s*)$/)!;
  return words ? before + inMarks(words) + after : text;
}

/** Write runs with marks that nest: from each place, the formatting that reaches furthest
 *  goes outside the rest. So a bold run that arrived in pieces is one, and a bold word stays
 *  inside its italic sentence. Code is literal, so it goes inside everything. */
function write(runs: Run[], kinds: Kind[] = ["href", "bold", "italic", "strike"]): string {
  let written = "";
  for (let at = 0; at < runs.length; ) {
    const reach = (kind: Kind) => {
      let end = at;
      while (runs[at][kind] && runs[end]?.[kind] === runs[at][kind]) end += 1;
      return end - at;
    };
    const kind = kinds.reduce<Kind | undefined>((best, other) => (reach(other) > (best ? reach(best) : 0) ? other : best), undefined);
    if (kind) {
      const { href } = runs[at];
      const end = at + reach(kind);
      const text = write(runs.slice(at, end), kinds.filter((other) => other !== kind));
      const sign = { href: "", bold: "**", italic: "*", strike: "~~" }[kind];
      written += wrap(text, (words) => {
        if (kind === "href") return `[${escapeLinkLabel(words)}](${formatMarkdownDestination(href!)})`;
        // `**(so)**word` is not bold in Markdown: beside a letter, a mark needs one inside it too.
        const [first, last] = [runs[at], runs[end - 1]];
        const letterBefore = /[\p{L}\p{N}]$/u.test(runs[at - 1]?.text ?? "");
        const letterAfter = /^[\p{L}\p{N}]/u.test(runs[end]?.text ?? "");
        // Code and links end in a sign of their own: there is no way to write this one.
        if ((letterBefore && (first.code || first.href)) || (letterAfter && (last.code || last.href))) return words;
        const opening = letterBefore ? words.match(/^[^\p{L}\p{N}\s*~]*/u)![0] : "";
        const closing = letterAfter ? words.slice(opening.length).match(/[^\p{L}\p{N}\s*~]*$/u)![0] : "";
        const marked = words.slice(opening.length, words.length - closing.length);
        return marked ? opening + sign + marked + sign + closing : words;
      });
      at = end;
      continue;
    }
    const { code } = runs[at];
    let text = "";
    do text += runs[at++].text;
    while (code && runs[at]?.code && !kinds.some((other) => runs[at][other]));
    written += code ? wrap(text, asCode) : text;
  }
  return written;
}

/** What a reader sees of Markdown: its text without the signs. */
function visible(markdown: string): string {
  let seen = "";
  let at = 0;
  markdownLanguage.parser.parse(markdown).iterate({
    enter: ({ name, from, to, node }) => {
      if (!name.endsWith("Mark") && !(name === "URL" && node.parent?.name === "Link")) return;
      seen += markdown.slice(at, from);
      at = Math.max(at, to);
    },
  });
  return seen + markdown.slice(at);
}

/** Markdown reads a mark by what is on both sides of it, and some formatting HTML can hold
 *  has no spelling. Where a sign would show on the page, the words go in without it. */
function writeParagraph(runs: Run[]): string {
  const marked = write(runs);
  const plain = write(runs, ["href"]);
  return visible(marked) === visible(plain) ? marked : plain;
}

/** A line break someone put there, with the two spaces that keep it one when printed. */
const keepBreaks = (text: string) => text.replace(/[ \t]*\n[ \t]*/g, "  \n");
const tidy = (text: string) => keepBreaks(text.trim());
const tidyEnds = (block: Block) => (block.kind === "paragraph" ? tidy(block.text) : block.text);
// Two lists in a row read as one in Markdown. Only a comment between them would part them,
// and ACM would show it. Numbers follow on in the editor, as in any list there.
const join = (found: Block[]) => found.map(tidyEnds).join("\n\n");

function list(element: HTMLElement, around: Format): string {
  const lines: string[] = [];
  let number = Number(element.getAttribute("start") ?? 1);
  let indent = "";
  for (const child of Array.from(element.children) as HTMLElement[]) {
    if (child.matches("ul,ol")) {
      lines.push(list(child, around).replace(/^(?=.)/gm, indent || "  ")); // Google Docs nests a list beside its item
      continue;
    }
    const box = child.querySelector<HTMLElement>(":scope > input[type=checkbox], :scope > label > input[type=checkbox]");
    const ticked = box ? String(box.hasAttribute("checked")) : child.getAttribute("aria-checked");
    const task = ticked === null ? "" : `[${ticked === "true" ? "x" : " "}] `;
    number = Number(child.getAttribute("value") ?? number);
    const bullet = element.matches("ol") ? `${number++}. ` : "- ";
    indent = " ".repeat(bullet.length);
    const item = blocksIn(child, formatIn(child, around)).reduce(
      (text, block, index) => `${text}${index ? (block.kind === "list" ? "\n" : "\n\n") : ""}${tidyEnds(block)}`,
      "",
    );
    lines.push(bullet + task + item.replace(/\n(?=.)/g, `\n${indent}`));
  }
  return lines.join("\n");
}

/** Markdown has no merged cells: the places one covers are left empty, so that every other
 *  cell stays in its column. */
function table(element: HTMLElement, around: Format): string {
  const rows: string[][] = [];
  Array.from(element.querySelectorAll("tr")).forEach((tr, y) => {
    let x = 0;
    for (const cell of Array.from(tr.querySelectorAll<HTMLElement>("th,td"))) {
      while (rows[y]?.[x] !== undefined) x += 1;
      const span = (name: string) => Math.min(100, Math.max(1, Number(cell.getAttribute(name)) || 1));
      const [wide, high] = [span("colspan"), span("rowspan")];
      const format = { ...formatIn(cell, formatIn(tr, around)), ...(cell.matches("th") && { bold: false }) };
      const text = blocksIn(cell, format).map(tidyEnds).join(" ").replace(/\s*\n\s*/g, " ").replace(/(\\*)\|/g, (_, slashes: string) => `${slashes}${slashes}\\|`);
      for (let down = 0; down < high; down += 1) {
        for (let across = 0; across < wide; across += 1) (rows[y + down] ??= [])[x + across] = down || across ? "" : text;
      }
      x += wide;
    }
  });
  const filled = Array.from(rows, (row) => row ?? []);
  const width = Math.max(...filled.map((row) => row.length));
  const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, index) => cells[index] ?? "").join(" | ")} |`;
  return [line(filled[0]), line(Array(width).fill("---")), ...filled.slice(1).map(line)].join("\n");
}

function blocksIn(parent: Node, around: Format): Block[] {
  const found: Block[] = [];
  let runs: Run[] = [];
  const endRuns = () => {
    // Two line breaks are a new paragraph, which no mark can reach across.
    const paragraphs: Run[][] = [[]];
    for (const run of runs) {
      const line = paragraphs.at(-1)!;
      const atStart = line.at(-1)?.text === "\n";
      if (atStart && run.text === " ") continue; // how the HTML was laid out
      if (atStart && run.text === "\n") paragraphs.push([]);
      else line.push(run);
    }
    for (const paragraph of paragraphs) {
      const text = writeParagraph(paragraph);
      if (text.trim()) found.push({ kind: "paragraph", text, plain: write(paragraph, ["href"]) });
    }
    runs = [];
  };
  for (const node of Array.from(parent.childNodes)) {
    if (!isElement(node) || !(node.matches(BLOCKS) || node.querySelector(BLOCKS))) {
      runs.push(...runsIn(node, around));
      continue;
    }
    endRuns();
    const add = (kind: Block["kind"], text: string) => text.trim() && found.push({ kind, text });
    const format = formatIn(node, around);
    const heading = node.tagName.match(/^H([1-6])$/);
    if (heading) {
      const title = tidy(writeParagraph(runsIn(node, around).map((run) => ({ ...run, bold: false })))).replace(/\s*\n/g, " ");
      if (title) add("other", `${"#".repeat(Number(heading[1]))} ${title}`);
    } else if (node.matches("ul,ol")) add("list", list(node, format));
    else if (node.matches("pre")) {
      const code = literal(node).replace(/\n$/, "");
      const ticks = fence(code, 3);
      add("other", `${ticks}\n${code}\n${ticks}`);
    } else if (node.matches("hr")) add("other", "---");
    // A table around another is there for the layout: what is in it is read in turn.
    else if (node.matches("table") && node.querySelector("td,th") && !node.querySelector("table")) {
      const caption = node.querySelector("caption");
      if (caption) found.push(...blocksIn(caption, formatIn(caption, format)));
      add("other", table(node, format));
    }
    else if (node.matches("blockquote")) add("other", join(blocksIn(node, format)).replace(/^/gm, "> ").replace(/^> $/gm, ">"));
    else found.push(...blocksIn(node, format));
  }
  endRuns();
  return found;
}

/** Word copies a list as paragraphs that only say so in a style of its own, each with its
 *  bullet or number as text. Make them the lists they are. */
function readWordLists(body: HTMLElement) {
  let open: { level: number; kind: string; list: HTMLElement }[] = [];
  let outermost: Element | null = null;
  let previous: Element | null = null;
  for (const item of Array.from(body.querySelectorAll<HTMLElement>("p[style*=mso-list]"))) {
    const [, id, depth] = item.getAttribute("style")!.match(/mso-list:\s*(l\d+)\s+level(\d+)/) ?? [];
    const level = Number(depth);
    const marker = Array.from(item.querySelectorAll<HTMLElement>("[style*=mso-list]")).find((span) => /mso-list:\s*ignore/i.test(span.getAttribute("style")!));
    if (!level || !marker) continue;
    if (item.previousElementSibling !== previous) open = [];
    const [, sign] = marker.textContent!.match(/([\p{L}\p{N}]+)[.)]/u) ?? [];
    const kind = `${id} ${sign ? "ol" : "ul"}`;
    open = open.filter((outer) => outer.level < level || (outer.level === level && outer.kind === kind));
    if (open.at(-1)?.level !== level) {
      const list = body.ownerDocument.createElement(sign ? "ol" : "ul");
      if (/^\d+$/.test(sign ?? "")) list.setAttribute("start", sign);
      const around = open.at(-1)?.list;
      if (around) around.append(list);
      else item.before((outermost = list));
      open.push({ level, kind, list });
    }
    marker.remove();
    const entry = body.ownerDocument.createElement("li");
    open.at(-1)!.list.append(entry);
    entry.append(item);
    previous = outermost;
  }
}

/** The Markdown for copied HTML, or null when it has no formatting to keep. Code editors
 *  copy HTML too, only to colour it: one element in a code font that keeps every space. */
export function markdownBlocks(html: string): Block[] | null {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  for (const element of Array.from(body.querySelectorAll<HTMLElement>("[hidden],[style*=display]"))) {
    if (element.hidden || element.style.display === "none") element.remove(); // not on the page it was copied from
  }
  readWordLists(body);
  const outer = body.firstElementChild as HTMLElement | null;
  if (outer?.style.whiteSpace === "pre" && /mono|menlo|courier|consolas/i.test(outer.style.fontFamily)) return null;
  const formatted = Array.from(body.querySelectorAll<HTMLElement>(FORMATTED)).some((element) => {
    const { bold, italic } = formatIn(element, {});
    return bold || italic || element.matches("h1,h2,h3,h4,h5,h6,ul,ol,blockquote,pre,table,hr,a[href],code,del,s,strike");
  });
  if (!formatted) return null;
  const found = blocksIn(body, {});
  return found.length ? found : null;
}

/** What to put in the document: a few words keep the spaces they were copied with. */
export function asMarkdown(found: Block[]): string {
  const [only] = found;
  return found.length === 1 && only.kind === "paragraph" ? keepBreaks(only.text) : join(found);
}

/** Where marks would do harm: in code they are only characters, and inside a bold word or a
 *  link they would end it. */
function wantsPlainText(state: EditorState): boolean {
  const { from } = state.selection.main;
  for (let node = syntaxTree(state).resolveInner(from, -1); node.parent; node = node.parent) {
    if (/^(FencedCode|CodeBlock)$/.test(node.name)) return true;
    if (/^(InlineCode|Emphasis|StrongEmphasis|Strikethrough|Link|Image|Autolink|URL)$/.test(node.name) && node.from < from && from < node.to) return true;
  }
  return false;
}

/** Cmd+Shift+V is held down: some browsers hand over the HTML all the same. */
let wordsAlone = false;

export const richPaste = EditorView.domEventHandlers({
  keydown(event) {
    wordsAlone = event.shiftKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "v";
    return false;
  },
  keyup() {
    wordsAlone = false;
  },
  paste(event, view) {
    const html = event.clipboardData?.getData("text/html");
    if (!html || wordsAlone || wantsPlainText(view.state)) return false;
    const found = markdownBlocks(html);
    if (!found) return false;
    const { from, to } = view.state.selection.main;
    const { doc } = view.state;
    // A heading, a list or a table needs a line of its own, and an empty one beside it.
    const gap = (text: string) => (text.trim() ? (/^\n|\n$/.test(text) ? "\n" : "\n\n") : "");
    const lead = found[0].kind === "paragraph" ? "" : gap(doc.sliceString(doc.lineAt(Math.max(0, from - 1)).from, from));
    const tail = found.at(-1)!.kind === "paragraph" ? "" : gap(doc.sliceString(to, doc.lineAt(Math.min(doc.length, to + 1)).to));

    // What is already on the line counts too: `**(so)**` put before a letter, or one piece of
    // code beside another, would show its signs.
    const before = doc.sliceString(doc.lineAt(from).from, from);
    const after = doc.sliceString(to, doc.lineAt(to).to);
    const fits = (text: string) => visible(before + text + after) === visible(before) + visible(text) + visible(after);
    const written = (blocks: Block[]) => lead + asMarkdown(blocks) + tail;
    const plainEnds = found.map((block, index) =>
      index === 0 || index === found.length - 1 ? { ...block, text: block.plain ?? block.text } : block,
    );
    const text = [written(found), written(plainEnds)].find(fits);
    if (text === undefined) return false;
    event.preventDefault();
    view.dispatch(view.state.replaceSelection(text), { userEvent: "input.paste", scrollIntoView: true });
    return true;
  },
});
