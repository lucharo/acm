import { describe, expect, test } from "bun:test";
import { followToken } from "./activeCard";
import { scanTokens } from "./criticmarkup";

const NOTE = "{==no-dig==}{>>@Sam: is it?<<}";
const TWIN = "{--very--}";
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

  test("a copied sentence leaves nothing open: either could be the one", () => {
    const before = `a ${TWIN} b`;
    expect(followToken(before, `${before}\n\n${before}`, idAt(before, 0))).toBeNull();
  });

  test("copies that cannot be told apart leave nothing open", () => {
    const before = `1 ${TWIN} 2 ${TWIN} 3`;
    const after = `9 ${TWIN} 8`;
    expect(followToken(before, after, idAt(before, 1))).toBeNull();
  });
});
