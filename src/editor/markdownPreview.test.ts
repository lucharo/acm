import { describe, expect, test } from "bun:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import { CriticMarkup } from "./criticMarkupParser";
import { documentPreviewExtension } from "./previewMode";
import { standaloneInsertionTokensField } from "./standaloneInsertion";

import {
  buildHide,
  buildMathPreview,
  buildStyle,
  renderedTableCellSelector,
  tableCellReviewState,
  tableCellLinkSelection,
  tableCellPointerAction,
} from "./markdownPreview";

describe("rich table keyboard navigation", () => {
  test("an ordinary tap edits a linked cell while a modified click opens its link", () => {
    expect(tableCellPointerAction(false, false)).toBe("edit");
    expect(tableCellPointerAction(true, false)).toBe("edit");
    expect(tableCellPointerAction(true, true)).toBe("follow-link");
  });

  test("tapping a rendered link selects its readable label in the Markdown input", () => {
    expect(tableCellLinkSelection("[ACM project](https://example.com)", "ACM project")).toEqual({
      start: 1,
      end: 12,
    });
    expect(tableCellLinkSelection("**Bold link**", "Bold link")).toBeNull();
  });

  test("the same cell address is scoped to its owning table", () => {
    const address = { section: "body" as const, row: 0, column: 0 };

    expect(renderedTableCellSelector(10, address)).toBe(
      '[data-table-from="10"] [data-table-cell="body:0:0"]',
    );
    expect(renderedTableCellSelector(200, address)).toBe(
      '[data-table-from="200"] [data-table-cell="body:0:0"]',
    );
    expect(renderedTableCellSelector(10, address)).not.toBe(
      renderedTableCellSelector(200, address),
    );
  });

  test("commented cells expose accepted rich text and exact document offsets", () => {
    const value = "{==Result $x^2$==}{>>@Maya: Check this cell<<}";

    expect(tableCellReviewState(value, 40)).toEqual({
      markdown: "Result $x^2$",
      comments: [
        {
          from: 40 + value.indexOf("{>>"),
          author: "Maya",
          body: "Check this cell",
        },
      ],
    });
  });
});

describe("inline styles inside CriticMarkup (#85)", () => {
  function styledText(doc: string, className: string): string[] {
    const state = EditorState.create({
      doc,
      extensions: [
        markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
        standaloneInsertionTokensField,
      ],
    });
    const view = { state, visibleRanges: [{ from: 0, to: doc.length }], hasFocus: false };
    const out: string[] = [];
    buildStyle(view as unknown as EditorView).between(0, doc.length, (from, to, deco) => {
      if (deco.spec.class === className) out.push(doc.slice(from, to));
    });
    return out;
  }

  test("an anchored code span keeps its code style", () => {
    const doc = "Run {==`bunx --bun skills add x`==}{>>@You: npx?<<} now.";

    expect(styledText(doc, "cm-md-code")).toEqual(["`bunx --bun skills add x`"]);
  });

  test("a comment body stays one opaque node, never styled", () => {
    expect(styledText("Text{>>@You: see `code` here<<}.", "cm-md-code")).toEqual([]);
  });
});

