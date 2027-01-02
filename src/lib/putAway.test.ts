import { describe, expect, test } from "bun:test";
import { atCursor, awayEntry, awayFileStart, readAwayFile, takeOut, takenByDeletion, whereItWas, type Passage } from "./putAway";
import { scanTokens } from "./criticmarkup";
import type { CommentToken, SuggestionToken } from "./types";

const DOC = `# The mill

The old mill closed. Nobody crossed the yard. The gate rusted.

## After

A bakery opened in the {==dry store==}{>>@Claude: Which one?<<}{>>@Luis: The north one.<<} in 1972.

- bread
- cake

The river came back.
`;

const put = (content: string, edit: { from: number; insert: string }) => content.slice(0, edit.from) + edit.insert + content.slice(edit.from);
function away(content: string, text: string) {
  const from = content.indexOf(text);
  const taken = takeOut(content, from, from + text.length)!;
  const passage: Passage = { id: "a1", at: "2027-01-01T10:00:00.000Z", ...taken.passage };
  return { passage, left: content.slice(0, taken.from) + content.slice(taken.to) };
}

describe("what is put away (#98)", () => {
  test.each([
    ["a sentence", "Nobody crossed the yard.", "closed. The gate"],
    ["the last sentence of a paragraph", "The gate rusted.", "the yard.\n\n## After"],
    ["a paragraph", "The old mill closed. Nobody crossed the yard. The gate rusted.", "# The mill\n\n## After"],
    ["a heading, chosen by its words", "After", "rusted.\n\nA bakery"],
    ["an item of a list", "cake", "- bread\n\nThe river"],
    ["the end of the document", "The river came back.", "- cake\n"],
  ])("%s leaves no gap, and goes back as it was", (_, text, around) => {
    const { passage, left } = away(DOC, text);
    expect(left).toContain(around);
    expect(put(left, whereItWas(left, passage))).toBe(DOC);
  });

  test("words with a comment on them take the whole thread along", () => {
    const { passage, left } = away(DOC, "opened in the {==dry");
    expect(passage.text).toBe("opened in the {==dry store==}{>>@Claude: Which one?<<}{>>@Luis: The north one.<<}");
    expect(left).toContain("A bakery in 1972.");
    expect(away(DOC, "dry store").passage.text).toStartWith("{==dry store==}{>>@Claude");
    expect(away(DOC, "dry").passage.text).toBe("dry");
  });

  test("marks around nothing are not left behind", () => {
    expect(away("One **two** three.", "two").left).toBe("One three.");
    expect(away("Run `bun test` now.", "test").passage.text).toBe("`bun test`");
  });

  test("a choice without text is none", () => {
    expect(takeOut(DOC, 10, 12)).toBeNull();
  });
});

