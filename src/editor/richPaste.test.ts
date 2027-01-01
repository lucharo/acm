// What a paste from another app becomes. The HTML is what each kind of app really puts on
// the clipboard, shortened.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { asMarkdown, markdownBlocks, richPaste } from "./richPaste";

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

const converted = (html: string) => {
  const found = markdownBlocks(html);
  return found && asMarkdown(found);
};

describe("copied HTML as Markdown", () => {
  test("a writing app: headings, emphasis, links, a quotation and a rule", () => {
    expect(
      converted(
        '<h1>Tools that <strong>wait</strong></h1><p>The <strong>best </strong>tool is a <em>pencil</em>.<br>It waits.</p>' +
          '<blockquote><p>One.</p><p>Two.</p></blockquote><hr><p>See <a href="https://calmtech.com/a_(b)">calm tech</a>, <code>x_y</code> and <s>this</s>.</p>',
      ),
    ).toBe(
      "# Tools that wait\n\nThe **best** tool is a *pencil*.  \nIt waits.\n\n> One.\n>\n> Two.\n\n---\n\n" +
        "See [calm tech](https://calmtech.com/a_(b)), `x_y` and ~~this~~.",
    );
  });

  test("Google Docs: weight in styles, inside a bold tag that is not bold", () => {
    expect(
      converted(
        '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><h2 dir="ltr"><span style="font-weight:400">Plan</span></h2>' +
          '<p dir="ltr"><span style="font-weight:400">A </span><span style="font-weight:700">bo</span><span style="font-weight:700">ld</span><span style="font-style:italic"> word</span></p>' +
          '<ul><li dir="ltr"><p dir="ltr"><span>One</span></p></li><ul><li><p>Under one</p></li></ul><li><p>Two</p></li></ul></b>',
      ),
    ).toBe("## Plan\n\nA **bold** *word*\n\n- One\n  - Under one\n- Two");
  });

  test("Word: lists that are paragraphs with their bullets written out", () => {
    const item = (level: number, sign: string, text: string) =>
      `<p class=MsoListParagraph style='margin-left:36pt;mso-list:l0 level${level} lfo1'><![if !supportLists]><span style='mso-list:Ignore'>${sign}<span>&nbsp;&nbsp; </span></span><![endif]>${text}<o:p></o:p></p>`;
    expect(
      converted(`<p class=MsoNormal>Before</p>${item(1, "·", "One")}${item(2, "o", "Under one")}${item(1, "·", "<b>Two</b>")}<p class=MsoNormal>After</p>${item(1, "1.", "First")}`),
    ).toBe("Before\n\n- One\n  - Under one\n- **Two**\n\nAfter\n\n1. First");
    expect(converted(`${item(1, "·", "One")}${item(1, "3.", "Three").replace("margin", "font-weight:700;margin")}${item(1, "4.", "Four")}`)).toBe(
      "- One\n\n3. **Three**\n4. Four",
    );
  });

  test("lists: numbers, a list in an item, a second paragraph and tasks", () => {
    expect(converted("<ol start='3'><li>Three<ul><li>In it</li></ul></li><li><p>Four</p><p>More</p></li></ol>")).toBe(
      "3. Three\n   - In it\n4. Four\n\n   More",
    );
    expect(converted("<ol><li value='5'>Fifth</li><li>Sixth</li></ol>")).toBe("5. Fifth\n6. Sixth");
    expect(converted("<ol><li value='0'>Zero</li><li>One</li></ol>")).toBe("0. Zero\n1. One");
    expect(converted('<ul><li><input type="checkbox" checked>Done</li><li><input type="checkbox">Not yet</li></ul>')).toBe(
      "- [x] Done\n- [ ] Not yet",
    );
  });

  test("a table and a block of code", () => {
    expect(converted("<table><tr><th>Name</th><th>What</th></tr><tr><td>a|b</td><td><b>c</b></td></tr></table><pre><code>x = 1\n  y\n</code></pre>")).toBe(
      "| Name | What |\n| --- | --- |\n| a\\|b | **c** |\n\n```\nx = 1\n  y\n```",
    );
  });

  test("formatting on a paragraph or around several, and marks that overlap", () => {
    expect(converted('<p style="font-weight:700">Bold</p><div style="font-style:italic"><p>One</p><p>Two <span style="font-style:normal">not</span></p></div>')).toBe(
      "**Bold**\n\n*One*\n\n*Two* not",
    );
    expect(converted('<p><b>a <i>b</i></b><i> c</i> <a href="https://x.org/?q=&amp;copy;">to <b>x</b></a></p>')).toBe(
      "**a *b*** *c* [to **x**](https://x.org/?q=\\&copy;)",
    );
  });

  test("a mark inside a longer one stays inside it, in a heading too", () => {
    expect(converted('<p><i>pre<b>fix</b>ed</i></p><div style="font-style:italic"><h2>Title</h2></div>')).toBe(
      "*pre**fix**ed*\n\n## *Title*",
    );
    expect(converted("<p><i>pre<b>fix</b>ed</i> <b>a<span>b</span><span>c</span><span>d</span></b> <b><code>x</code> y</b></p>")).toBe(
      "*pre**fix**ed* **abcd** **`x` y**",
    );
  });

  test("marks stay where Markdown reads them: beside a letter, and within a paragraph", () => {
    expect(converted("<p>A <b>(important)</b>word, and<i>(this)</i> one</p>")).toBe("A **(important**)word, and(*this)* one");
    expect(converted("<b>One<br><br>Two<br>three</b>")).toBe("**One**\n\n**Two  \nthree**");
    expect(converted("<b>One<br>\n<br>Two</b> <strike>gone</strike>")).toBe("**One**\n\n**Two** ~~gone~~");
    expect(converted("<strike>gone</strike>")).toBe("~~gone~~");
    expect(converted("<p><b><code>x</code></b>y <b><code>x</code></b></p>")).toBe("`x`y **`x`**");
  });

  test("where Markdown has no way to write it, the words go in without a mark that would show", () => {
    expect(converted("<p><b><i>(x)</i></b>word and <a href='https://x.org'>a link</a></p>")).toBe("(x)word and [a link](https://x.org)");
    expect(converted("<p><code>a<b>b</b>c</code></p>")).toBe("`abc`");
  });

  test("a caption, a cell with a bar in it, and a list of definitions", () => {
    expect(converted("<table><caption>In thousands</caption><tr><th>A</th></tr><tr><td><code>a\\|b|c</code></td></tr></table>")).toBe(
      "In thousands\n\n| A |\n| --- |\n| `a\\\\\\|b\\|c` |",
    );
    expect(converted("<dl><dt><b>Name</b></dt><dd>Value</dd></dl>")).toBe("**Name**\n\nValue");
  });

  test("a table around another is only layout", () => {
    expect(converted("<table><tr><td>Side</td><td><table><tr><th>A</th></tr><tr><td>1</td></tr></table></td></tr></table>")).toBe(
      "Side\n\n| A |\n| --- |\n| 1 |",
    );
  });

  test("code keeps every character, ticks included", () => {
    expect(converted("<p><code>a****b</code> <code>`c`</code></p><pre>```\nx\n```</pre>")).toBe(
      "`a****b` `` `c` ``\n\n````\n```\nx\n```\n````",
    );
  });

  test("code keeps its line breaks in a block, and none in a sentence", () => {
    expect(converted("<pre>a<br>  b</pre><p>Run <code>x<br>y</code>.</p><p><code>    z</code></p>")).toBe("```\na\n  b\n```\n\nRun `x y`.\n\n`z`");
  });

  test("a merged cell leaves the others in their columns", () => {
    expect(
      converted(
        '<table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td colspan="2"><p>First</p><p>Second</p></td><td rowspan="2">c</td></tr><tr><td>a</td><td>b</td></tr></table>',
      ),
    ).toBe("| A | B | C |\n| --- | --- | --- |\n| First Second |  | c |\n| a | b |  |");
  });

  test("text with no formatting, and code from an editor, are left to the plain text", () => {
    expect(converted('<meta charset="utf-8"><span style="color: red">Only words</span>')).toBeNull();
    expect(converted("<p>One.</p><p>Two.</p>")).toBeNull();
    expect(converted('<p>Shown <span hidden>not </span><b>text</b><i style="display: none">nor this</i></p>')).toBe("Shown **text**");
    expect(converted('<span style="font-weight:700;white-space:pre-wrap">Bold</span>')).toBe("**Bold**");
    expect(
      converted('<div style="font-family: Menlo; white-space: pre;"><div><span style="font-weight: bold;">const</span> a = 1;</div></div>'),
    ).toBeNull();
  });
});