describe("underline preview (<u>…</u>, #38)", () => {
  function viewOf(doc: string, focus?: number, visible?: { from: number; to: number }[]) {
    const state = EditorState.create({
      doc,
      selection: focus === undefined ? undefined : { anchor: focus },
      extensions: [
        markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
        standaloneInsertionTokensField,
      ],
    });
    return {
      state,
      visibleRanges: visible ?? [{ from: 0, to: doc.length }],
      hasFocus: focus !== undefined,
    } as unknown as EditorView;
  }

  function underlined(doc: string, visible?: { from: number; to: number }[]): string[] {
    const out: string[] = [];
    buildStyle(viewOf(doc, undefined, visible)).between(0, doc.length, (from, to, deco) => {
      if (deco.spec.class === "cm-md-underline") out.push(doc.slice(from, to));
    });
    return out;
  }

  function hidden(doc: string, focus?: number, visible?: { from: number; to: number }[]): string[] {
    const out: string[] = [];
    buildHide(viewOf(doc, focus, visible)).between(0, doc.length, (from, to) => {
      out.push(doc.slice(from, to));
    });
    return out;
  }

  test("a <u> span is drawn underlined, tags excluded", () => {
    expect(underlined("The plan is <u>really important</u> today.")).toEqual(["really important"]);
  });

  test("off the active line the tags are hidden", () => {
    expect(hidden("The plan is <u>really important</u> today.")).toEqual(["<u>", "</u>"]);
  });

  test("on the active line the tags stay hidden (always visual)", () => {
    expect(hidden("The plan is <u>really important</u> today.", 0)).toEqual(["<u>", "</u>"]);
    expect(hidden("The plan is <u>really important</u> today.", 18)).toEqual(["<u>", "</u>"]);
  });

  test("an empty <u></u> pair is neither styled nor hidden so it never traps the caret invisibly", () => {
    const doc = "Empty <u></u> here.";
    expect(underlined(doc)).toEqual([]);
    expect(hidden(doc)).toEqual([]);
  });

  test("an unclosed <u> is neither underlined nor hidden", () => {
    const doc = "An <u>unclosed tag stays raw.";
    expect(underlined(doc)).toEqual([]);
    expect(hidden(doc)).toEqual([]);
  });

  test("other inline HTML tags are left alone, and never close with a stray </u>", () => {
    const doc = "Some <b>bold</b> and <span>span</u>.";
    expect(underlined(doc)).toEqual([]);
    expect(hidden(doc)).toEqual([]);
  });

  test("an underline inside a CriticMarkup highlight is still drawn", () => {
    expect(underlined("The {==<u>key</u> point==}{>>@You: why?<<} here.")).toEqual(["key"]);
  });

  test("a comment anchored across one tag keeps the underline (acm comment can write this)", () => {
    const doc = "A <u>very {==important</u> point==}{>>@You: why?<<}.";
    expect(underlined(doc)).toEqual(["very {==important"]);
    expect(hidden(doc).filter((t) => t.includes("u>"))).toEqual(["<u>", "</u>"]);
  });

  test("only the lowercase tags ACM writes are drawn; <U> stays raw", () => {
    const doc = "A <U>loud</U> word.";
    expect(underlined(doc)).toEqual([]);
    expect(hidden(doc)).toEqual([]);
  });

  test("a tag that crosses an emphasis boundary stays raw", () => {
    const doc = "A *very <u>key* point</u> here.";
    expect(underlined(doc)).toEqual([]);
    expect(hidden(doc).filter((t) => t.includes("u>"))).toEqual([]);
  });

  test("a closing tag broken over two lines stays raw and hides no line break", () => {
    const doc = "A <u>word</u\n    >. More text.";
    expect(underlined(doc)).toEqual([]);
    expect(hidden(doc)).toEqual([]);
  });

  test("a span whose tags lie outside the rendered viewport is still drawn", () => {
    const doc = "Start <u>one\ntwo\nthree</u> end.";
    const middle = doc.indexOf("two");
    const visible = [{ from: middle, to: middle + 3 }];
    expect(underlined(doc, visible)).toEqual(["one\ntwo\nthree"]);
    expect(hidden(doc, undefined, visible)).toEqual(["<u>", "</u>"]);
  });

  test("an underline wrapping bold text is drawn over the whole span", () => {
    expect(underlined("A <u>**bold** word</u>.")).toEqual(["**bold** word"]);
  });

  test("each of two spans on one line pairs with its own close tag", () => {
    expect(underlined("<u>one</u> and <u>two</u>")).toEqual(["one", "two"]);
  });
});

