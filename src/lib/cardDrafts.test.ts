import { ChangeSet } from "@codemirror/state";
import { expect, test } from "bun:test";

import { movedDrafts } from "./cardDrafts";
import { groupCards, scanTokens } from "./criticmarkup";

const ids = (text: string) => groupCards(scanTokens(text), text).map((card) => card.id);

const TWINS = "{==a==}{>>@claude: typo<<} and {==b==}{>>@claude: typo<<}";
const edit = (from: number, to: number, insert = "") => {
  const changes = ChangeSet.of({ from, to, insert }, TWINS.length);
  return { changes, after: TWINS.slice(0, from) + insert + TWINS.slice(to) };
};

test("resolving one of two comments with the same words takes its own reply only", () => {
  const [first, second] = ids(TWINS);
  const { changes, after } = edit(0, TWINS.indexOf(" and"), "a");
  const [left] = ids(after);
  expect(movedDrafts({ [first]: "for a", [second]: "for b" }, TWINS, after, changes)).toEqual({ [left]: "for b" });
  expect(movedDrafts({ [first]: "for a" }, TWINS, after, changes)).toEqual({});
});

test("text added before a card, and its comment being reworded, keep the reply", () => {
  const [, second] = ids(TWINS);
  const at = TWINS.lastIndexOf("{>>");
  for (const { changes, after } of [edit(0, 0, "New. "), edit(at, TWINS.length, "{>>@claude: spelling<<}")]) {
    expect(movedDrafts({ [second]: "for b" }, TWINS, after, changes)).toEqual({ [ids(after)[1]]: "for b" });
  }
});

test("an agent's write that changes the text on both sides of a card keeps its reply", () => {
  const before = "Old start {==a==}{>>@claude: one<<} old end";
  const after = "A new start {==a==}{>>@claude: one<<} and end";
  const changes = ChangeSet.of({ from: 0, to: before.length, insert: after }, before.length);
  expect(movedDrafts({ [ids(before)[0]]: "mine" }, before, after, changes)).toEqual({ [ids(after)[0]]: "mine" });
});

test("a reply to a rejected suggestion does not pass to the one right after it", () => {
  const before = "{++a++}{++b++}";
  const changes = ChangeSet.of({ from: 0, to: 7 }, before.length);
  const [a, b] = ids(before);
  expect(movedDrafts({ [a]: "for a" }, before, "{++b++}", changes)).toEqual({});
  expect(movedDrafts({ [a]: "for a", [b]: "for b" }, before, "{++b++}", changes)).toEqual({ [ids("{++b++}")[0]]: "for b" });
});

test("deciding a suggestion keeps the reply on the discussion that stays, also when it joins the one beside it", () => {
  const lone = "{++a++}{>>@Sam: discuss<<}";
  const accept = ChangeSet.of({ from: 0, to: 7, insert: "a" }, lone.length);
  const accepted = "a{>>@Sam: discuss<<}";
  expect(movedDrafts({ [ids(lone)[0]]: "mine" }, lone, accepted, accept)).toEqual({ [ids(accepted)[0]]: "mine" });

  const pair = "{++a++}{>>@Sam: one<<}{--b--}{>>@Sam: two<<}";
  const from = pair.indexOf("{--");
  const joined = "{++a++}{>>@Sam: one<<}{>>@Sam: two<<}";
  const [first, second] = ids(pair);
  const drop = ChangeSet.of({ from, to: from + 7 }, pair.length);
  expect(movedDrafts({ [first]: "for one", [second]: "for two" }, pair, joined, drop)).toEqual({
    [ids(joined)[0]]: "for one\n\nfor two",
  });
});

test("one write that resolves a comment and adds the same words elsewhere moves no reply to another discussion", () => {
  const after = "a and {==b==}{>>@claude: typo<<} and {==c==}{>>@claude: typo<<}";
  const tail = "==}{>>@claude: typo<<}".length;
  const changes = ChangeSet.of({ from: 0, to: TWINS.length - tail, insert: after.slice(0, after.length - tail) }, TWINS.length);
  const [a, b] = ids(TWINS);
  expect(movedDrafts({ [a]: "for a", [b]: "for b" }, TWINS, after, changes)).toEqual({ [ids(after)[0]]: "for b" });
});
