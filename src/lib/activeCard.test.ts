import { describe, expect, test } from "bun:test";
import { followCard, followToken, mayMove } from "./activeCard";
import { groupCards, scanTokens } from "./criticmarkup";

const NOTE = "{==no-dig==}{>>@Sam: is it?<<}";
const TWIN = "{--very--}";
const cards = (doc: string) => groupCards(scanTokens(doc), doc);
const idAt = (doc: string, n: number) => scanTokens(doc)[n].id;
const thread = (doc: string) => scanTokens(doc).find((t) => t.type === "comment")!.id;

describe("followToken", () => {
  const doc = `One line.\n\nWe go ${NOTE} in March.\n\nLast line.`;

  test.each([
    ["a line above changes", doc.replace("One", "The first")],
    ["a line below changes", doc.replace("Last", "The last")],
    ["both change in one write", doc.replace("One", "The first").replace("Last", "The last")],
    ["the thread gets a reply", doc.replace(NOTE, `${NOTE}{>>@claude: yes<<}`)],
    ["a suggestion arrives above", `{++New.++}\n\n${doc}`],
  ])("the open thread stays open when %s", (_name, after) => {
    expect(followToken(doc, after, thread(doc))).toBe(thread(after));
  });

  test("a thread that was resolved is not open any more", () => {
    expect(followToken(doc, doc.replace(NOTE, "no-dig"), thread(doc))).toBeNull();
  });

  test("an exact copy added above moves the id, and the same one is followed", () => {
    const before = `a ${TWIN} b`;
    const after = `x ${TWIN} y\n\na ${TWIN} b`;
    expect(followToken(before, after, idAt(before, 0))).toBe(idAt(after, 1));
  });

  test("the same one is followed when a copy is written above it and another line changes too", () => {
    const before = `a ${TWIN} b\n\nEnd.`;
    const after = `a ${TWIN} copy\n\na ${TWIN} b\n\nDone.`;
    expect(followToken(before, after, idAt(before, 0))).toBe(idAt(after, 1));
  });

  test("of two copies, the one whose thread got a reply is still followed", () => {
    const before = `a ${NOTE} b\n\nc ${NOTE} d`;
    const after = before.replace(`${NOTE} d`, `${NOTE}{>>@claude: yes<<} d`);
    const last = (doc: string) => scanTokens(doc).filter((t) => doc.slice(t.from).startsWith("{>>@Sam"))[1].id;
    expect(followToken(before, after, last(before))).toBe(last(after));
  });

  test("two copies that change places keep their ids, and each is followed", () => {
    const before = `a ${TWIN} b\n\nc ${TWIN} d`;
    const after = `c ${TWIN} d\n\na ${TWIN} b`;
    expect(mayMove(cards(before), cards(after))).toBe(true);
    expect(followToken(before, after, idAt(before, 0))).toBe(idAt(after, 1));
    expect(mayMove(cards(doc), cards(doc.replace("One", "The first")))).toBe(false);
  });

  test("the same new paragraph suggested under two headings goes with its heading", () => {
    const [one, two] = [`# One\n\n${TWIN}`, `# Two\n\n${TWIN}`];
    const before = `${one}\n\n${two}`;
    const after = `${two}\n\n${one}`;
    expect(followToken(before, after, idAt(before, 0))).toBe(idAt(after, 1));
  });

  test("two threads that became one are looked at again", () => {
    const before = `${NOTE} and {==b==}{>>@Ann: hm<<}`;
    expect(mayMove(cards(before), cards(before.replace(" and {==b==}", "")))).toBe(true);
  });

  test("a copied sentence leaves nothing open: either could be the one", () => {
    const before = `a ${TWIN} b`;
    expect(followToken(before, `${before}\n\n${before}`, idAt(before, 0))).toBeNull();
  });

  test("one of two equal paragraphs deleted leaves neither open: the one left could be either", () => {
    const before = `Top.\n\n${NOTE}\n\n${NOTE}\n\nEnd.`;
    const after = `Top.\n\n${NOTE}\n\nEnd.`;
    for (const t of scanTokens(before)) expect(followToken(before, after, t.id)).toBeNull();
  });

  test("a comment written above a thread's first one renames the thread, and it is followed", () => {
    const after = doc.replace("{>>@Sam", "{>>@Priya: first<<}{>>@Sam");
    expect(followCard(doc, after, thread(doc))).toBe(thread(after));
    expect(followToken(doc, after, thread(doc))).not.toBe(thread(after));
  });

  test("copies that cannot be told apart leave nothing open", () => {
    const before = `1 ${TWIN} 2 ${TWIN} 3`;
    const after = `9 ${TWIN} 8`;
    expect(followToken(before, after, idAt(before, 1))).toBeNull();
  });
});