describe("link preview styling and syntax hiding", () => {
  function viewOf(doc: string, focus?: number, visible?: { from: number; to: number }[]) {
    const state = EditorState.create({
      doc,
      selection: focus === undefined ? undefined : { anchor: focus },
      extensions: [
        markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
        standaloneInsertionTokensField,
      ],
    });
    return {
      state,
      visibleRanges: visible ?? [{ from: 0, to: doc.length }],
      hasFocus: focus !== undefined,
    } as unknown as EditorView;
  }

  function linkMarks(doc: string, focus?: number, visible?: { from: number; to: number }[]) {
    const out: { text: string; className: string; title: string | null }[] = [];
    buildStyle(viewOf(doc, focus, visible)).between(0, doc.length, (from, to, deco) => {
      const cls = typeof deco.spec.class === "string" ? deco.spec.class : "";
      if (cls.split(/\s+/).includes("cm-md-link")) {
        out.push({
          text: doc.slice(from, to),
          className: cls,
          title: (deco.spec.attributes as Record<string, string> | undefined)?.title ?? null,
        });
      }
    });
    return out;
  }

  function hidden(doc: string, focus?: number, visible?: { from: number; to: number }[]): string[] {
    const out: string[] = [];
    buildHide(viewOf(doc, focus, visible)).between(0, doc.length, (from, to) => {
      out.push(doc.slice(from, to));
    });
    return out;
  }

  test("unresolved bracketed notes are neither styled as links nor stripped of their brackets", () => {
    const doc = "In the draft, **[run C]** and [pending citation] stay plain.";
    expect(linkMarks(doc)).toEqual([]);
    expect(hidden(doc)).toEqual(["**", "**"]);
  });

  test("formatting inside unresolved brackets still renders with brackets intact", () => {
    const doc = "Note [**bold note**] here.";
    expect(linkMarks(doc)).toEqual([]);
    expect(hidden(doc)).toEqual(["**", "**"]);
  });

  test("unresolved full, collapsed, and empty links are not styled or hidden", () => {
    const doc = "Try [click][nope], [nope][], [defined][nope], and [empty]().\n\n[defined]: https://example.com/defined\n[empty]: https://example.com/empty";
    const firstLineEnd = doc.indexOf("\n");
    const firstLineVisible = [{ from: 0, to: firstLineEnd }];

    expect(linkMarks(doc, undefined, firstLineVisible)).toEqual([]);
    expect(hidden(doc, undefined, firstLineVisible)).toEqual([]);
  });

  test("inline links keep link style, carry a hover hint, and hide their full destination including title even on the active line", () => {
    const doc = 'See [CommonMark](https://spec.commonmark.org/ "Spec") now.';
    const marks = linkMarks(doc);
    expect(marks).toHaveLength(1);
    expect(marks[0].text).toBe('[CommonMark](https://spec.commonmark.org/ "Spec")');
    expect(marks[0].className).toContain("cm-md-link-openable");
    expect(marks[0].title).toContain("https://spec.commonmark.org/");
    expect(hidden(doc)).toEqual(["[", '](https://spec.commonmark.org/ "Spec")']);
    // Even with the caret on the line or inside the link text, syntax stays hidden.
    expect(hidden(doc, 0)).toEqual(["[", '](https://spec.commonmark.org/ "Spec")']);
    expect(hidden(doc, doc.indexOf("CommonMark") + 3)).toEqual(["[", '](https://spec.commonmark.org/ "Spec")']);
    expect(linkMarks(doc, 0)).toHaveLength(1);
  });

  test("defined full, collapsed, and shortcut reference links style cleanly even when defined below the viewport", () => {
    const filler = "Ordinary paragraph text.\n\n".repeat(1200);
    const firstLine = "Full [Guide][guide], collapsed [spec][], shortcut [GUIDE].";
    const doc = `${firstLine}\n\n${filler}[guide]: https://commonmark.org/help/\n[spec]: https://spec.commonmark.org/`;
    const topVisible = [{ from: 0, to: firstLine.length }];

    const marks = linkMarks(doc, undefined, topVisible);
    expect(marks.map((m) => m.text)).toEqual(["[Guide][guide]", "[spec][]", "[GUIDE]"]);
    expect(marks.map((m) => m.title)).toEqual([
      expect.stringContaining("https://commonmark.org/help/"),
      expect.stringContaining("https://spec.commonmark.org/"),
      expect.stringContaining("https://commonmark.org/help/"),
    ]);
    expect(hidden(doc, undefined, topVisible)).toEqual([
      "[",
      "][guide]",
      "[",
      "][]",
      "[",
      "]",
    ]);
  });

  test("reference definitions keep their colon visible and style their URL", () => {
    const doc = "[guide]: https://commonmark.org/help/";
    expect(hidden(doc)).toEqual([]);
    expect(linkMarks(doc).map((m) => m.text)).toEqual(["https://commonmark.org/help/"]);
    expect(linkMarks(doc)[0].title).toContain("https://commonmark.org/help/");
  });

  test("autolinks and bare URLs are styled with hover hints; trailing punctuation and CriticMarkup stay outside", () => {
    const doc = "Auto <https://example.com/auto>, bare https://example.com/bare; www.example.com/x and {==https://example.com/cm==}{>>@You: ok<<}.";
    const marks = linkMarks(doc);
    expect(marks.map((m) => m.text)).toEqual([
      "<https://example.com/auto>",
      "https://example.com/bare",
      "www.example.com/x",
      "https://example.com/cm",
    ]);
    for (const m of marks) {
      expect(m.className).toContain("cm-md-link-openable");
      expect(m.title).toBeTruthy();
    }
    expect(hidden(doc)).toEqual(["<", ">"]);
    expect(hidden(doc, 0)).toEqual(["<", ">"]);
  });

  test("unsafe links stay raw and relative inline links keep style without a click-to-open hint", () => {
    const doc = "Bad [js](javascript:alert(1)), <javascript:alert(1)>, and local [sec](#methods).";
    const marks = linkMarks(doc);
    expect(marks).toEqual([
      { text: "[sec](#methods)", className: "cm-md-link", title: null },
    ]);
    expect(hidden(doc)).toEqual(["[", "](#methods)"]);
  });

  test("footnotes are not misstyled as links even when a definition body is a single word", () => {
    const doc = "Claim[^1] and note[^2].\n\n[^1]: Full footnote.\n\n[^2]: singleword";
    expect(linkMarks(doc)).toEqual([]);
    expect(hidden(doc)).toEqual([]);
  });

  test("a bare URL inside an unresolved bracketed note styles only the URL and keeps the brackets", () => {
    const doc = "Note [see https://note.example/doc for details] here.";
    const marks = linkMarks(doc);
    expect(marks.map((m) => m.text)).toEqual(["https://note.example/doc"]);
    expect(hidden(doc)).toEqual([]);
  });

  test("a link whose label text is a URL (plain, formatted, or autolink) emits one mark pointing at the destination", () => {
    const doc = [
      "Visit [https://label.example](https://target.example) now.",
      "Bold [**See https://label.example here**](https://target.example) now.",
      "Auto [**<https://label.example>**](https://target.example) now.",
    ].join("\n");
    const marks = linkMarks(doc);
    expect(marks.map((m) => ({ text: m.text, title: m.title }))).toEqual([
      {
        text: "[https://label.example](https://target.example)",
        title: expect.stringContaining("https://target.example"),
      },
      {
        text: "[**See https://label.example here**](https://target.example)",
        title: expect.stringContaining("https://target.example"),
      },
      {
        text: "[**<https://label.example>**](https://target.example)",
        title: expect.stringContaining("https://target.example"),
      },
    ]);
    for (const m of marks) {
      expect(m.title).not.toContain("label.example");
    }
  });

  test("a multiline link destination or reference label never emits a line-break-crossing replace decoration", () => {
    const doc = [
      'Inline [label](https://example.com/\n "title") here.',
      "Ref [label][multi\nline] here.",
      "",
      "[multi line]: https://example.com/ref",
    ].join("\n");
    const view = viewOf(doc);
    const hideRanges: { from: number; to: number; text: string }[] = [];
    buildHide(view).between(0, doc.length, (from, to) => {
      hideRanges.push({ from, to, text: doc.slice(from, to) });
      expect(view.state.doc.lineAt(from).number).toBe(view.state.doc.lineAt(to).number);
      expect(doc.slice(from, to)).not.toContain("\n");
    });
    expect(hideRanges.map((r) => r.text)).toEqual([
      "[",
      "](https://example.com/",
      ' "title")',
      "[",
      "][multi",
      "line]",
    ]);
    // Cursor on line 2 of the multiline link still keeps syntax hidden without crossing line breaks.
    const line2Pos = doc.indexOf('"title"');
    const inlineEnd = doc.indexOf(" here.");
    expect(hidden(doc, line2Pos, [{ from: 0, to: inlineEnd }])).toEqual([
      "[",
      "](https://example.com/",
      ' "title")',
    ]);
  });

  test("single-part email autolinks and Unicode case-folded blockquote references style cleanly", () => {
    const doc = [
      "Ping <admin@localhost>, see [STRASSE], and:",
      "",
      "> [multi",
      "> line]",
      "",
      "[Straße]: https://example.com/strasse",
      "> [multi",
      "> line]: https://example.com/bq",
    ].join("\n");
    const firstPartEnd = doc.indexOf("\n\n[Straße]");
    const marks = linkMarks(doc, undefined, [{ from: 0, to: firstPartEnd }]);
    expect(marks.map((m) => ({ text: m.text, title: m.title }))).toEqual([
      { text: "<admin@localhost>", title: expect.stringContaining("admin@localhost") },
      { text: "[STRASSE]", title: expect.stringContaining("https://example.com/strasse") },
      { text: "[multi\n> line]", title: expect.stringContaining("https://example.com/bq") },
    ]);
  });
});

