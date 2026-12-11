import { describe, expect, test } from "bun:test";
import { defaultKeymap } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState, Transaction } from "@codemirror/state";
import type { TransactionSpec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

import { CriticMarkup } from "./criticMarkupParser";
import { acmFormattingKeymap, activeInlineFormats } from "./formatting";
import { editableImageAtPos, editableLinkAtPos, editableMathAtPos } from "./inlineEditModels";
import { hiddenMarkdownInlineSpans } from "./markdownEditing";
import { resolveLinkAtPos } from "./markdownLinks";
import { documentPreviewExtension } from "./previewMode";
import { taskListKeymap } from "./taskList";

interface FakeView {
  state: EditorState;
  visibleRanges: Array<{ from: number; to: number }>;
}

function editor(
  doc: string,
  cursor: number | { anchor: number; head: number },
  rich = true,
): FakeView {
  const selection =
    typeof cursor === "number"
      ? EditorSelection.cursor(cursor)
      : EditorSelection.range(cursor.anchor, cursor.head);
  const state = EditorState.create({
    doc,
    selection,
    extensions: [
      keymap.of([...acmFormattingKeymap, ...defaultKeymap]),
      taskListKeymap,
      markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
      documentPreviewExtension(rich),
    ],
  });
  const view = Object.create(EditorView.prototype) as FakeView;
  Object.defineProperty(view, "state", { value: state, writable: true });
  Object.defineProperty(view, "visibleRanges", {
    get: () => [{ from: 0, to: view.state.doc.length }],
  });
  Object.defineProperty(view, "dispatch", {
    value: (spec: Transaction | TransactionSpec) => {
      view.state = spec instanceof Transaction ? spec.state : view.state.update(spec).state;
    },
  });
  return view;
}

function press(view: FakeView, key: string): boolean {
  for (const bindings of view.state.facet(keymap)) {
    for (const binding of bindings) {
      const name = binding.mac ?? binding.key;
      if (name === key && binding.run?.(view as unknown as EditorView)) return true;
    }
  }
  return false;
}

function typeText(view: FakeView, text: string): void {
  for (const ch of text) {
    const { from, to } = view.state.selection.main;
    view.state = view.state.update({
      changes: { from, to, insert: ch },
      selection: EditorSelection.cursor(from + ch.length),
      userEvent: "input.type",
    }).state;
  }
}

function copied(view: FakeView): string {
  const { from, to, empty } = view.state.selection.main;
  const raw = empty ? view.state.doc.lineAt(from).text : view.state.sliceDoc(from, to);
  return view.state
    .facet(EditorView.clipboardOutputFilter)
    .reduce((text, filter) => filter(text, view.state), raw);
}

function atomicSpansOf(view: FakeView): Array<{ from: number; to: number; text: string }> {
  const spans: Array<{ from: number; to: number; text: string }> = [];
  const doc = view.state.doc.toString();
  for (const provider of view.state.facet(EditorView.atomicRanges)) {
    provider(view as unknown as EditorView).between(0, doc.length, (from, to) => {
      spans.push({ from, to, text: doc.slice(from, to) });
    });
  }
  spans.sort((a, b) => a.from - b.from || a.to - b.to);
  return spans;
}

function after(doc: string, needle: string): number {
  const at = doc.indexOf(needle);
  if (at < 0) throw new Error(`fixture lacks ${needle}`);
  return at + needle.length;
}

function before(doc: string, needle: string): number {
  const at = doc.indexOf(needle);
  if (at < 0) throw new Error(`fixture lacks ${needle}`);
  return at;
}

describe("atomic ranges over hidden Markdown syntax", () => {
  test("covers inline delimiters, block prefixes, links, autolinks, images, and math in rich preview", () => {
    const doc = [
      "# Title",
      "",
      "**bold** *em* `code` ~~del~~ <u>u</u> [link](https://example.com) <https://a.example> ![alt](a.png) $x^2$",
      "",
      "- bullet",
      "> quote",
    ].join("\n");
    const view = editor(doc, 0, true);
    const texts = atomicSpansOf(view).map((s) => s.text);

    expect(texts).toContain("# ");
    expect(texts).toContain("**");
    expect(texts).toContain("*");
    expect(texts).toContain("`");
    expect(texts).toContain("~~");
    expect(texts).toContain("<u>");
    expect(texts).toContain("</u>");
    expect(texts).toContain("[");
    expect(texts).toContain("](https://example.com)");
    expect(texts).toContain("<");
    expect(texts).toContain(">");
    expect(texts).toContain("![alt](a.png)");
    expect(texts).toContain("$x^2$");
    expect(texts).toContain("- ");
    expect(texts).toContain("> ");
  });

  test("merges adjacent hidden Markdown and CriticMarkup delimiters so the caret cannot land between them", () => {
    const doc = "A ***both*** and {==`code`==}{>>@a: note<<} end";
    const view = editor(doc, 0, true);
    const texts = atomicSpansOf(view).map((s) => s.text);

    expect(texts).toContain("***");
    expect(texts).toContain("{==`");
    expect(texts).toContain("`==}{>>@a: note<<}");
  });

  test("raw mode exposes no atomic ranges for Markdown syntax", () => {
    const doc = "# Title\n\n**bold** [link](https://example.com) ![alt](a.png) $x^2$";
    expect(atomicSpansOf(editor(doc, 0, false))).toEqual([]);
  });
});

describe("Backspace unwrapping hidden block prefixes", () => {
  test("Backspace right after # , • , and > cleanly unwraps the prefix", () => {
    const h = editor("## Heading", 3);
    press(h, "Backspace");
    expect(h.state.doc.toString()).toBe("Heading");
    expect(h.state.selection.main.head).toBe(0);

    const b1 = editor("- first\n- second", after("- first\n- second", "\n- "));
    press(b1, "Backspace");
    expect(b1.state.doc.toString()).toBe("- first\nsecond");
    expect(b1.state.selection.main.head).toBe(8);

    const indented = editor("- parent\n  - child", after("- parent\n  - child", "  - "));
    press(indented, "Backspace");
    expect(indented.state.doc.toString()).toBe("- parent\n  child");
    expect(indented.state.selection.main.head).toBe(11);

    const q = editor("> Quote", 2);
    press(q, "Backspace");
    expect(q.state.doc.toString()).toBe("Quote");
    expect(q.state.selection.main.head).toBe(0);
  });

  test("unwrapping an ATX heading also removes its hidden closing hashes while keeping literal #", () => {
    const closed = editor("# Title #", 2);
    press(closed, "Backspace");
    expect(closed.state.doc.toString()).toBe("Title");
    expect(closed.state.selection.main.head).toBe(0);

    const quotedClosed = editor("> ## Sub ##", 5);
    press(quotedClosed, "Backspace");
    expect(quotedClosed.state.doc.toString()).toBe("> Sub");
    expect(quotedClosed.state.selection.main.head).toBe(2);

    const literal = editor("# C#", 2);
    press(literal, "Backspace");
    expect(literal.state.doc.toString()).toBe("C#");
  });

  test("nested block prefixes unwrap one layer per Backspace", () => {
    const doc = "> - Nested item";
    const view = editor(doc, 4);

    press(view, "Backspace");
    expect(view.state.doc.toString()).toBe("> Nested item");
    expect(view.state.selection.main.head).toBe(2);

    press(view, "Backspace");
    expect(view.state.doc.toString()).toBe("Nested item");
    expect(view.state.selection.main.head).toBe(0);
  });

  test("Backspace at the start of a heading or bullet whose text opens with bold unwraps the prefix", () => {
    const h = editor("# **Bold**", 4);
    press(h, "Backspace");
    expect(h.state.doc.toString()).toBe("**Bold**");

    const b = editor("- **Bold**", 4);
    press(b, "Backspace");
    expect(b.state.doc.toString()).toBe("**Bold**");
  });

  test("Ctrl-h unwraps block prefixes like Backspace on macOS", () => {
    const view = editor("# Heading", 2);
    press(view, "Ctrl-h");
    expect(view.state.doc.toString()).toBe("Heading");
  });

  test("raw mode keeps character-by-character Backspace on block prefixes", () => {
    const view = editor("## Heading", 3, false);
    press(view, "Backspace");
    expect(view.state.doc.toString()).toBe("##Heading");
  });
});

describe("Backspace and Delete around hidden inline Markdown delimiters", () => {
  test("Backspace immediately after closing inline markers hops over them and deletes the last visible character", () => {
    const cases: Array<[string, string, string]> = [
      ["See **bold** here", "**bold**", "See **bol** here"],
      ["See *em* here", "*em*", "See *e* here"],
      ["See `code` here", "`code`", "See `cod` here"],
      ["See ~~del~~ here", "~~del~~", "See ~~de~~ here"],
      ["See <u>text</u> here", "</u>", "See <u>tex</u> here"],
      ["See [link](https://example.com) here", "(https://example.com)", "See [lin](https://example.com) here"],
      ["See <https://example.com> here", ">", "See <https://example.co> here"],
      ["See {==`code`==}{>>@a: ok<<} here", "<<}", "See {==`cod`==}{>>@a: ok<<} here"],
    ];

    for (const [doc, marker, expected] of cases) {
      const view = editor(doc, after(doc, marker));
      press(view, "Backspace");
      expect(view.state.doc.toString()).toBe(expected);
    }
  });

  test("deleting the last visible character of an inline formatted span removes the empty wrapper cleanly", () => {
    const cases: Array<[string, number, string]> = [
      ["A **x** b", after("A **x** b", "**x**"), "A  b"],
      ["A **x** b", after("A **x** b", "**x"), "A  b"],
      ["A *x* b", after("A *x* b", "*x*"), "A  b"],
      ["A `x` b", after("A `x` b", "`x`"), "A  b"],
      ["A ~~x~~ b", after("A ~~x~~ b", "~~x~~"), "A  b"],
      ["A <u>x</u> b", after("A <u>x</u> b", "</u>"), "A  b"],
      ["A [x](https://example.com) b", after("A [x](https://example.com) b", ")"), "A  b"],
      ["A ***x*** b", after("A ***x*** b", "***x***"), "A  b"],
      ["A {==**x**==}{>>@a: note<<} b", after("A {==**x**==}{>>@a: note<<} b", "<<}"), "A {>>@a: note<<} b"],
    ];

    for (const [doc, pos, expected] of cases) {
      const view = editor(doc, pos);
      press(view, "Backspace");
      expect(view.state.doc.toString()).toBe(expected);
    }
  });

  test("Delete immediately before an opening inline marker hops over it and deletes the first visible character", () => {
    const cases: Array<[string, string, string]> = [
      ["See **bold** here", "**bold**", "See **old** here"],
      ["See *em* here", "*em*", "See *m* here"],
      ["See `code` here", "`code`", "See `ode` here"],
      ["See <u>text</u> here", "<u>", "See <u>ext</u> here"],
      ["See [link](https://example.com) here", "[link]", "See [ink](https://example.com) here"],
      ["A **x** b", "**x**", "A  b"],
    ];

    for (const [doc, marker, expected] of cases) {
      const view = editor(doc, before(doc, marker));
      press(view, "Delete");
      expect(view.state.doc.toString()).toBe(expected);
    }
  });

  test("Backspace immediately after an inline image or math widget deletes the whole widget cleanly", () => {
    const imgDoc = "Before ![alt](pic.png) after";
    const imgView = editor(imgDoc, after(imgDoc, "(pic.png)"));
    press(imgView, "Backspace");
    expect(imgView.state.doc.toString()).toBe("Before  after");

    const mathDoc = "Before $x^2$ after";
    const mathView = editor(mathDoc, after(mathDoc, "$x^2$"));
    press(mathView, "Backspace");
    expect(mathView.state.doc.toString()).toBe("Before  after");
  });

  test("raw mode keeps raw Backspace on inline syntax", () => {
    const doc = "See **bold** here";
    const view = editor(doc, after(doc, "**bold**"), false);
    press(view, "Backspace");
    expect(view.state.doc.toString()).toBe("See **bold* here");
  });
});

describe("partial selections and clipboard around hidden inline Markdown", () => {
  test("deleting a partial selection across a formatted span keeps balanced delimiters", () => {
    const doc = "See **word** here";
    const view = editor(doc, { anchor: after(doc, "**wo"), head: after(doc, "word** he") });

    press(view, "Backspace");
    expect(view.state.doc.toString()).toBe("See **wo**re");
  });

  test("typing over a partial selection starting before a formatted span keeps the opening delimiter", () => {
    const doc = "See <u>word</u> here";
    const view = editor(doc, { anchor: after(doc, "Se"), head: after(doc, "<u>wo") });

    typeText(view, "X");
    expect(view.state.doc.toString()).toBe("SeX<u>rd</u> here");
  });

  test("selecting the entire visible text inside bold and typing replaces it while keeping bold", () => {
    const doc = "See **word** here";
    const view = editor(doc, { anchor: after(doc, "**"), head: before(doc, "** here") });

    typeText(view, "next");
    expect(view.state.doc.toString()).toBe("See **next** here");
  });

  test("deleting a selection covering the whole formatted span removes it cleanly", () => {
    const doc = "See **word** here";
    const view = editor(doc, { anchor: before(doc, "**word**"), head: after(doc, "**word**") });

    press(view, "Backspace");
    expect(view.state.doc.toString()).toBe("See  here");
  });

  test("copying a partial inline span never leaks half-delimiters; copying a whole span preserves formatting", () => {
    const doc = "See **word** and [docs](https://example.com) here";

    const partial = editor(doc, { anchor: after(doc, "**wo"), head: after(doc, "word** an") });
    expect(copied(partial)).toBe("rd an");

    const partialLink = editor(doc, { anchor: after(doc, "[do"), head: after(doc, ") he") });
    expect(copied(partialLink)).toBe("cs he");

    const wholeBold = editor(doc, { anchor: before(doc, "**word**"), head: after(doc, "**word**") });
    expect(copied(wholeBold)).toBe("**word**");
  });

  test("deleting words at emphasis boundaries moves surviving whitespace outside delimiters so formatting stays parsed", () => {
    const nodeNames = (state: EditorState) => {
      const names: string[] = [];
      syntaxTree(state).iterate({ enter(n) { names.push(n.name); } });
      return names;
    };

    const tail = editor("**one two**", { anchor: "**one ".length, head: "**one two".length }, true);
    press(tail, "Backspace");
    expect(tail.state.doc.toString()).toBe("**one** ");
    expect(nodeNames(tail.state)).toContain("StrongEmphasis");

    const wordDel = editor("**one two**", "**one two**".length, true);
    press(wordDel, "Alt-Backspace");
    expect(wordDel.state.doc.toString()).toBe("**one** ");
    expect(nodeNames(wordDel.state)).toContain("StrongEmphasis");

    const headBold = editor("**one two**", { anchor: "**".length, head: "**one".length }, true);
    press(headBold, "Backspace");
    expect(headBold.state.doc.toString()).toBe(" **two**");
    expect(nodeNames(headBold.state)).toContain("StrongEmphasis");

    const headItalic = editor("*one two*", { anchor: "*".length, head: "*one".length }, true);
    press(headItalic, "Backspace");
    expect(headItalic.state.doc.toString()).toBe(" *two*");
    expect(nodeNames(headItalic.state)).toContain("Emphasis");
    expect(nodeNames(headItalic.state)).not.toContain("BulletList");

    const nested = editor("***one two***", { anchor: "***one ".length, head: "***one two".length }, true);
    press(nested, "Backspace");
    expect(nested.state.doc.toString()).toBe("***one*** ");
    expect(nodeNames(nested.state)).toContain("StrongEmphasis");
    expect(nodeNames(nested.state)).toContain("Emphasis");

    const onlySpace = editor("**one two**", { anchor: "**".length, head: "**one".length }, true);
    press(onlySpace, "Backspace");
    const twoStart = onlySpace.state.doc.toString().indexOf("two");
    onlySpace.state = onlySpace.state.update({
      selection: EditorSelection.range(twoStart, twoStart + 3),
    }).state;
    press(onlySpace, "Backspace");
    expect(onlySpace.state.doc.toString()).toBe(" ");

    // Multiline emphasis and strikethrough spans must also move surviving
    // line breaks outside the delimiters so CommonMark keeps the formatting.
    const multiTail = editor("**one\ntwo**", { anchor: "**one\n".length, head: "**one\ntwo".length }, true);
    press(multiTail, "Backspace");
    expect(multiTail.state.doc.toString()).toBe("**one**\n");
    expect(nodeNames(multiTail.state)).toContain("StrongEmphasis");

    const multiHead = editor("**one\ntwo**", { anchor: "**".length, head: "**one".length }, true);
    press(multiHead, "Backspace");
    expect(multiHead.state.doc.toString()).toBe("\n**two**");
    expect(nodeNames(multiHead.state)).toContain("StrongEmphasis");

    const multiNested = editor("***one\ntwo***", { anchor: "***one\n".length, head: "***one\ntwo".length }, true);
    press(multiNested, "Backspace");
    expect(multiNested.state.doc.toString()).toBe("***one***\n");
    expect(nodeNames(multiNested.state)).toContain("StrongEmphasis");
    expect(nodeNames(multiNested.state)).toContain("Emphasis");

    const multiStrike = editor("~~one\ntwo~~", { anchor: "~~one\n".length, head: "~~one\ntwo".length }, true);
    press(multiStrike, "Backspace");
    expect(multiStrike.state.doc.toString()).toBe("~~one~~\n");
    expect(nodeNames(multiStrike.state)).toContain("Strikethrough");

    // Non-breaking spaces (Unicode Zs whitespace) break emphasis too and must move outside.
    const nbspTail = editor("**one\u00A0two**", { anchor: "**one\u00A0".length, head: "**one\u00A0two".length }, true);
    press(nbspTail, "Backspace");
    expect(nbspTail.state.doc.toString()).toBe("**one**\u00A0");
    expect(nodeNames(nbspTail.state)).toContain("StrongEmphasis");

    const nbspHead = editor("**one\u00A0two**", { anchor: "**".length, head: "**one".length }, true);
    press(nbspHead, "Backspace");
    expect(nbspHead.state.doc.toString()).toBe("\u00A0**two**");
    expect(nodeNames(nbspHead.state)).toContain("StrongEmphasis");
  });
});

describe("rich-preview formatting shortcuts (Mod-b, Mod-i, Mod-u)", () => {
  test("empty selection after space activates pending format without dumping **** or <u></u>, then wraps typed text", () => {
    const view = editor("Hello ", 6, true);

    press(view, "Mod-b");
    expect(view.state.doc.toString()).toBe("Hello ");
    expect(activeInlineFormats(view.state)).toEqual({ bold: true, italic: false, underline: false });

    typeText(view, "world");
    expect(view.state.doc.toString()).toBe("Hello **world**");
    expect(activeInlineFormats(view.state)).toEqual({ bold: true, italic: false, underline: false });

    // Mod-b at the end of **world|** exits bold cleanly so subsequent typing is plain.
    press(view, "Mod-b");
    expect(activeInlineFormats(view.state)).toEqual({ bold: false, italic: false, underline: false });

    typeText(view, " again");
    expect(view.state.doc.toString()).toBe("Hello **world** again");
  });

  test("empty selection Mod-u works the same way and never leaves invisible <u></u>", () => {
    const view = editor("Note: ", 6, true);

    press(view, "Mod-u");
    expect(view.state.doc.toString()).toBe("Note: ");
    expect(activeInlineFormats(view.state).underline).toBe(true);

    typeText(view, "key");
    expect(view.state.doc.toString()).toBe("Note: <u>key</u>");
    expect(activeInlineFormats(view.state).underline).toBe(true);

    press(view, "Mod-u");
    typeText(view, ".");
    expect(view.state.doc.toString()).toBe("Note: <u>key</u>.");
  });

  test("toggling Mod-b twice with empty selection leaves the buffer untouched", () => {
    const view = editor("Hello ", 6, true);
    press(view, "Mod-b");
    expect(activeInlineFormats(view.state).bold).toBe(true);
    press(view, "Mod-b");
    expect(activeInlineFormats(view.state).bold).toBe(false);
    expect(view.state.doc.toString()).toBe("Hello ");
  });

  test("Mod-b inside a plain word wraps that word, and Mod-b inside bold unwraps it (never blocked by edit guard)", () => {
    const view = editor("Hello world", 8, true); // inside "wo|rld"
    press(view, "Mod-b");
    expect(view.state.doc.toString()).toBe("Hello **world**");

    press(view, "Mod-b");
    expect(view.state.doc.toString()).toBe("Hello world");
  });

  test("Mod-b / Mod-i / Mod-u on a non-empty selection wrap and unwrap cleanly in rich preview", () => {
    const view = editor("Hello world", { anchor: 6, head: 11 }, true);
    press(view, "Mod-b");
    expect(view.state.doc.toString()).toBe("Hello **world**");

    press(view, "Mod-b");
    expect(view.state.doc.toString()).toBe("Hello world");

    press(view, "Mod-u");
    expect(view.state.doc.toString()).toBe("Hello <u>world</u>");

    press(view, "Mod-u");
    expect(view.state.doc.toString()).toBe("Hello world");
  });

  test("typing whitespace at an emphasis closing boundary keeps valid CommonMark and bridges multi-word bold or clean exit", () => {
    // Branch A: multi-word typing after Mod-b ("Hello " -> ⌘B -> "world" -> " " -> "wide")
    const multi = editor("Hello ", 6, true);
    press(multi, "Mod-b");
    for (const ch of "world") typeText(multi, ch);
    expect(multi.state.doc.toString()).toBe("Hello **world**");

    typeText(multi, " ");
    // Must NEVER produce broken `Hello **world **` — space stays outside `**` while bold stays active.
    expect(multi.state.doc.toString()).toBe("Hello **world** ");
    expect(activeInlineFormats(multi.state).bold).toBe(true);

    for (const ch of "wide") typeText(multi, ch);
    expect(multi.state.doc.toString()).toBe("Hello **world wide**");
    expect(activeInlineFormats(multi.state).bold).toBe(true);

    // Branch B: toggling Mod-b after trailing space exits bold cleanly
    typeText(multi, " ");
    expect(multi.state.doc.toString()).toBe("Hello **world wide** ");
    expect(activeInlineFormats(multi.state).bold).toBe(true);
    press(multi, "Mod-b");
    expect(activeInlineFormats(multi.state).bold).toBe(false);
    typeText(multi, "plain");
    expect(multi.state.doc.toString()).toBe("Hello **world wide** plain");

    // Branch C: multi-character insertion with trailing space while pending bold is armed
    const batch = editor("Hello ", 6, true);
    press(batch, "Mod-b");
    typeText(batch, "world ");
    expect(batch.state.doc.toString()).toBe("Hello **world** ");
    expect(activeInlineFormats(batch.state).bold).toBe(true);
    typeText(batch, "next");
    expect(batch.state.doc.toString()).toBe("Hello **world next**");
  });

  test("pressing Enter at a closing inline boundary closes the span before the newline and keeps list/quote continuation", () => {
    const plain = editor("Hello ", 6, true);
    press(plain, "Mod-b");
    for (const ch of "world") typeText(plain, ch);
    expect(plain.state.doc.toString()).toBe("Hello **world**");
    press(plain, "Enter");
    expect(plain.state.doc.toString()).toBe("Hello **world**\n");
    expect(plain.state.selection.main.head).toBe("Hello **world**\n".length);

    const bullet = editor("- **item**", "- **item".length, true);
    press(bullet, "Enter");
    expect(bullet.state.doc.toString()).toBe("- **item**\n- ");
    expect(bullet.state.selection.main.head).toBe("- **item**\n- ".length);

    const quote = editor("> **quote**", "> **quote".length, true);
    press(quote, "Enter");
    expect(quote.state.doc.toString()).toBe("> **quote**\n> ");
    expect(quote.state.selection.main.head).toBe("> **quote**\n> ".length);

    const nested = editor("Hello <u>**both**</u>", "Hello <u>**both".length, true);
    press(nested, "Enter");
    expect(nested.state.doc.toString()).toBe("Hello <u>**both**</u>\n");

    const link = editor("See [docs](https://example.com)", "See [docs".length, true);
    press(link, "Enter");
    expect(link.state.doc.toString()).toBe("See [docs](https://example.com)\n");

    const autolink = editor("See <https://example.com>", "See <https://example.com".length, true);
    press(autolink, "Enter");
    expect(autolink.state.doc.toString()).toBe("See <https://example.com>\n");

    const bulletAutolink = editor("- <https://example.com>", "- <https://example.com".length, true);
    press(bulletAutolink, "Enter");
    expect(bulletAutolink.state.doc.toString()).toBe("- <https://example.com>\n- ");

    const orderedTask = editor("1. [ ] **first**\n2. [ ] second", "1. [ ] **first".length, true);
    press(orderedTask, "Enter");
    expect(orderedTask.state.doc.toString()).toBe("1. [ ] **first**\n2. [ ] \n3. [ ] second");

    // Pressing Enter at an opening inline boundary places the newline BEFORE
    // the hidden opening markers instead of producing broken `**\nword**`.
    const openBoldEnter = editor("Hello **word**", "Hello **".length, true);
    press(openBoldEnter, "Enter");
    expect(openBoldEnter.state.doc.toString()).toBe("Hello \n**word**");
    expect(openBoldEnter.state.selection.main.head).toBe("Hello \n".length);

    const openOrderedEnter = editor("1. **first**\n2. second", "1. **".length, true);
    press(openOrderedEnter, "Enter");
    expect(openOrderedEnter.state.doc.toString()).toBe("1. \n2. **first**\n3. second");
  });

  test("typing whitespace at an opening emphasis boundary places it before the hidden opening delimiters", () => {
    const nodeNames = (state: EditorState) => {
      const names: string[] = [];
      syntaxTree(state).iterate({ enter(n) { names.push(n.name); } });
      return names;
    };

    const boldOpen = editor("**word**", "**".length, true);
    typeText(boldOpen, " ");
    expect(boldOpen.state.doc.toString()).toBe(" **word**");
    expect(boldOpen.state.selection.main.head).toBe(1);
    expect(nodeNames(boldOpen.state)).toContain("StrongEmphasis");

    const italicOpen = editor("*word*", "*".length, true);
    typeText(italicOpen, " ");
    expect(italicOpen.state.doc.toString()).toBe(" *word*");
    expect(nodeNames(italicOpen.state)).toContain("Emphasis");
    expect(nodeNames(italicOpen.state)).not.toContain("BulletList");

    const nestedOpen = editor("Hello ***word***", "Hello ***".length, true);
    typeText(nestedOpen, " ");
    expect(nestedOpen.state.doc.toString()).toBe("Hello  ***word***");
    expect(nodeNames(nestedOpen.state)).toContain("StrongEmphasis");
    expect(nodeNames(nestedOpen.state)).toContain("Emphasis");

    const strikeOpen = editor("~~word~~", "~~".length, true);
    typeText(strikeOpen, " ");
    expect(strikeOpen.state.doc.toString()).toBe(" ~~word~~");
    expect(nodeNames(strikeOpen.state)).toContain("Strikethrough");

    const strikeClose = editor("~~word~~", "~~word".length, true);
    typeText(strikeClose, " ");
    expect(strikeClose.state.doc.toString()).toBe("~~word~~ ");
    expect(nodeNames(strikeClose.state)).toContain("Strikethrough");

    const nbspOpen = editor("**word**", "**".length, true);
    typeText(nbspOpen, "\u00A0");
    expect(nbspOpen.state.doc.toString()).toBe("\u00A0**word**");
    expect(nodeNames(nbspOpen.state)).toContain("StrongEmphasis");

    const typedOpen = editor("**word**", "**".length, true);
    typeText(typedOpen, " pre ");
    expect(typedOpen.state.doc.toString()).toBe(" pre **word**");
    expect(nodeNames(typedOpen.state)).toContain("StrongEmphasis");

    // Single-transaction composed input with leading whitespace (e.g. IME commit).
    const composedOpen = editor("**word**", "**".length, true);
    composedOpen.state = composedOpen.state.update({
      changes: { from: "**".length, to: "**".length, insert: " pre" },
      selection: { anchor: "**".length + 4 },
      userEvent: "input.type",
    }).state;
    expect(composedOpen.state.doc.toString()).toBe(" **preword**");
    expect(nodeNames(composedOpen.state)).toContain("StrongEmphasis");

    // Pasting whitespace (input.paste) at closing or opening boundaries must
    // also keep bold, italic, and strikethrough intact.
    const pasteCloseBold = editor("**word**", "**word".length, true);
    pasteCloseBold.state = pasteCloseBold.state.update({
      changes: { from: "**word".length, to: "**word".length, insert: " " },
      selection: { anchor: "**word".length + 1 },
      userEvent: "input.paste",
    }).state;
    expect(pasteCloseBold.state.doc.toString()).toBe("**word** ");
    expect(nodeNames(pasteCloseBold.state)).toContain("StrongEmphasis");

    const pasteCloseStrike = editor("~~word~~", "~~word".length, true);
    pasteCloseStrike.state = pasteCloseStrike.state.update({
      changes: { from: "~~word".length, to: "~~word".length, insert: " foo " },
      selection: { anchor: "~~word".length + 5 },
      userEvent: "input.paste",
    }).state;
    expect(pasteCloseStrike.state.doc.toString()).toBe("~~word foo~~ ");
    expect(nodeNames(pasteCloseStrike.state)).toContain("Strikethrough");

    const pasteOpenItalic = editor("*word*", "*".length, true);
    pasteOpenItalic.state = pasteOpenItalic.state.update({
      changes: { from: "*".length, to: "*".length, insert: " " },
      selection: { anchor: "*".length + 1 },
      userEvent: "input.paste",
    }).state;
    expect(pasteOpenItalic.state.doc.toString()).toBe(" *word*");
    expect(nodeNames(pasteOpenItalic.state)).toContain("Emphasis");

    // Arming pending formatting and pasting single-line text wraps it cleanly
    // without double-wrapping already-bold pasted Markdown.
    const pastePending = editor("Hello ", 6, true);
    press(pastePending, "Mod-b");
    pastePending.state = pastePending.state.update({
      changes: { from: 6, to: 6, insert: "world" },
      selection: { anchor: 11 },
      userEvent: "input.paste",
    }).state;
    expect(pastePending.state.doc.toString()).toBe("Hello **world**");

    const pasteAlreadyBold = editor("Hello ", 6, true);
    press(pasteAlreadyBold, "Mod-b");
    pasteAlreadyBold.state = pasteAlreadyBold.state.update({
      changes: { from: 6, to: 6, insert: "**world**" },
      selection: { anchor: 15 },
      userEvent: "input.paste",
    }).state;
    expect(pasteAlreadyBold.state.doc.toString()).toBe("Hello **world**");

    // Adding italic at the opening boundary of `**|word**` (or bold at `*|word*`)
    // uses `*` / `**` rather than intraword `_` / `__` so CommonMark parses it.
    const italicAtBoldOpen = editor("**word**", "**".length, true);
    press(italicAtBoldOpen, "Mod-i");
    typeText(italicAtBoldOpen, "x");
    expect(italicAtBoldOpen.state.doc.toString()).toBe("***x*word**");
    expect(nodeNames(italicAtBoldOpen.state)).toContain("StrongEmphasis");
    expect(nodeNames(italicAtBoldOpen.state)).toContain("Emphasis");

    const boldAtItalicOpen = editor("*word*", "*".length, true);
    press(boldAtItalicOpen, "Mod-b");
    typeText(boldAtItalicOpen, "x");
    expect(boldAtItalicOpen.state.doc.toString()).toBe("***x**word*");
    expect(nodeNames(boldAtItalicOpen.state)).toContain("Emphasis");
    expect(nodeNames(boldAtItalicOpen.state)).toContain("StrongEmphasis");
  });

  test("toggling one format at a nested closing boundary (***word|***) preserves the word and disables only that format for subsequent text", () => {
    const view = editor("Hello ", 6, true);
    press(view, "Mod-b");
    press(view, "Mod-i");
    for (const ch of "word") typeText(view, ch);
    expect(view.state.doc.toString()).toBe("Hello ***word***");

    // Disable italic only; bold must remain active and ***word*** must stay untouched.
    press(view, "Mod-i");
    expect(view.state.doc.toString()).toBe("Hello ***word***");
    expect(activeInlineFormats(view.state)).toEqual({
      bold: true,
      italic: false,
      underline: false,
    });
    for (const ch of " next") typeText(view, ch);
    expect(view.state.doc.toString()).toBe("Hello ***word*** **next**");

    // Disable bold only while keeping italic (even typing without a space must not collide stars).
    const view2 = editor("Hello ", 6, true);
    press(view2, "Mod-b");
    press(view2, "Mod-i");
    for (const ch of "word") typeText(view2, ch);
    press(view2, "Mod-b");
    expect(view2.state.doc.toString()).toBe("Hello ***word***");
    expect(activeInlineFormats(view2.state)).toEqual({
      bold: false,
      italic: true,
      underline: false,
    });
    for (const ch of "next") typeText(view2, ch);
    expect(view2.state.doc.toString()).toBe("Hello ***word***_next_");

    // Exiting inner italic inside an outer bold span (`**a *b|*c**`) must NOT
    // re-arm bold (which is still supplied by the outer `**...**`).
    const inner = editor("**a *b*c**", "**a *b".length, true);
    press(inner, "Mod-i");
    expect(inner.state.doc.toString()).toBe("**a *b*c**");
    expect(activeInlineFormats(inner.state)).toEqual({
      bold: true,
      italic: false,
      underline: false,
    });
    typeText(inner, "x");
    expect(inner.state.doc.toString()).toBe("**a *b*xc**");
  });

  test("raw mode (without standaloneInsertionTokensField) never throws from toolbar/popover queries", () => {
    const doc = "**bold** <u>under</u> [docs](https://example.com) $x^2$ ![fig](a.png)";
    const rawView = editor(doc, doc.indexOf("bold") + 2, false);
    expect(activeInlineFormats(rawView.state)).toEqual({
      bold: true,
      italic: false,
      underline: false,
    });
    expect(editableLinkAtPos(rawView.state, doc.indexOf("docs") + 1)?.url).toBe("https://example.com");
    expect(editableMathAtPos(rawView.state, doc.indexOf("x^2"))?.latex).toBe("x^2");
    expect(editableImageAtPos(rawView.state, doc.indexOf("fig"))?.url).toBe("a.png");
    expect(hiddenMarkdownInlineSpans(rawView.state, 0, doc.length).length).toBeGreaterThan(0);
  });

  test("formatting inside bare URLs and autolinks converts to explicit Markdown links without mutating destinations", () => {
    const bare = editor("Visit https://example.com.", "Visit https://ex".length, true);
    press(bare, "Mod-b");
    expect(bare.state.doc.toString()).toBe("Visit [https://**example**.com](https://example.com).");
    expect(resolveLinkAtPos(bare.state, bare.state.selection.main.head)?.href).toBe(
      "https://example.com/",
    );

    const auto = editor("Visit <https://example.com>.", "Visit <https://ex".length, true);
    press(auto, "Mod-b");
    expect(auto.state.doc.toString()).toBe("Visit [https://**example**.com](https://example.com).");
    expect(resolveLinkAtPos(auto.state, auto.state.selection.main.head)?.href).toBe(
      "https://example.com/",
    );

    const mail = editor("Email <user@example.com>.", "Email <user@ex".length, true);
    press(mail, "Mod-i");
    expect(mail.state.doc.toString()).toBe("Email [user@*example*.com](mailto:user@example.com).");
    expect(resolveLinkAtPos(mail.state, mail.state.selection.main.head)?.href).toBe(
      "mailto:user@example.com",
    );

    const www = editor("Go www.example.com now.", "Go www.ex".length, true);
    press(www, "Mod-u");
    expect(www.state.doc.toString()).toBe("Go [www.<u>example</u>.com](https://www.example.com) now.");
    expect(resolveLinkAtPos(www.state, www.state.selection.main.head)?.href).toBe(
      "https://www.example.com/",
    );

    const sel = editor(
      "Visit https://example.com",
      { anchor: "Visit https://".length, head: "Visit https://example".length },
      true,
    );
    press(sel, "Mod-b");
    expect(sel.state.doc.toString()).toBe("Visit [https://**example**.com](https://example.com)");

    const code = editor("Run `example` here.", "Run `ex".length, true);
    press(code, "Mod-b");
    expect(code.state.doc.toString()).toBe("Run `example` here.");

    // Pending formatting typed right before hidden `>` (or after `<`) in an
    // autolink converts to an explicit Markdown link preserving the destination.
    const autoEnd = editor("See <https://example.com>.", "See <https://example.com".length, true);
    press(autoEnd, "Mod-b");
    typeText(autoEnd, "x");
    expect(autoEnd.state.doc.toString()).toBe("See [https://example.com**x**](https://example.com).");
    expect(resolveLinkAtPos(autoEnd.state, autoEnd.state.selection.main.head)?.href).toBe(
      "https://example.com/",
    );

    const autoStart = editor("See <https://example.com>.", "See <".length, true);
    press(autoStart, "Mod-b");
    typeText(autoStart, "x");
    expect(autoStart.state.doc.toString()).toBe("See [**x**https://example.com](https://example.com).");
    expect(resolveLinkAtPos(autoStart.state, autoStart.state.selection.main.head)?.href).toBe(
      "https://example.com/",
    );
  });

  test("inline edits inside shortcut and collapsed reference links expand to explicit [text][label] to preserve the reference", () => {
    const shortcutDoc = "Read [guide].\n\n[guide]: https://example.com";
    const shortcut = editor(shortcutDoc, shortcutDoc.indexOf("guide") + "guide".length, true);
    typeText(shortcut, "s");
    expect(shortcut.state.doc.toString()).toBe("Read [guides][guide].\n\n[guide]: https://example.com");
    const liveShortcut = editableLinkAtPos(shortcut.state, shortcut.state.selection.main.head);
    expect(liveShortcut?.kind).toBe("reference");
    expect(liveShortcut?.text).toBe("guides");
    expect(liveShortcut?.url).toBe("https://example.com");

    const collapsedDoc = "Read [guide][].\n\n[guide]: https://example.com";
    const collapsed = editor(collapsedDoc, collapsedDoc.indexOf("guide") + "guide".length, true);
    typeText(collapsed, "s");
    expect(collapsed.state.doc.toString()).toBe("Read [guides][guide].\n\n[guide]: https://example.com");
    const liveCollapsed = editableLinkAtPos(collapsed.state, collapsed.state.selection.main.head);
    expect(liveCollapsed?.kind).toBe("reference");
    expect(liveCollapsed?.text).toBe("guides");
    expect(liveCollapsed?.url).toBe("https://example.com");

    const del = editor(shortcutDoc, shortcutDoc.indexOf("guide") + "guide".length, true);
    press(del, "Backspace");
    expect(del.state.doc.toString()).toBe("Read [guid][guide].\n\n[guide]: https://example.com");
    expect(editableLinkAtPos(del.state, del.state.selection.main.head)?.url).toBe(
      "https://example.com",
    );

    const boldRef = editor(shortcutDoc, shortcutDoc.indexOf("gu") + 2, true);
    press(boldRef, "Mod-b");
    expect(boldRef.state.doc.toString()).toBe(
      "Read [**guide**][guide].\n\n[guide]: https://example.com",
    );
    expect(resolveLinkAtPos(boldRef.state, boldRef.state.selection.main.head)?.href).toBe(
      "https://example.com/",
    );

    // Deleting the entire shortcut reference link still deletes it cleanly.
    const wholeDel = editor(
      shortcutDoc,
      { anchor: shortcutDoc.indexOf("[guide]"), head: shortcutDoc.indexOf("[guide]") + "[guide]".length },
      true,
    );
    press(wholeDel, "Backspace");
    expect(wholeDel.state.doc.toString()).toBe("Read .\n\n[guide]: https://example.com");

    // Raw mode keeps literal typing with no automatic reference expansion.
    const raw = editor(shortcutDoc, shortcutDoc.indexOf("guide") + "guide".length, false);
    typeText(raw, "s");
    expect(raw.state.doc.toString()).toBe("Read [guides].\n\n[guide]: https://example.com");

    // Backspace immediately AFTER the hidden closing `]` / `][]` (via overHidden)
    // must delete one character and expand ONCE — never double-append `[guide]`.
    const afterCloseShortcut = editor(
      shortcutDoc,
      shortcutDoc.indexOf("[guide]") + "[guide]".length,
      true,
    );
    press(afterCloseShortcut, "Backspace");
    expect(afterCloseShortcut.state.doc.toString()).toBe(
      "Read [guid][guide].\n\n[guide]: https://example.com",
    );

    const afterCloseCollapsed = editor(
      collapsedDoc,
      collapsedDoc.indexOf("[guide][]") + "[guide][]".length,
      true,
    );
    press(afterCloseCollapsed, "Backspace");
    expect(afterCloseCollapsed.state.doc.toString()).toBe(
      "Read [guid][guide].\n\n[guide]: https://example.com",
    );

    const beforeOpenShortcut = editor(shortcutDoc, shortcutDoc.indexOf("[guide]"), true);
    press(beforeOpenShortcut, "Delete");
    expect(beforeOpenShortcut.state.doc.toString()).toBe(
      "Read [uide][guide].\n\n[guide]: https://example.com",
    );

    // Multiline shortcut reference inside a blockquote strips `> ` continuation
    // markers from the appended reference label so `[multi line]` stays resolved.
    const quotedDoc = "> [multi\n> line]\n\n[multi line]: https://example.com";
    const quoted = editor(quotedDoc, quotedDoc.indexOf("line") + "line".length, true);
    typeText(quoted, "s");
    expect(quoted.state.doc.toString()).toBe(
      "> [multi\n> lines][multi line]\n\n[multi line]: https://example.com",
    );
    expect(resolveLinkAtPos(quoted.state, quoted.state.selection.main.head)?.href).toBe(
      "https://example.com/",
    );
  });
});
