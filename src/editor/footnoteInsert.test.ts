import { describe, expect, test } from "bun:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";

import { CriticMarkup } from "./criticMarkupParser";
import { footnoteEdit } from "./footnoteInsert";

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
  });
});