describe("GFM task list preview", () => {
  function viewOf(doc: string, focus?: number, visible?: { from: number; to: number }[]) {
    const state = EditorState.create({
      doc,
      selection: focus === undefined ? undefined : { anchor: focus },
      extensions: [
        markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
        standaloneInsertionTokensField,
      ],
    });
    return {
      state,
      visibleRanges: visible ?? [{ from: 0, to: doc.length }],
      hasFocus: focus !== undefined,
    } as unknown as EditorView;
  }

  function replacements(doc: string, focus?: number) {
    const out: { from: number; to: number; text: string; widgetName: string | null }[] = [];
    buildHide(viewOf(doc, focus)).between(0, doc.length, (from, to, deco) => {
      out.push({
        from,
        to,
        text: doc.slice(from, to),
        widgetName: deco.spec.widget ? deco.spec.widget.constructor.name : null,
      });
    });
    return out;
  }

  function styled(doc: string, className: string, focus?: number): string[] {
    const out: string[] = [];
    buildStyle(viewOf(doc, focus)).between(0, doc.length, (from, to, deco) => {
      if (deco.spec.class === className) out.push(doc.slice(from, to));
    });
    return out;
  }

  test("unordered tasks replace the list mark and checkbox marker with one checkbox widget and no bullet", () => {
    const doc = "- [ ] open\n- [x] done\n- [X] upper\n* [ ] star\n+ [ ] plus";
    const repls = replacements(doc);

    expect(repls.map((r) => r.text)).toEqual([
      "- [ ] ",
      "- [x] ",
      "- [X] ",
      "* [ ] ",
      "+ [ ] ",
    ]);
    expect(repls.every((r) => r.widgetName === "TaskCheckboxWidget")).toBe(true);
    expect(repls.some((r) => r.widgetName === "BulletWidget")).toBe(false);
  });

  test("ordered tasks keep their number marker and replace only the task marker", () => {
    const doc = "1. [ ] first\n2. [x] second";
    const repls = replacements(doc);

    expect(repls.map((r) => r.text)).toEqual(["[ ] ", "[x] "]);
    expect(repls.every((r) => r.widgetName === "TaskCheckboxWidget")).toBe(true);
  });

  test("task checkboxes stay rendered even when the cursor is focused on the task line", () => {
    const doc = "- [ ] active task\n- [x] inactive task";
    const repls = replacements(doc, doc.indexOf("active"));

    expect(repls.map((r) => r.text)).toEqual(["- [ ] ", "- [x] "]);
    expect(repls.every((r) => r.widgetName === "TaskCheckboxWidget")).toBe(true);
  });

  test("checked styling applies only to checked task text and never strikes nested unchecked children", () => {
    const doc = [
      "- [x] finished parent",
      "  - [ ] open child",
      "  - [X] finished child",
      "- [ ] open parent",
      "  - [x] finished nested",
    ].join("\n");

    expect(styled(doc, "cm-md-task-done")).toEqual([
      "finished parent",
      "finished child",
      "finished nested",
    ]);
  });

  test("tasks preserve inline Markdown and CriticMarkup inside their text", () => {
    const doc = "- [x] Check **bold** `code` [docs](https://example.com) <u>key</u> {==note==}{>>@Maya: ok<<}";

    expect(styled(doc, "cm-md-task-done")).toEqual([
      "Check **bold** `code` [docs](https://example.com) <u>key</u> {==note==}{>>@Maya: ok<<}",
    ]);
    expect(styled(doc, "cm-md-strong")).toEqual(["**bold**"]);
    expect(styled(doc, "cm-md-code")).toEqual(["`code`"]);
    expect(styled(doc, "cm-md-underline")).toEqual(["key"]);
  });

  test("regular bullets beside or nested with tasks keep their bullet widget including the trailing space", () => {
    const doc = "- plain bullet\n  - [ ] nested task\n- [x] parent task\n  - nested bullet";
    const repls = replacements(doc);

    expect(repls.map((r) => [r.text, r.widgetName])).toEqual([
      ["- ", "BulletWidget"],
      ["- [ ] ", "TaskCheckboxWidget"],
      ["- [x] ", "TaskCheckboxWidget"],
      ["- ", "BulletWidget"],
    ]);
  });

  test("tasks inside fenced code blocks, standalone insertions, tables, and comment bodies are untouched", () => {
    const doc = [
      "```md",
      "- [ ] inside code",
      "```",
      "",
      "{++",
      "- [x] inside standalone insertion",
      "++}",
      "",
      "| Col |",
      "| --- |",
      "| - [ ] in table |",
      "",
      "Prose{>>@Maya: - [ ] in comment<<}.",
    ].join("\n");

    expect(replacements(doc).filter((r) => r.widgetName === "TaskCheckboxWidget")).toEqual([]);
    expect(styled(doc, "cm-md-task-done")).toEqual([]);
  });
});

