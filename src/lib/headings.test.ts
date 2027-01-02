import { describe, expect, test } from "bun:test";
import { scanTokens } from "./criticmarkup";
import { documentHeadings, headingAt, railHeadings } from "./headings";

const read = (doc: string) => documentHeadings(doc, scanTokens(doc));
/** `level text`, with a `+` for a heading that is only proposed. */
const list = (doc: string) => read(doc).map((h) => `${h.level} ${h.text}${h.added ? " +" : ""}`);

describe("the table of contents shows each heading as it reads now (#134)", () => {
  test("a replacement shows the old wording only, a deletion stays, an addition is left out", () => {
    expect(list("### {~~packing~>What to pack for a cold week~~}")).toEqual(["3 packing"]);
    expect(list("## What {--not --}to pack{++ in winter++}")).toEqual(["2 What not to pack"]);
    expect(list("# {--Old title--}")).toEqual(["1 Old title"]);
  });

  test.each([
    ["{--# Old title--}{++# New title++}", 3],
    ["{++# New title++}{--# Old title--}", "{++# New title++}{--".length],
    ["{~~# Old title~># New title~~}", 3],
  ])("a replacement written %s points at its old wording", (doc, from) => {
    expect(read(doc)).toEqual([{ level: 1, text: "Old title", from, added: false }]);
  });

  test("comments and highlights leave only the words, marks inside a highlight included", () => {
    expect(list("## {==What to {~~take~>pack~~}==}{>>@Sam: # Which?<<} today")).toEqual(["2 What to take today"]);
    expect(list("## Coats{>>@Sam: SUGGEST: Jackets<<}")).toEqual(["2 Coats"]);
  });

  test("a highlight or comment that starts a line earlier brings none of its words along", () => {
    expect(list("{==Intro text\n## Heading==}{>>@Sam: Both?<<}")).toEqual(["2 Heading"]);
    expect(list("Text{>>@Sam: see\n# x<<}\n\n# Real")).toEqual(["1 Real"]);
  });

  test("a heading that is only proposed shows its words, marked", () => {
    expect(list("### {++New section++}")).toEqual(["3 New section +"]);
    expect(list("## {++Packing++} {++list++}")).toEqual(["2 Packing list +"]);
    expect(list("{++Read this. ++}## Next")).toEqual(["2 Next"]);
    expect(list("Text.\n\n{++## New section\n\nWords.\n\n### Part++}\n\n## Next")).toEqual([
      "2 New section +",
      "3 Part +",
      "2 Next",
    ]);
  });

  test("a heading to be removed, marks and all, is still there, and a replaced one shows the old", () => {
    expect(list("{--## Old\nWords.--}")).toEqual(["2 Old"]);
    expect(list("{~~## Old\nWords.~>## New\nMore.~~}")).toEqual(["2 Old"]);
  });

  test("lines in a code block are no headings, whatever closes it", () => {
    expect(list("# A\n\n```sh\n# install\n~~~\n# more\n```\n\n## B\n\n~~~~\n~~~\n# x\n~~~~\n\n# C")).toEqual(["1 A", "2 B", "1 C"]);
  });

  test("a code block that is proposed, replaced or changed hides no heading after it", () => {
    expect(list("{++```sh\necho hi\n```++}\n\n# Next")).toEqual(["1 Next"]);
    expect(list("{++## New\n\n```sh\n# x\n```++}\n\n# Next")).toEqual(["2 New +", "1 Next"]);
    expect(list("{++```sh\n# x++}\n\n# Next")).toEqual(["1 Next"]);
    expect(list("```sh\n# x\n{--# y--}\n```\n\n# Next")).toEqual(["1 Next"]);
    expect(list("```{~~js~>ts~~}\n# x\n```\n\n# Next")).toEqual(["1 Next"]);
    expect(list("{~~See below~>```sh\n# x\n```~~}\n\n# Next")).toEqual(["1 Next"]);
    expect(list("{~~```js\n# a\n```~>```ts\n# b\n```~~}\n\n# Next")).toEqual(["1 Next"]);
    expect(list("```inline``` code\n\n# Next")).toEqual(["1 Next"]);
  });

  test("each points at its own line, and one without words is left out", () => {
    const doc = "Text\n\n# {~~a~>b~~}\n\n{++## c++}\n\n## {>>@Sam: name?<<}";
    expect(read(doc).map((h) => [doc.slice(h.from).split("\n")[0], h.text])).toEqual([
      ["# {~~a~>b~~}", "a"],
      ["## c++}", "c"],
    ]);
  });
});

describe("the bars beside the page (#135)", () => {
  const headings = documentHeadings("# A\n\n## B\n\n### C\n\n## D\n\n# E\n", []);

  test("the section being read is the last heading at or before the place", () => {
    const at = (pos: number) => headings.find((h) => h.from === headingAt(headings, pos))?.text ?? null;
    expect([-1, 0, 4, 5, 12, Infinity].map(at)).toEqual([null, "A", "A", "B", "C", "E"]);
    expect(headingAt([], 3)).toBeNull();
  });

  test("with too little room the deepest levels go first, never the top one", () => {
    const shown = (room: number) => railHeadings(headings, room).map((h) => h.text).join("");
    expect([5, 4, 3, 1].map(shown)).toEqual(["ABCDE", "ABDE", "AE", "AE"]);
  });
});
