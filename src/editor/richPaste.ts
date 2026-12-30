// ── Pasting formatted text as Markdown ────────────────────────────────────────
// A draft copied from a word processor, a writing app or a web page carries its headings,
// lists, links and emphasis as HTML beside the plain text. CodeMirror takes the plain text
// and they are lost, so this writes them as Markdown. Pasting without formatting
// (Cmd+Shift+V) gives the page no HTML, and code keeps the plain text.

import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

interface Block {
  kind: "paragraph" | "list" | "other";
  text: string;
}

const BLOCKS =
  "h1,h2,h3,h4,h5,h6,p,div,ul,ol,li,blockquote,pre,hr,table,section,article,main,header,footer,aside,figure,figcaption";
const FORMATTED = "h1,h2,h3,h4,h5,h6,ul,ol,blockquote,table,hr,a[href],b,strong,i,em,code,del,s,[style]";
const SKIPPED = "style,script,meta,title,link,svg,button,template";

const isText = (node: Node): node is Text => node.nodeType === 3;
const isElement = (node: Node): node is HTMLElement => node.nodeType === 1;
/** One bold run often arrives as several, which would meet as `**one****two**`. */
const tidy = (text: string) => text.replace(/(?<!\*)\*{4}(?!\*)/g, "").replace(/[ \t]*\n[ \t]*/g, "\n").trim();

/** `**word** ` rather than `**word **`, which Markdown does not read as bold. */
function mark(sign: string, text: string): string {
  const [, before, inner, after] = text.match(/^(\s*)([\s\S]*?)(\s*)$/)!;
  return inner ? `${before}${sign}${inner}${sign}${after}` : text;
}

/** What an element says about its weight wins over its tag: Google Docs wraps a whole
 *  document in `<b style="font-weight: normal">`. */
function isBold(element: HTMLElement): boolean {
  const weight = element.style.fontWeight;
  return weight ? weight === "bold" || Number(weight) >= 600 : element.matches("b,strong");
}
function isItalic(element: HTMLElement): boolean {
  return element.style.fontStyle ? element.style.fontStyle === "italic" : element.matches("i,em");
}

function inline(node: Node): string {
  if (isText(node)) return node.data.replace(/[ \t\r\n\f]+/g, " ");
  if (!isElement(node) || node.matches(SKIPPED)) return "";
  if (node.matches("br")) return "\n";
  if (node.matches("code")) return mark("`", node.textContent ?? "");
  if (node.matches("img")) {
    const src = node.getAttribute("src") ?? "";
    return /^https?:/i.test(src) ? `![${node.getAttribute("alt") ?? ""}](${src})` : "";
  }
  let text = Array.from(node.childNodes, inline).join("");
  if (node.matches("del,s,strike")) text = mark("~~", text);
  if (isItalic(node)) text = mark("*", text);
  if (isBold(node) && !node.closest("h1,h2,h3,h4,h5,h6")) text = mark("**", text);
  const href = node.matches("a") ? (node.getAttribute("href") ?? "") : "";
  if (/^(https?|mailto):/i.test(href) && text.trim()) {
    const [, before, label, after] = text.match(/^(\s*)([\s\S]*?)(\s*)$/)!;
    return `${before}[${label}](${href.replace(/\s/g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29")})${after}`;
  }
  return text;
}

function list(element: HTMLElement): string {
  const lines: string[] = [];
  let number = Number(element.getAttribute("start") ?? 1);
  let indent = "";
  for (const child of Array.from(element.children) as HTMLElement[]) {
    if (child.matches("ul,ol")) {
      lines.push(list(child).replace(/^(?=.)/gm, indent || "  ")); // Google Docs nests a list beside its item
      continue;
    }
    const box = child.querySelector<HTMLElement>(":scope > input[type=checkbox], :scope > label > input[type=checkbox]");
    const ticked = box ? box.hasAttribute("checked") : child.getAttribute("aria-checked");
    const task = box || ticked !== null ? `[${ticked === true || ticked === "true" ? "x" : " "}] ` : "";
    const bullet = element.matches("ol") ? `${number++}. ` : "- ";
    indent = " ".repeat(bullet.length);
    const item = blocks(child).reduce((text, block, index) => `${text}${index ? (block.kind === "list" ? "\n" : "\n\n") : ""}${block.text}`, "");
    lines.push(bullet + task + item.replace(/\n(?=.)/g, `\n${indent}`));
  }
  return lines.join("\n");
}

