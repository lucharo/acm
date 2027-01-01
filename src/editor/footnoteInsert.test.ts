import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { history, undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import { DetailsMarkup } from "../lib/detailsBlocks";
import { CriticMarkup } from "./criticMarkupParser";
import { detailsBlocksInState, foldedDetailsBlockAt, setDetailsOpen } from "./detailsFold";
import { footnoteEdit, footnoteInsert, insertFootnote } from "./footnoteInsert";
import { documentPreviewExtension } from "./previewMode";
import { listRenumber } from "./listRenumber";
import { taskListKeymap } from "./taskList";

let registeredDom = false;
beforeAll(() => {
  if (typeof globalThis.document === "undefined") {
    GlobalRegistrator.register();
    registeredDom = true;
  }
});
afterAll(() => {
  if (registeredDom) GlobalRegistrator.unregister();
});

/** The document after the command with the cursor at `|`; `<` is where Esc returns to
 *  and `|` where typing starts. Null where a footnote cannot go. */
function insertAt(marked: string): string | null {
  const at = marked.indexOf("|");
  const state = EditorState.create({
    doc: marked.replace("|", ""),
    selection: { anchor: at },
    extensions: [markdown({ base: markdownLanguage, extensions: [CriticMarkup] })],
  });
  const edit = footnoteEdit(state);
  if (!edit) return null;
  const after = state.changes(edit.changes).apply(state.doc).toString();
  const out = [...after];
  for (const [pos, char] of ([[edit.mark, "<"], [edit.note, "|"]] as [number, string][]).sort((a, b) => b[0] - a[0])) {
    out.splice(pos, 0, char);
  }
  return out.join("");
}

describe("insert footnote", () => {
  test("the first one: a mark at the cursor and an empty note at the end", () => {
    expect(insertAt("One| two.\n\nLast.\n")).toBe("One[^1]< two.\n\nLast.\n\n[^1]: |\n");
    expect(insertAt("One.|")).toBe("One.[^1]<\n\n[^1]: |");
    expect(insertAt("|")).toBe("[^1]<\n\n[^1]: |");
  });

  test("a link written as its label alone stays a link, with the mark after it", () => {
    const definition = "\n\n[Guide]: https://example.com";
    expect(insertAt(`See [gu|ide] now${definition}`)).toBe(`See [guide] [^1]< now${definition}\n\n[^1]: |`);
    expect(insertAt(`See [guide]| now${definition}`)).toBe(`See [guide] [^1]< now${definition}\n\n[^1]: |`);
    expect(insertAt("An [as|ide]")).toBe("An [as[^1]<ide]\n\n[^1]: |");
  });

  test("a link holding an image, or split over the lines of a quote, stays whole", () => {
    expect(insertAt("[![al|t](a.png) caption](https://x.com)")).toBe("[![alt](a.png) caption](https://x.com)[^1]<\n\n[^1]: |");
    expect(insertAt("> [mul|ti\n> line]\n\n[multi line]: https://x.com")).toBe(
      "> [multi\n> line] [^1]<\n\n[multi line]: https://x.com\n\n[^1]: |",
    );
  });

  test("code touching a link is not taken for part of it", () => {
    expect(insertAt("[li|nk](https://x.com)`code`")).toBe("[link](https://x.com)[^1]<`code`\n\n[^1]: |");
    expect(insertAt("[`code`|](https://x.com) b")).toBe("[`code`](https://x.com)[^1]< b\n\n[^1]: |");
  });

  test("among notes written inside a list item it stays in that item", () => {
    expect(insertAt("- A[^1] b| c[^2]\n\n  [^1]: x\n  [^2]: y\n\n  More")).toBe(
      "- A[^1] b[^2]< c[^3]\n\n  [^1]: x\n  [^2]: |\n  [^3]: y\n\n  More",
    );
    expect(insertAt("- Outer\n  - A[^1] b| c[^2]\n\n    [^1]: x\n    [^2]: y\n        more")).toBe(
      "- Outer\n  - A[^1] b[^2]< c[^3]\n\n    [^1]: x\n    [^2]: |\n    [^3]: y\n        more",
    );
    expect(insertAt("A| b[^1]\n\n    [^1]: code\n\n[^1]: x")).toBe("A[^1]< b[^2]\n\n    [^1]: code\n\n[^1]: |\n[^2]: x");
  });

  test("an equation stays whole, and what looks like a mark in one is not", () => {
    expect(insertAt("So $a|b$ holds")).toBe("So $ab$[^1]< holds\n\n[^1]: |");
    expect(insertAt("A{>>@Sam: $x<<} b| {>>@Sam: y$<<}")).toBe("A{>>@Sam: $x<<} b[^1]< {>>@Sam: y$<<}\n\n[^1]: |");
    expect(insertAt("|A[^1]\n\n[^1]: $x[^1]$")).toBe("[^1]<A[^2]\n\n[^1]: |\n[^2]: $x[^1]$");
    expect(insertAt("{>>@Sam: note<<}$x|y$")).toBe("{>>@Sam: note<<}$xy$[^1]<\n\n[^1]: |");
    expect(insertAt("|![Chart [^1]](chart.png) A[^1]\n\n[^1]: x")).toBe("[^1]<![Chart [^1]](chart.png) A[^2]\n\n[^1]: |\n[^2]: x");
    expect(insertAt("|A[^1]\n\n[^1]: y\n\n    ![Chart [^1]](chart.png)")).toBe(
      "[^1]<A[^2]\n\n[^1]: |\n[^2]: y\n\n    ![Chart [^1]](chart.png)",
    );
    expect(insertAt('|A[^1] [link](https://x.com "price $5") b[^2] $x$\n\n[^1]: x\n[^2]: y')).toBe(
      '[^1]<A[^2] [link](https://x.com "price $5") b[^3] $x$\n\n[^1]: |\n[^2]: x\n[^3]: y',
    );
    expect(insertAt("|![Cost $5](chart.png) A[^1] $x$\n\n[^1]: x")).toBe("[^1]<![Cost $5](chart.png) A[^2] $x$\n\n[^1]: |\n[^2]: x");
    expect(insertAt("A[^9007199254740992]|\n\n[^9007199254740992]: x")).toBe("A[^9007199254740992][^1]<\n\n[^9007199254740992]: x\n[^1]: |");
    expect(insertAt("|[link](https://x.com)")).toBe("[^1]< [link](https://x.com)\n\n[^1]: |");
    expect(insertAt("{=={++new++}|==}{>>@a: note<<}")).toBe("{=={++new++}==}{>>@a: note<<}[^1]<\n\n[^1]: |");
    expect(insertAt("|A[^1] $x[^1]$\n\n[^1]: x")).toBe("[^1]<A[^2] $x[^1]$\n\n[^1]: |\n[^2]: x");
  });

  test("a thread on nested highlights stays one thread", () => {
    expect(insertAt("{=={==span==}|{>>@a: one<<}==}{>>@b: two<<} on")).toBe(
      "{=={==span==}{>>@a: one<<}==}{>>@b: two<<}[^1]< on\n\n[^1]: |",
    );
  });

  test("a backslash before the mark does not turn it into plain text", () => {
    expect(insertAt("Text \\|")).toBe("Text \\ [^1]<\n\n[^1]: |");
    expect(insertAt("Text \\\\|")).toBe("Text \\\\[^1]<\n\n[^1]: |");
  });

  test("marks between two comments that each hold one backtick move up with their notes", () => {
    expect(insertAt("|A[^1]{>>@Sam: `one<<} b[^2]{>>@Sam: two`<<}\n\n[^1]: x\n[^2]: y")).toBe(
      "[^1]<A[^2]{>>@Sam: `one<<} b[^3]{>>@Sam: two`<<}\n\n[^1]: |\n[^2]: x\n[^3]: y",
    );
  });

  test("marks inside notes move up too, on the first line and in later paragraphs, but not in a note's code", () => {
    expect(
      insertAt("|A[^1] B[^2]\n\n[^1]: See[^2]\n\n    And [^2].\n\n    `[^2]`\n\n        code [^2]\n\n[^2]: y"),
    ).toBe(
      "[^1]<A[^2] B[^3]\n\n[^1]: |\n[^2]: See[^3]\n\n    And [^3].\n\n    `[^2]`\n\n        code [^2]\n\n[^3]: y",
    );
  });

  test("a label-only link matches its definition whatever the spacing and case, and the definition takes no mark", () => {
    expect(insertAt("[ gu|ide ]\n\n[Guide]: https://x.com")).toBe("[ guide ] [^1]<\n\n[Guide]: https://x.com\n\n[^1]: |");
    expect(insertAt("[STRA|SSE]\n\n[Straße]: https://x.com")).toBe("[STRASSE] [^1]<\n\n[Straße]: https://x.com\n\n[^1]: |");
    expect(insertAt("See [guide]\n\n[gui|de]: https://x.com")).toBeNull();
  });

  test("a backtick in one note and one in the next do not hide the second note", () => {
    expect(insertAt("|A[^1] B[^2]\n\n[^1]: `one\n[^2]: two`")).toBe(
      "[^1]<A[^2] B[^3]\n\n[^1]: |\n[^2]: `one\n[^3]: two`",
    );
  });

  test("comment delimiters quoted as code hide nothing between them", () => {
    expect(insertAt("|`{>>` A[^1] `<<}`\n\n[^1]: x")).toBe("[^1]<`{>>` A[^2] `<<}`\n\n[^1]: |\n[^2]: x");
    expect(insertAt("`{>>` A| `<<}`")).toBe("`{>>` A[^1]< `<<}`\n\n[^1]: |");
  });

  test("a link's title in a note is left alone", () => {
    expect(insertAt('|A[^1] B[^2]\n\n[^1]: [link](https://x.com "v [^2]")\n[^2]: y')).toBe(
      '[^1]<A[^2] B[^3]\n\n[^1]: |\n[^2]: [link](https://x.com "v [^2]")\n[^3]: y',
    );
  });

  test.each([
    // The caret in the marks where the halves meet: the mark goes to the new wording.
    ["{--old-|-}{++new++}", "{--old--}{++[^1]<new++}\n\n[^1]: |"],
    ["{--old--}|{++new++}", "{--old--}{++[^1]<new++}\n\n[^1]: |"],
    ["{--old--}{+|+new++}", "{--old--}{++[^1]<new++}\n\n[^1]: |"],
    ["{++new+|+}{--old--}", "{++new[^1]<++}{--old--}\n\n[^1]: |"],
    ["{++new++}{-|-old--}", "{++new[^1]<++}{--old--}\n\n[^1]: |"],
    // In either wording it stays where it is.
    ["{--ol|d--}{++new++}", "{--ol[^1]<d--}{++new++}\n\n[^1]: |"],
    ["{--old--}{++ne|w++}", "{--old--}{++ne[^1]<w++}\n\n[^1]: |"],
    ["{--old--}{++a~|>b++}", "{--old--}{++a~[^1]<>b++}\n\n[^1]: |"],
  ])("a replacement written as two halves stays whole: %s", (before, after) => {
    expect(insertAt(before)).toBe(after);
  });

  test("the arrow of a replacement stays whole", () => {
    expect(insertAt("{~~old~|>new~~}")).toBe("{~~old[^1]<~>new~~}\n\n[^1]: |");
  });

  test("a note shown inside a code block is not one", () => {
    expect(insertAt("|A[^1]\n\n    [^1]: code\n    more [^1]\n\n[^1]: x")).toBe(
      "[^1]<A[^2]\n\n    [^1]: code\n    more [^1]\n\n[^1]: |\n[^2]: x",
    );
  });

  test("after the others it follows them, spaced as they are", () => {
    expect(insertAt("A[^1] b|.\n\n[^1]: first")).toBe("A[^1] b[^2]<.\n\n[^1]: first\n[^2]: |");
    expect(insertAt("A[^1] b[^2] c|\n\n[^1]: x\n\n[^2]: y\n")).toBe(
      "A[^1] b[^2] c[^3]<\n\n[^1]: x\n\n[^2]: y\n\n[^3]: |\n",
    );
  });

  test("between others it takes its place in reading order, and later marks and notes move up together", () => {
    expect(insertAt("A[^1] b| c[^2] d[^3] e[^2].\n\n[^1]: x\n[^2]: y\n[^3]: z\n")).toBe(
      "A[^1] b[^2]< c[^3] d[^4] e[^3].\n\n[^1]: x\n[^2]: |\n[^3]: y\n[^4]: z\n",
    );
    expect(insertAt("|A[^1]\n\n[^1]: x")).toBe("[^1]<A[^2]\n\n[^1]: |\n[^2]: x");
    expect(insertAt("|A[^1]\n\n[^1]: x\n\n[^2]: y")).toBe("[^1]<A[^2]\n\n[^1]: |\n\n[^2]: x\n\n[^3]: y");
    expect(insertAt("A[^9] b| c[^10]\n\n[^9]: x\n[^10]: y")).toBe("A[^9] b[^10]< c[^11]\n\n[^9]: x\n[^10]: |\n[^11]: y");
  });

  test("a note kept above the cursor is numbered and placed the same way", () => {
    expect(insertAt("A[^1]\n\n[^1]: x\n[^2]: y\n\nB| c[^2]")).toBe("A[^1]\n\n[^1]: x\n[^2]: |\n[^3]: y\n\nB[^2]< c[^3]");
  });

  test("named notes, and numbers inside code and comments, are not renumbered", () => {
    expect(insertAt("A| `[^1]` b[^why] c[^1]{>>@Sam: see [^1]<<}\n\n[^why]: w\n[^1]: x")).toBe(
      "A[^1]< `[^1]` b[^why] c[^2]{>>@Sam: see [^1]<<}\n\n[^why]: w\n[^1]: |\n[^2]: x",
    );
  });

  test("a zero-padded label is a name, and an escaped bracket is not a mark", () => {
    expect(insertAt("|A[^1] b[^01] \\[^1] \\\\[^1]\n\n[^1]: x\n[^01]: y")).toBe(
      "[^1]<A[^2] b[^01] \\[^1] \\\\[^2]\n\n[^1]: |\n[^2]: x\n[^01]: y",
    );
  });

  test("code far below what the editor has parsed is still code", () => {
    const filler = "A paragraph of ordinary words to read.\n\n".repeat(3000);
    expect(insertAt(`|A[^1]\n\n${filler}\`\`\`\n[^1]\n\`\`\`\n\n[^1]: x`)).toBe(
      `[^1]<A[^2]\n\n${filler}\`\`\`\n[^1]\n\`\`\`\n\n[^1]: |\n[^2]: x`,
    );
  });

  test("a mark never splits markup, a comment from its text, or another mark", () => {
    expect(insertAt("{++new|++}")).toBe("{++new[^1]<++}\n\n[^1]: |");
    expect(insertAt("{+|+new++} x")).toBe("[^1]<{++new++} x\n\n[^1]: |");
    expect(insertAt("{==a==}|{>>@Sam: b<<}{>>@claude: c<<} d")).toBe(
      "{==a==}{>>@Sam: b<<}{>>@claude: c<<}[^1]< d\n\n[^1]: |",
    );
    expect(insertAt("A[^|1]\n\n[^1]: x")).toBe("A[^1][^2]<\n\n[^1]: x\n[^2]: |");
  });

  test("nothing happens inside code, a comment or a note", () => {
    expect(["`a|b`", "```\na|b\n```", "a{>>@Sam: b|c<<}", "a[^1]\n\n[^1]: x|"].map(insertAt)).toEqual([null, null, null, null]);
    for (const [where, text] of [
      ["the end of a code block", "```\na\n```|"],
      ["a link's address", "[a](https://x.com/b|c)"],
      ["the end of a link's address", "[a](https://x.com|)"],
      ["a reference link's label", "[a][b|c]\n\n[bc]: https://x.com"],
      ["a link's title", "[a](https://x.com 'b| c')"],
      ["a note's second line", "a[^1]\n\n[^1]: x\n    y|z"],
      ["a note's second paragraph", "a[^1]\n\n[^1]: x\n\n    y|z"],
      ["the gap before it", "a[^1]\n\n[^1]: x\n|\n    y"],
      ["a document ending in an unfinished code block", "a|\n\n```\nb"],
    ]) expect([where, insertAt(text)]).toEqual([where, null]);
    expect(insertAt("a[^1]\n\n[^1]: x\n\nb|")).toBe("a[^1]\n\n[^1]: x\n\nb[^2]<\n\n[^2]: |");
  });

  test("a mark goes after a link rather than into its text, and stays out of a bare address", () => {
    expect(insertAt("See [th|is](https://x.com) now")).toBe("See [this](https://x.com)[^1]< now\n\n[^1]: |");
    expect(insertAt("See https://x.com/a| now")).toBe("See https://x.com/a [^1]< now\n\n[^1]: |");
    expect(insertAt("a[^1]|[^2]\n\n[^1]: x\n[^2]: y")).toBe("a[^1][^2]<[^3]\n\n[^1]: x\n[^2]: |\n[^3]: y");
    expect(insertAt("{==a==}| {>>@Sam: b<<} c")).toBe("{==a==} {>>@Sam: b<<}[^1]< c\n\n[^1]: |");
  });

  test("right beside inline code is outside it, and a link's address keeps its text", () => {
    expect(insertAt("Use `a`| now")).toBe("Use `a`[^1]< now\n\n[^1]: |");
    expect(insertAt('|A [b](https://x.com "v [^1]") c[^1][^2]\n\n[^1]: https://x.com\n[^2]: y')).toBe(
      '[^1]<A [b](https://x.com "v [^1]") c[^2][^3]\n\n[^1]: |\n[^2]: https://x.com\n[^3]: y',
    );
    expect(insertAt("|A [b](https://x.com/[^1]) c[^1]\n\n[^1]: x")).toBe(
      "[^1]<A [b](https://x.com/[^1]) c[^2]\n\n[^1]: |\n[^2]: x",
    );
  });
});

describe("insert footnote in the drawn editor", () => {
  function mount(marked: string): EditorView {
    const at = marked.indexOf("|");
    return new EditorView({
      parent: document.body.appendChild(document.createElement("div")),
      state: EditorState.create({
        doc: marked.replace("|", ""),
        selection: { anchor: at },
        // The order the editor installs them in.
        extensions: [
          history(),
          taskListKeymap,
          markdown({ base: markdownLanguage, extensions: [CriticMarkup, DetailsMarkup] }),
          documentPreviewExtension(true),
          footnoteInsert,
          listRenumber(() => false),
        ],
      }),
    });
  }
  const press = (view: EditorView, key: string) =>
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const shown = (view: EditorView) => {
    const text = view.state.doc.toString();
    const { head } = view.state.selection.main;
    return `${text.slice(0, head)}|${text.slice(head)}`;
  };

  test("/footnote and Enter works in a list, a checklist and a quote; Esc goes back; one undo removes both halves", () => {
    for (const start of ["- ", "- [ ] ", "> ", ""]) {
      const view = mount(`${start}A /footnote|`);
      press(view, "Enter");
      expect(shown(view)).toBe(`${start}A[^1]\n\n[^1]: |`);
      press(view, "Escape");
      expect(shown(view)).toBe(`${start}A[^1]|\n\n[^1]: `);
      undo(view);
      expect(view.state.doc.toString()).toBe(`${start}A /footnote`);
      view.destroy();
    }
  });

  test("/footnote as a line's first word keeps the list, checklist, quote or heading", () => {
    for (const start of ["- ", "- [ ] ", "1. ", "a. ", "ii) ", "> ", "> - ", "## "]) {
      const view = mount(`${start}/footnote|`);
      press(view, "Enter");
      expect(shown(view)).toBe(`${start}[^1]\n\n[^1]: |`);
      view.destroy();
    }
  });

  test("the way back stays through a note's further lines, and ends on leaving it", () => {
    const view = mount("A|\n\nB");
    insertFootnote(view);
    view.dispatch(view.state.replaceSelection(" first\n    [^example]: second"));
    press(view, "Escape");
    expect(view.state.selection.main.head).toBe("A[^1]".length);

    view.dispatch({ selection: { anchor: "A[^1]\n\nB".length } });
    insertFootnote(view);
    view.dispatch({ selection: { anchor: 0 } });
    press(view, "Escape");
    expect(view.state.selection.main.head).toBe(0);
    view.destroy();
  });

  test("a list renumbered by the same edit does not move the cursor off the note, or Esc off the mark", () => {
    const view = mount("9. A| text\n100. B");
    expect(insertFootnote(view)).toBe(true);
    expect(shown(view)).toBe("9. A[^1] text\n10. B\n\n[^1]: |");
    press(view, "Escape");
    expect(shown(view)).toBe("9. A[^1]| text\n10. B\n\n[^1]: ");
    view.destroy();
  });

  test("/footnote in a link's text puts the mark after the link and takes the command away", () => {
    const view = mount("[this /footnote|](https://x.com) now");
    press(view, "Enter");
    expect(shown(view)).toBe("[this](https://x.com)[^1] now\n\n[^1]: |");
    view.destroy();
  });

  test("/footnote in a link written as its label alone keeps the link, and one undo brings the command back", () => {
    const view = mount("See [guide /footnote|]\n\n[guide]: https://x.com");
    press(view, "Enter");
    expect(shown(view)).toBe("See [guide] [^1]\n\n[guide]: https://x.com\n\n[^1]: |");
    undo(view);
    expect(view.state.doc.toString()).toBe("See [guide /footnote]\n\n[guide]: https://x.com");
    view.destroy();
  });

  test("Enter elsewhere is untouched", () => {
    const view = mount("- see/footnote|");
    press(view, "Enter");
    expect(view.state.doc.toString()).toBe("- see/footnote\n- ");
    view.destroy();
  });

  test("notes in a folded section move up whole, and the section opens at the new one", () => {
    const section = (notes: string) => `<details>\n<summary>Notes</summary>\n\n${notes}\n\n</details>\n`;
    const view = mount(`A| b[^1]\n\n${section("[^1]: x")}`);
    expect(foldedDetailsBlockAt(view.state, view.state.doc.toString().indexOf("[^1]: x"))).not.toBeNull();

    expect(insertFootnote(view)).toBe(true);

    expect(shown(view)).toBe(`A[^1] b[^2]\n\n${section("[^1]: |\n[^2]: x")}`);
    expect(foldedDetailsBlockAt(view.state, view.state.selection.main.head)).toBeNull();
    view.destroy();
  });

  test("going back opens the section the mark is in", () => {
    const view = mount("<details open>\n<summary>More</summary>\n\nA|\n\n</details>\n\nEnd\n");
    insertFootnote(view);
    const block = detailsBlocksInState(view.state)[0];
    view.dispatch({ effects: setDetailsOpen.of({ openTagFrom: block.openTagFrom, open: false }) });
    const mark = view.state.doc.toString().indexOf("[^1]") + 4;
    expect(foldedDetailsBlockAt(view.state, mark)).not.toBeNull();

    press(view, "Escape");

    expect(view.state.selection.main.head).toBe(mark);
    expect(foldedDetailsBlockAt(view.state, mark)).toBeNull();
    view.destroy();
  });
});