describe("where it goes back", () => {
  const sentence = away(DOC, "Nobody crossed the yard.");

  test("text edited on one side still says where it was", () => {
    const edited = sentence.left.replace("The gate rusted.", "Then the gate fell.");
    expect(put(edited, whereItWas(edited, sentence.passage))).toContain("mill closed. Nobody crossed the yard. Then the gate");
  });

  test("with the words around it gone, at the end of its section, else of the document", () => {
    const { passage } = away(DOC, "A bakery opened in the {==dry store==}{>>@Claude: Which one?<<}{>>@Luis: The north one.<<} in 1972.");
    const section = whereItWas("# Mill\n\nOne.\n\n## After\n\nTwo.\n\n## End\n\nThree.\n", passage);
    expect(section.found).toBe("section");
    expect(put("# Mill\n\nOne.\n\n## After\n\nTwo.\n\n## End\n\nThree.\n", section)).toContain("Two.\n\nA bakery opened in the {==dry store==}{>>@Claude: Which one?<<}{>>@Luis: The north one.<<} in 1972.\n\n## End");
    const end = whereItWas("One.\n", passage);
    expect([end.found, put("One.\n", end).startsWith("One.\n\nA bakery")]).toEqual(["end", true]);
  });

  test("of two places that read the same, the nearer one", () => {
    const twice = `${"x ".repeat(60)}Same here. Cut me. Same there.\n\n${"y ".repeat(60)}\n\n${"x ".repeat(60)}Same here. Same there.`;
    const { passage, left } = away(twice, "Cut me.");
    expect(put(left, whereItWas(left, passage))).toBe(twice);
  });

  test("at the cursor it never goes inside a comment or a code block", () => {
    const at = DOC.indexOf("Which");
    expect(put(DOC, atCursor(DOC, at, sentence.passage))).toContain("The north one.<<} Nobody crossed the yard. in 1972.");
    const code = "One.\n\n```\na\n\nb\n```\n\nTwo.\n";
    const { passage } = away(DOC, "The river came back.");
    expect(put(code, atCursor(code, code.indexOf("a\n"), passage))).toBe("One.\n\n```\na\n\nb\n```\n\nThe river came back.\n\nTwo.\n");
    expect(put(code, atCursor(code, code.indexOf("a\n"), sentence.passage))).toBe("One.\n\n```\na\n\nb\n```\n\nNobody crossed the yard.\n\nTwo.\n");
  });

  test("a paragraph at a cursor on an empty line stands by itself", () => {
    const { passage } = away(DOC, "The river came back.");
    expect(put("One.\n\n\n\nTwo.\n", atCursor("One.\n\n\n\nTwo.\n", 6, passage))).toContain("One.\n\nThe river came back.\n\n");
    expect(put("", atCursor("", 0, passage))).toBe("The river came back.");
  });

  test.each([
    ["tracked", "{--Two is long enough.--}{>>@Claude: says it twice<<}"],
    ["in a comment", "{==Two is long enough.==}{>>@Claude: SUGGEST: <<}{>>@Claude: says it twice<<}"],
    ["in a reply", "{==Two is long enough.==}{>>@Claude: says it twice<<}{>>@Claude: SUGGEST: <<}"],
  ])("a suggested deletion, %s, goes back where it was with what was said there", (_, marks) => {
    const content = `One. ${marks} Three is the rest of it.`;
    const suggestion = scanTokens(content).find((t): t is CommentToken | SuggestionToken => t.type === "delete" || (t.type === "comment" && t.body.startsWith("SUGGEST")))!;
    const { from, to, passage } = takenByDeletion(content, suggestion)!;
    const applied = content.slice(0, from) + content.slice(to);
    expect(applied).toBe("One.  Three is the rest of it.");
    const back = whereItWas(applied, { id: "d", at: "2027-01-01T10:00:00.000Z", ...passage });
    expect(put(applied, back)).toBe("One. {==Two is long enough.==}{>>@Claude: says it twice<<} Three is the rest of it.");
  });

  test("only a deletion can be put away", () => {
    const content = "One {++two++} {==three==}{>>@Claude: SUGGEST: 3<<}.";
    for (const token of scanTokens(content)) if (token.type !== "highlight") expect(takenByDeletion(content, token)).toBeNull();
  });

  test("a thread in a thread goes whole", () => {
    const content = "lead {=={==span==}{>>@a: parent<<}==}{>>@b: reply<<} tail\n";
    const at = content.indexOf("span");
    const { from, to, passage } = takeOut(content, at, at + 4)!;
    expect([content.slice(0, from) + content.slice(to), passage.text]).toEqual(["lead tail\n", "{=={==span==}{>>@a: parent<<}==}{>>@b: reply<<}"]);
  });

  test.each([
    ["lead {=={--cut--}==}{>>@a: note<<} tail", "lead  tail", "{==cut==}{>>@a: note<<}"],
    ["lead {==some {--cut--}==}{>>@a: note<<} tail", "lead {==some ==}{>>@a: note<<} tail", "cut"],
  ])("a deletion in a highlight leaves no half of it: %s", (content, left, text) => {
    const { from, to, passage } = takenByDeletion(content, scanTokens(content).find((token) => token.type === "delete")!)!;
    expect([content.slice(0, from) + content.slice(to), passage.text]).toEqual([left, text]);
  });

  test("at the cursor: on the empty line between two paragraphs, and after a code block's last line", () => {
    const at = (content: string, pos: number, block: boolean) => {
      const { from, insert } = atCursor(content, pos, { ...takeOut("New.", 0, 4)!.passage, block, id: "a1", at: "2027-01-01T10:00:00.000Z" });
      return content.slice(0, from) + insert + content.slice(from);
    };
    expect(at("One.\n\nTwo.\n", 5, true)).toBe("One.\n\nNew.\n\nTwo.\n");
    expect(at("Intro.\n# Next\nMore.\n", 3, true)).toBe("Intro.\n\nNew.\n\n# Next\nMore.\n");
    expect(at("    let x = 1;\n", 0, false)).toBe("New.\n\n    let x = 1;\n");
    expect(at("```\nlet a;\n```\n\nTwo.\n", 14, false)).toBe("```\nlet a;\n```\n\nNew.\n\nTwo.\n");
  });

  test("an item of a list in roman numbers goes back between its neighbours", () => {
    const content = "i. One\nii. Two\niii. Three\niv. Four\n";
    const { from, to, passage } = takeOut(content, content.indexOf("Two"), content.indexOf("Two") + 3)!;
    const left = "i. One\nii. Three\niii. Four\n";
    expect(content.slice(0, from) + content.slice(to)).toBe("i. One\niii. Three\niv. Four\n");
    const back = whereItWas(left, { ...passage, id: "a1", at: "2027-01-01T10:00:00.000Z" });
    expect(left.slice(0, back.from) + back.insert + left.slice(back.from)).toBe("i. One\nii. Two\nii. Three\niii. Four\n");
  });

  test("the end of its section is before a heading that follows at once", () => {
    const passage = { ...takeOut("# A\nSome words that are gone by now.\n", 5, 37)!.passage, id: "a1", at: "2027-01-01T10:00:00.000Z" };
    const now = "# A\nOld.\n# B\nNext.\n";
    const back = whereItWas(now, { ...passage, before: "nothing that is there ", after: "nor is this at all" });
    expect(now.slice(0, back.from) + back.insert + now.slice(back.from)).toBe(`# A\nOld.\n\n${passage.text}\n\n# B\nNext.\n`);
  });

  test("at the cursor it stands apart from a word that is set in bold", () => {
    const at = (content: string, pos: number) => {
      const { from, insert } = atCursor(content, pos, { ...takeOut("saved words", 0, 5)!.passage, id: "a1", at: "2027-01-01T10:00:00.000Z" });
      return content.slice(0, from) + insert + content.slice(from);
    };
    expect(at("Before **after**.", 7)).toBe("Before saved **after**.");
    expect(at("Before **after**.", 9)).toBe("Before **saved after**.");
    expect(at("Before **after**.", 16)).toBe("Before **after** saved.");
  });

  test.each([
    ["Before **bold words** after.", "bold words** after", "Before.", "**bold words** after"],
    ["Before **bold words** after.", "words", "Before **bold ** after.", "words"],
    ["See [the mill](http://x.y) now.", "mill](http://x.y) now", "See.", "[the mill](http://x.y) now"],
    ["See [the mill](http://x.y) now.", "the mill", "See now.", "[the mill](http://x.y)"],
  ])("takes no half of what is formatted: %s, %s", (content, selected, left, text) => {
    const at = content.indexOf(selected);
    const { from, to, passage } = takeOut(content, at, at + selected.length)!;
    expect([content.slice(0, from) + content.slice(to), passage.text]).toEqual([left, text]);
  });

  test("of two sections called the same it goes to its own", () => {
    const content = "# One\n\n## Notes\n\nFirst.\n\n# Two\n\n## Notes\n\nSecond one here.\n\nThird one there.\n";
    const at = content.indexOf("Second");
    const { passage } = takeOut(content, at, at + 16)!;
    const now = "# One\n\n## Notes\n\nFirst.\n\n# Two\n\n## Notes\n\nAll new.\n";
    const back = whereItWas(now, { ...passage, id: "a1", at: "2027-01-01T10:00:00.000Z", before: "nothing that is there ", after: "nor is this at all" });
    expect(now.slice(0, back.from) + back.insert + now.slice(back.from)).toBe(`${now.trimEnd()}\n\nSecond one here.\n`);
  });

  test("a file saved with Windows line ends is read the same", () => {
    const passage = { ...takeOut("One.\n\nTwo.\n", 0, 10)!.passage, id: "a1", at: "2027-01-01T10:00:00.000Z" };
    const file = (awayFileStart("draft.md") + awayEntry(passage)).replace(/\n/g, "\r\n");
    const [read] = readAwayFile(file);
    expect(read.passage).toEqual(passage);
    expect(file.slice(0, read.from) + file.slice(read.to)).toBe(awayFileStart("draft.md").replace(/\n/g, "\r\n"));
  });

  test("an item of a lettered list leaves with its letter", () => {
    const content = "a. One\nb. Two\nc. Three\n";
    const { from, to, passage } = takeOut(content, content.indexOf("Two"), content.indexOf("Two") + 3)!;
    expect([content.slice(0, from) + content.slice(to), passage.text]).toEqual(["a. One\nc. Three\n", "b. Two"]);
  });

  test("the middle item of a numbered list goes back between the two that were numbered anew", () => {
    const content = "1. One\n2. Two\n3. Three\n4. Four\n\nAfter.\n";
    const { from, to, passage } = takeOut(content, content.indexOf("Two"), content.indexOf("Two") + 3)!;
    const left = (content.slice(0, from) + content.slice(to)).replace("3. Three\n4.", "2. Three\n3.");
    const back = whereItWas(left, { ...passage, id: "a1", at: "2027-01-01T10:00:00.000Z" });
    expect(left.slice(0, back.from) + back.insert + left.slice(back.from)).toBe("1. One\n2. Two\n2. Three\n3. Four\n\nAfter.\n");
  });

  test("and by its neighbour alone when the other was written anew", () => {
    const content = "1. The first of them\n2. Two\n3. Three\n\nAfter.\n";
    const { from, to, passage } = takeOut(content, content.indexOf("Two"), content.indexOf("Two") + 3)!;
    const left = (content.slice(0, from) + content.slice(to)).replace("3. Three", "2. Other");
    const back = whereItWas(left, { ...passage, id: "a1", at: "2027-01-01T10:00:00.000Z" });
    expect(left.slice(0, back.from) + back.insert + left.slice(back.from)).toBe("1. The first of them\n2. Two\n2. Other\n\nAfter.\n");
  });

  test("before a code block it goes back as a paragraph of its own", () => {
    const content = "```js\nlet a;\n```\n";
    const { from, insert } = atCursor(content, 0, { ...takeOut("One two.", 0, 3)!.passage, id: "a1", at: "2027-01-01T10:00:00.000Z" });
    expect(content.slice(0, from) + insert + content.slice(from)).toBe(`One\n\n${content}`);
  });

  test("a comment further on that is about nothing stays, also for a selection", () => {
    const content = "One {--cut--}\n\n{>>@Ana: Separate note<<}\n";
    const [suggestion] = scanTokens(content).filter((token) => token.type === "delete");
    const { from, to, passage } = takenByDeletion(content, suggestion)!;
    expect([content.slice(0, from) + content.slice(to), passage.text]).toEqual(["One \n\n{>>@Ana: Separate note<<}\n", "cut"]);
    const at = content.indexOf("cut");
    expect(takeOut(content, at, at + 3)!.passage.text).toBe("{--cut--}");
  });
});

describe("the file beside the document", () => {
  const passages: Passage[] = [
    { ...away(DOC, "Nobody crossed the yard.").passage, id: "a1" },
    { ...away(DOC, "A bakery opened in the {==dry store==}{>>@Claude: Which one?<<}{>>@Luis: The north one.<<} in 1972.").passage, id: "b2", before: "ends --> here --", under: "" },
  ];
  const file = awayFileStart("mill.md") + passages.map(awayEntry).join("");

  test("is read back as it was written", () => {
    expect(readAwayFile(file).map(({ passage }) => passage)).toEqual(passages);
    expect(file).toContain("## From “The mill”, 1 January 2027\n\n<!-- put-away a1 ");
  });

  test("a passage a person rewrote there is the passage now, and a broken one is left alone", () => {
    expect(readAwayFile(file.replace("Nobody crossed", "No one crossed"))[0].passage.text).toBe("No one crossed the yard.");
    expect(readAwayFile(file.replace("<!-- /put-away a1 -->", "")).map(({ passage }) => passage.id)).toEqual(["b2"]);
  });
});
