import { describe, expect, test } from "bun:test";
import { followIds, mayMove } from "./activeCard";
import { groupCards, scanTokens } from "./criticmarkup";

const NOTE = "{==no-dig==}{>>@Sam: is it?<<}";
const TWIN = "{--very--}";
const cards = (doc: string) => groupCards(scanTokens(doc), doc);
const idAt = (doc: string, n: number) => scanTokens(doc)[n].id;
const thread = (doc: string) => scanTokens(doc).find((t) => t.type === "comment")!.id;

describe("followIds", () => {
  const doc = `One line.\n\nWe go ${NOTE} in March.\n\nLast line.`;

  test.each([
    ["a line above changes", doc.replace("One", "The first")],
    ["a line below changes", doc.replace("Last", "The last")],
    ["both change in one write", doc.replace("One", "The first").replace("Last", "The last")],
    ["the thread gets a reply", doc.replace(NOTE, `${NOTE}{>>@claude: yes<<}`)],
    ["a suggestion arrives above", `{++New.++}\n\n${doc}`],
  ])("the open thread stays open when %s", (_name, after) => {
    expect(followIds(doc, after).comment(thread(doc))).toBe(thread(after));
  });

  test("a thread that was resolved is not open any more", () => {
    expect(followIds(doc, doc.replace(NOTE, "no-dig")).comment(thread(doc))).toBeNull();
  });

  test.each([
    ["before it", "One", "Once"],
    ["between it and its copy", "Then.", "And then."],
    ["beside it", " b", " bee"],
    ["after both", "End", "The end"],
  ])("one of two copies stays open when the text changes %s", (_name, from, to) => {
    const before = `One. a ${TWIN} b\n\nThen.\n\nc ${TWIN} d. End.`;
    const after = before.replace(from, to);
    for (const t of scanTokens(before)) expect(followIds(before, after).comment(t.id)).toBe(t.id);
  });

  const two = (a: string, b: string) => `# ${a}\n\nIntro.\n\n${TWIN} x\n\n# ${b}\n\nIntro.\n\n${TWIN} x`;
  const line = `We asked ${TWIN} twice.`;
  test.each([
    ["a copy is written above", `a ${TWIN} b`, `x ${TWIN} y\n\na ${TWIN} b`],
    ["a copy is written below", `a ${TWIN} b`, `a ${TWIN} b\n\na ${TWIN} b`],
    ["its old line is copied and it is edited", `# Original\n\n${line}`, `# Copy\n\n${line}\n\n# Original\n\n${line.replace("twice", "once")}`],
    ["the two change places", `a ${TWIN} b\n\nc ${TWIN} d`, `c ${TWIN} d\n\na ${TWIN} b`],
    ["their sections change places", two("One", "Two"), two("Two", "One")],
    ["one of the two goes", `Top.\n\n${TWIN}\n\n${TWIN}\n\nEnd.`, `Top.\n\n${TWIN}\n\nEnd.`],
    ["one of two side by side goes", `a${TWIN}${TWIN}b`, `a${TWIN}b`],
  ])("no copy is followed when %s: either could be the one", (_name, before, after) => {
    expect(mayMove(cards(before), cards(after))).toBe(true);
    for (const t of scanTokens(before)) expect(followIds(before, after).comment(t.id)).toBeNull();
  });

  test("text that changes around single words moves no card", () => {
    expect(mayMove(cards(doc), cards(doc.replace("One", "The first")))).toBe(false);
  });

  test("two threads that became one are looked at again", () => {
    const before = `${NOTE} and {==b==}{>>@Ann: hm<<}`;
    expect(mayMove(cards(before), cards(before.replace(" and {==b==}", "")))).toBe(true);
  });

  test("a comment written above a thread's first one renames the thread, and it is followed", () => {
    const after = doc.replace("{>>@Sam", "{>>@Priya: first<<}{>>@Sam");
    expect(followIds(doc, after).card(thread(doc))).toBe(thread(after));
    expect(followIds(doc, after).comment(thread(doc))).not.toBe(thread(after));
  });

  test("another text with the same short id is another suggestion", () => {
    const before = "x {--Aa--} y";
    const after = "x {--B@--} y";
    expect(scanTokens(after)[0].id).toBe(scanTokens(before)[0].id);
    expect(mayMove(cards(before), cards(after))).toBe(true);
    expect(followIds(before, after).comment(scanTokens(before)[0].id)).toBeNull();
  });
});
