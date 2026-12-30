// What a paste from another app becomes. The HTML is what each kind of app really puts on
// the clipboard, shortened.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdownBlocks, richPaste } from "./richPaste";

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

const converted = (html: string) => markdownBlocks(html)?.map((block) => block.text).join("\n\n") ?? null;

describe("copied HTML as Markdown", () => {
  test("a writing app: headings, emphasis, links, a quotation and a rule", () => {
    expect(
      converted(
        '<h1>Tools that <strong>wait</strong></h1><p>The <strong>best </strong>tool is a <em>pencil</em>.<br>It waits.</p>' +
          '<blockquote><p>One.</p><p>Two.</p></blockquote><hr><p>See <a href="https://calmtech.com/a_(b)">calm tech</a>, <code>x_y</code> and <s>this</s>.</p>',
      ),
    ).toBe(
      "# Tools that wait\n\nThe **best** tool is a *pencil*.\nIt waits.\n\n> One.\n>\n> Two.\n\n---\n\n" +
        "See [calm tech](https://calmtech.com/a_%28b%29), `x_y` and ~~this~~.",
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

  test("lists: numbers, a list in an item, a second paragraph and tasks", () => {
    expect(converted("<ol start='3'><li>Three<ul><li>In it</li></ul></li><li><p>Four</p><p>More</p></li></ol>")).toBe(
      "3. Three\n   - In it\n4. Four\n\n   More",
    );
    expect(converted('<ul><li><input type="checkbox" checked>Done</li><li><input type="checkbox">Not yet</li></ul>')).toBe(
      "- [x] Done\n- [ ] Not yet",
    );
  });

  test("a table and a block of code", () => {
    expect(converted("<table><tr><th>Name</th><th>What</th></tr><tr><td>a|b</td><td><b>c</b></td></tr></table><pre><code>x = 1\n  y\n</code></pre>")).toBe(
      "| Name | What |\n| --- | --- |\n| a\\|b | **c** |\n\n```\nx = 1\n  y\n```",
    );
  });

  test("text with no formatting, and code from an editor, are left to the plain text", () => {
    expect(converted('<meta charset="utf-8"><span style="color: red">Only words</span>')).toBeNull();
    expect(converted("<p>One.</p><p>Two.</p>")).toBeNull();
    expect(
      converted('<div style="font-family: Menlo; white-space: pre;"><div><span style="font-weight: bold;">const</span> a = 1;</div></div>'),
    ).toBeNull();
  });
});

describe("the paste", () => {
  function pasted(doc: string, at: number, html: string): string {
    const view = new EditorView({
      state: EditorState.create({ doc, selection: { anchor: at }, extensions: [markdown({ base: markdownLanguage }), richPaste] }),
      parent: document.body,
    });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    const data = { "text/html": html, "text/plain": "plain" } as Record<string, string>;
    Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => data[type] ?? "", files: [], types: Object.keys(data) } });
    view.contentDOM.dispatchEvent(event);
    const text = view.state.doc.toString();
    view.destroy();
    return text;
  }

  test("a few words join the sentence; a heading starts its own line", () => {
    expect(pasted("Say  now.", 4, "<b>this</b>")).toBe("Say **this** now.");
    expect(pasted("Before after", 7, "<h2>Title</h2>")).toBe("Before \n\n## Title\n\nafter");
    expect(pasted("Before\n\nafter", 7, "<h2>Title</h2>")).toBe("Before\n\n## Title\n\nafter");
    expect(pasted("Before\n\n\n\nafter", 8, "<h2>Title</h2>")).toBe("Before\n\n## Title\n\nafter");
  });

  test("inside code, the plain text goes in", () => {
    expect(pasted("```\n\n```", 4, "<b>this</b>")).toBe("```\nplain\n```");
  });
});