function table(element: HTMLElement): string {
  const rows = Array.from(element.querySelectorAll("tr"), (row) =>
    Array.from(row.querySelectorAll("th,td"), (cell) => tidy(inline(cell)).replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|")),
  );
  const width = Math.max(...rows.map((row) => row.length));
  const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, index) => cells[index] ?? "").join(" | ")} |`;
  return [line(rows[0]), line(Array(width).fill("---")), ...rows.slice(1).map(line)].join("\n");
}

function blocks(parent: Node): Block[] {
  const found: Block[] = [];
  let run = "";
  const endRun = () => {
    if (tidy(run)) found.push({ kind: "paragraph", text: tidy(run) });
    run = "";
  };
  for (const node of Array.from(parent.childNodes)) {
    if (!isElement(node) || !(node.matches(BLOCKS) || node.querySelector(BLOCKS))) {
      run += inline(node);
      continue;
    }
    endRun();
    const add = (kind: Block["kind"], text: string) => text.trim() && found.push({ kind, text });
    const heading = node.tagName.match(/^H([1-6])$/);
    if (heading) {
      const title = tidy(inline(node)).replace(/\n/g, " ");
      if (title) add("other", `${"#".repeat(Number(heading[1]))} ${title}`);
    } else if (node.matches("ul,ol")) add("list", list(node));
    else if (node.matches("pre")) add("other", `\`\`\`\n${(node.textContent ?? "").replace(/\n$/, "")}\n\`\`\``);
    else if (node.matches("hr")) add("other", "---");
    else if (node.matches("table") && node.querySelector("td,th")) add("other", table(node));
    else if (node.matches("blockquote")) add("other", join(blocks(node)).replace(/^/gm, "> ").replace(/^> $/gm, ">"));
    else found.push(...blocks(node));
  }
  endRun();
  return found;
}

const join = (found: Block[]) => found.map((block) => block.text).join("\n\n");

/** The Markdown for copied HTML, or null when it has no formatting to keep. Code editors
 *  copy HTML too, only to colour it, in one element that keeps every space. */
export function markdownBlocks(html: string): Block[] | null {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  const outer = body.firstElementChild as HTMLElement | null;
  if (outer?.style.whiteSpace.startsWith("pre") && !outer.querySelector("p,h1,h2,h3,ul,ol")) return null;
  const formatted = Array.from(body.querySelectorAll<HTMLElement>(FORMATTED)).some(
    (element) => !element.matches("[style]") || element.matches("h1,h2,h3,h4,h5,h6,ul,ol,blockquote,table,hr,a[href],code") || isBold(element) || isItalic(element),
  );
  if (!formatted) return null;
  const found = blocks(body);
  return found.length ? found : null;
}

function inCode(state: EditorState): boolean {
  for (let node = syntaxTree(state).resolveInner(state.selection.main.from, -1); node.parent; node = node.parent) {
    if (/^(FencedCode|CodeBlock|InlineCode)$/.test(node.name)) return true;
  }
  return false;
}

export const richPaste = EditorView.domEventHandlers({
  paste(event, view) {
    const html = event.clipboardData?.getData("text/html");
    if (!html || inCode(view.state)) return false;
    const found = markdownBlocks(html);
    if (!found) return false;
    event.preventDefault();
    const { from, to } = view.state.selection.main;
    // A heading, a list or a table needs a line of its own, and an empty one beside it.
    const gap = (text: string) => (text.trim() ? (/^\n|\n$/.test(text) ? "\n" : "\n\n") : "");
    const { doc } = view.state;
    const lead = found[0].kind === "paragraph" ? "" : gap(doc.sliceString(doc.lineAt(Math.max(0, from - 1)).from, from));
    const tail = found.at(-1)!.kind === "paragraph" ? "" : gap(doc.sliceString(to, doc.lineAt(Math.min(doc.length, to + 1)).to));
    view.dispatch(view.state.replaceSelection(lead + join(found) + tail), { userEvent: "input.paste", scrollIntoView: true });
    return true;
  },
});