describe("the paste", () => {
  function pasted(doc: string, at: number, html: string, shiftKey?: boolean): string {
    const view = new EditorView({
      state: EditorState.create({ doc, selection: { anchor: at }, extensions: [markdown({ base: markdownLanguage }), richPaste] }),
      parent: document.body,
    });
    // Without a key, it comes from a menu.
    if (shiftKey !== undefined) view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "v", metaKey: true, shiftKey, bubbles: true }));
    const event = new Event("paste", { bubbles: true, cancelable: true });
    const data = { "text/html": html, "text/plain": "plain" } as Record<string, string>;
    Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => data[type] ?? "", files: [], types: Object.keys(data) } });
    view.contentDOM.dispatchEvent(event);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keyup", { key: "v", bubbles: true }));
    const text = view.state.doc.toString();
    view.destroy();
    return text;
  }

  test("a few words join the sentence; a heading starts its own line", () => {
    expect(pasted("Say  now.", 4, "<b>this</b>")).toBe("Say **this** now.");
    expect(pasted("Say now.", 4, "<b>this </b>")).toBe("Say **this** now.");
    expect(pasted("Before after", 7, "<h2>Title</h2>")).toBe("Before \n\n## Title\n\nafter");
    expect(pasted("Before\n\nafter", 7, "<h2>Title</h2>")).toBe("Before\n\n## Title\n\nafter");
    expect(pasted("Before\n\n\n\nafter", 8, "<h2>Title</h2>")).toBe("Before\n\n## Title\n\nafter");
  });

  test("where a mark could not be read beside the letters there, those words go in without it", () => {
    expect(pasted("A word", 2, "<b>(so)</b>")).toBe("A (so)word");
    expect(pasted("A  word", 2, "<b>(so)</b>")).toBe("A **(so)** word");
    expect(pasted("`one`", 5, "<code>two</code>")).toBe("`one`plain");
    expect(pasted("Aword", 1, "<p><b>(x)</b></p><p><i>tail</i></p>")).toBe("A(x)\n\ntailword");
    expect(pasted("word", 0, "<h2><em>Title:</em></h2>")).toBe("## *Title:*\n\nword");
  });

  test("Cmd+Shift+V pastes the words alone, and the next paste is itself again", () => {
    expect(pasted("", 0, "<b>this</b>", true)).toBe("plain");
    expect(pasted("", 0, "<b>this</b>")).toBe("**this**");
    expect(pasted("", 0, "<b>this</b>", false)).toBe("**this**");
  });

  test("inside code or a bold word, the plain text goes in; after one, the Markdown does", () => {
    expect(pasted("**ab**", 3, "<b>this</b>")).toBe("**aplainb**");
    expect(pasted("<https://x.org/path>", 15, "<b>this</b>")).toBe("<https://x.org/plainpath>");
    expect(pasted("**ab** ", 7, "<b>this</b>")).toBe("**ab** **this**");
    expect(pasted("```\n\n```", 4, "<b>this</b>")).toBe("```\nplain\n```");
  });
});