describe("always-visual rich preview (no active-line syntax reveal)", () => {
  function focusedView(doc: string, cursor: number): EditorView {
    const state = EditorState.create({
      doc,
      selection: { anchor: cursor },
      extensions: [
        markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
        standaloneInsertionTokensField,
      ],
    });
    return {
      state,
      visibleRanges: [{ from: 0, to: doc.length }],
      hasFocus: true,
    } as unknown as EditorView;
  }

  function hiddenOnActive(doc: string, cursor: number) {
    const out: { text: string; widgetName: string | null }[] = [];
    buildHide(focusedView(doc, cursor)).between(0, doc.length, (from, to, deco) => {
      out.push({
        text: doc.slice(from, to),
        widgetName: deco.spec.widget ? deco.spec.widget.constructor.name : null,
      });
    });
    return out;
  }

  function classesOnActive(doc: string, cursor: number): Array<{ text: string; className: string }> {
    const out: Array<{ text: string; className: string }> = [];
    buildStyle(focusedView(doc, cursor)).between(0, doc.length, (from, to, deco) => {
      if (typeof deco.spec.class === "string") {
        out.push({ text: doc.slice(from, to), className: deco.spec.class });
      }
    });
    return out;
  }

  test("bold, italic, code, strikethrough, and underline stay styled and hidden when the caret is inside them", () => {
    const doc = "Mix **bold**, *italic*, `code`, ~~struck~~, and <u>under</u>.";
    for (const word of ["bold", "italic", "code", "struck", "under"]) {
      const cursor = doc.indexOf(word) + 1;
      expect(hiddenOnActive(doc, cursor).map((h) => h.text)).toEqual([
        "**",
        "**",
        "*",
        "*",
        "`",
        "`",
        "~~",
        "~~",
        "<u>",
        "</u>",
      ]);
    }
    const styled = classesOnActive(doc, doc.indexOf("struck") + 1);
    expect(styled).toContainEqual({ text: "**bold**", className: "cm-md-strong" });
    expect(styled).toContainEqual({ text: "*italic*", className: "cm-md-em" });
    expect(styled).toContainEqual({ text: "`code`", className: "cm-md-code" });
    expect(styled).toContainEqual({ text: "~~struck~~", className: "cm-md-strike" });
    expect(styled).toContainEqual({ text: "under", className: "cm-md-underline" });
  });

  test("ATX headings (including closing hashes), bullets, and blockquotes stay rendered on the active line", () => {
    const heading = "## Section title ##";
    expect(hiddenOnActive(heading, heading.indexOf("Section") + 2).map((h) => h.text)).toEqual([
      "## ",
      " ##",
    ]);

    const bullets = "- alpha\n* beta\n+ gamma";
    expect(hiddenOnActive(bullets, bullets.indexOf("beta") + 1)).toEqual([
      { text: "- ", widgetName: "BulletWidget" },
      { text: "* ", widgetName: "BulletWidget" },
      { text: "+ ", widgetName: "BulletWidget" },
    ]);

    const quote = "> Quoted line\n> > Nested quote";
    expect(hiddenOnActive(quote, quote.indexOf("Nested") + 2).map((h) => h.text)).toEqual([
      "> ",
      "> ",
      "> ",
    ]);
  });

  test("bare # or - without a trailing space stays visible while typing a prefix live", () => {
    expect(hiddenOnActive("#", 1)).toEqual([]);
    expect(hiddenOnActive("##", 2)).toEqual([]);
    expect(hiddenOnActive("-", 1)).toEqual([]);
    expect(hiddenOnActive("*", 1)).toEqual([]);
    expect(hiddenOnActive("# ", 2).map((h) => h.text)).toEqual(["# "]);
    expect(hiddenOnActive("- ", 2)).toEqual([{ text: "- ", widgetName: "BulletWidget" }]);
  });

  test("inline images stay rendered as ImageWidget even when the cursor is on their line", () => {
    const doc = "Before ![Diagram](diagram.png) after.";
    expect(hiddenOnActive(doc, doc.indexOf("Diagram"))).toEqual([
      { text: "![Diagram](diagram.png)", widgetName: "ImageWidget" },
    ]);
  });

  test("angle-bracket and encoded image destinations unwrap cleanly before reaching ImageWidget", () => {
    const doc =
      "A ![plot](<assets/my plot.png>) and ![remote](<https://example.com/a b.png>) and ![https://alt.example](pic.png) and ![https://ref.example][r]\n\n[r]: ref.png";
    const state = EditorState.create({
      doc,
      selection: { anchor: 0 },
      extensions: [
        markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
        standaloneInsertionTokensField,
      ],
    });
    const fakeView = {
      state,
      hasFocus: true,
      visibleRanges: [{ from: 0, to: doc.length }],
    } as unknown as EditorView;
    const urls: string[] = [];
    buildHide(fakeView).between(0, doc.length, (_from, _to, deco) => {
      const widget = deco.spec.widget as { url?: string } | undefined;
      if (widget?.url) urls.push(widget.url);
    });
    expect(urls).toEqual(["assets/my plot.png", "https://example.com/a b.png", "pic.png"]);
  });

  test("inline and display math stay rendered as MathWidget even when the cursor is on their line", () => {
    const doc = "Value $x^2 + 1$ inline.\n\n$$\\sum_{i=1}^n i$$";
    const state = EditorState.create({
      doc,
      selection: { anchor: doc.indexOf("x^2") },
      extensions: [
        markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
        standaloneInsertionTokensField,
      ],
    });
    const rendered: Array<{ text: string; block: boolean; widgetName: string | null }> = [];
    buildMathPreview(state).between(0, doc.length, (from, to, deco) => {
      rendered.push({
        text: doc.slice(from, to),
        block: Boolean(deco.spec.block),
        widgetName: deco.spec.widget ? deco.spec.widget.constructor.name : null,
      });
    });
    expect(rendered).toEqual([
      { text: "$x^2 + 1$", block: false, widgetName: "MathWidget" },
      { text: "$$\\sum_{i=1}^n i$$", block: true, widgetName: "MathWidget" },
    ]);
  });

  test("global raw mode (richPreview = false) removes every preview decoration and reveals every byte", () => {
    const doc = "# Heading\n\n**bold** `code` [link](https://example.com) $x^2$ ![alt](a.png)";
    const rawState = EditorState.create({
      doc,
      extensions: [
        markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
        documentPreviewExtension(false),
      ],
    });
    expect(rawState.doc.toString()).toBe(doc);
    expect(rawState.facet(EditorView.atomicRanges)).toEqual([]);
    expect(rawState.facet(EditorView.decorations)).toEqual([]);
  });
});
