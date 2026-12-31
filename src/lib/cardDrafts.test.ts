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
