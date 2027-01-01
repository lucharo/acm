// Many changes as one edit (lib/agentRound): what `acm reply --batch` applies.
import { describe, expect, test } from "bun:test";
import { anchoredCommentEdit, decisionEdit, findPending, replyEdit, resolveEdit, suggestionEdit, threadsSummary } from "./agentEdits";
import type { RangedEdit } from "./agentEdits";
import { combinePlans } from "./agentRound";
import type { Plan } from "./agentRound";
import { additionEdit, rewordEdits } from "./agentSuggest";
import { structuredSuggestionDecision } from "./decision";
import type { CommentToken } from "./types";

const plan = (...edits: (RangedEdit | null)[]) => ({ edits: edits.filter((e) => e !== null), events: [] });
const reply = (doc: string, phrase: string, text: string) => plan(replyEdit(doc, phrase, "claude", text));

describe("combinePlans", () => {
  test("every item is matched against the document as it was read", () => {
    // The first reply repeats the words of the two later threads, so their ids shift.
    const doc = "{==a==}{>>@luis: hm<<} {==b==}{>>@claude: ack<<} {==c==}{>>@claude: ack<<}.";
    const third = `#${threadsSummary(doc)[2].id}`;
    const { content } = combinePlans(doc, [reply(doc, "hm", "ack"), reply(doc, third, "one"), reply(doc, third, "two")]);
    expect(content).toBe(
      "{==a==}{>>@luis: hm<<}{>>@claude: ack<<} {==b==}{>>@claude: ack<<} {==c==}{>>@claude: ack<<}{>>@claude: one<<}{>>@claude: two<<}.",
    );
  });

  test("a reworded card and the reply about it share a thread", () => {
    const doc = "A {==wet==}{>>@claude: SUGGEST: sodden<<} bed.";
    const { content } = combinePlans(doc, [
      reply(doc, "sodden", "Softer now."),
      plan(...rewordEdits(doc, "sodden", "claude", "damp").edits),
    ]);
    expect(content).toBe("A {==wet==}{>>@claude: SUGGEST: damp<<}{>>@claude: Softer now.<<} bed.");
  });

  test("a reply stays with its thread when text is added at the same place", () => {
    const doc = "A {==bed==}{>>@luis: where?<<} drains.";
    const { content } = combinePlans(doc, [plan(additionEdit(doc, "bed", "claude", " by the wall")), reply(doc, "where?", "Added.")]);
    expect(content).toBe("A {==bed==}{>>@luis: where?<<}{>>@claude: Added.<<}{++ by the wall++} drains.");
  });

  test.each([
    ["two suggestions on overlapping words", (doc: string) => [
      plan(suggestionEdit(doc, "wall drains", "claude", "x")),
      plan(suggestionEdit(doc, "drains well", "claude", "y")),
    ]],
    ["a reply to a thread that is resolved", (doc: string) => [reply(doc, "where?", "ok"), plan(resolveEdit(doc, "where?"))]],
  ])("refuses %s, naming both", (_, plans) => {
    const doc = "A {==bed==}{>>@luis: where?<<} by the wall drains well.";
    expect(combinePlans(doc, plans(doc))).toMatchObject({ content: doc, events: [], conflicts: [[0, 1]] });
  });

  test("replies to a thread that a new comment on the words before it moves go along (#129)", () => {
    const doc = "Bring a warm coat!{>>@luis: First.<<} Thanks.";
    const { content, conflicts, repeated } = combinePlans(doc, [
      plan(anchoredCommentEdit(doc, "warm coat!", "claude", "New.")),
      reply(doc, "First.", "One."),
      reply(doc, "First.", "Two."),
    ]);
    expect([conflicts, repeated]).toEqual([[], []]);
    expect(content).toBe(
      "Bring a {>>@luis: First.<<}{>>@claude: One.<<}{>>@claude: Two.<<}{==warm coat!==}{>>@claude: New.<<} Thanks.",
    );
  });

  test("the same reply twice in one thread is written once", () => {
    const doc = "{==a==}{>>@luis: hm<<} {==b==}{>>@luis: hey<<}.";
    const { content, repeated } = combinePlans(doc, [reply(doc, "hm", "ok"), reply(doc, "hey", "ok"), reply(doc, "hm", "ok")]);
    expect(content).toBe("{==a==}{>>@luis: hm<<}{>>@claude: ok<<} {==b==}{>>@luis: hey<<}{>>@claude: ok<<}.");
    expect(repeated).toEqual([2]);
  });

  test("a repeated reply that quotes markup in code does not hide a suggestion put in a code block", () => {
    const doc = "{==a==}{>>@luis: hm<<}\n\nFence\n\nTarget\n";
    const quoting: Plan = { edits: [{ from: 22, to: 22, insert: "{>>@claude: see<<}\n\n```\n{==x==}{>>y<<}\n```" }], events: [] };
    const at = (text: string, insert: string): Plan => ({ edits: [{ from: doc.indexOf(text), to: doc.indexOf(text) + text.length, insert }], events: [] });
    const { buried } = combinePlans(doc, [quoting, quoting, at("Fence", "```"), at("Target", "{==Target==}{>>@claude: SUGGEST: Goal<<}")]);
    expect(buried).toEqual([3]);
  });

  test("a reply and a change at one place are checked as they are written", () => {
    const doc = "{==a==}{>>@luis: hm<<}Fence\n\n{==b==}{>>@luis: yo<<}";
    const reply: Plan = { edits: [{ from: 22, to: 22, insert: "{>>ok<<}\n\n" }], events: [] };
    const fence: Plan = { edits: [{ from: 22, to: 27, insert: "```" }], events: [] };
    expect(combinePlans(doc, [reply, fence]).buriesOld).toBe(true);
    expect(combinePlans(doc, [reply]).buriesOld).toBe(false);
  });

  test("a plan that lost only one of its edits as a repeat still counts as made", () => {
    const card = "{>>@claude: SUGGEST: damp<<}";
    const doc = "{==wet==}{>>@claude: SUGGEST: sodden<<}{>>@luis: edit it<<}.";
    const end = doc.length - 1;
    const add = { from: end, to: end, insert: card };
    const { content, repeated } = combinePlans(doc, [
      { edits: [add], events: [] },
      { edits: [{ from: 9, to: 39, insert: "" }, add], events: [] },
    ]);
    expect({ content, repeated }).toEqual({ content: `{==wet==}{>>@luis: edit it<<}${card}.`, repeated: [] });
  });

  test("a conflict does not hide a suggestion that another item puts in a code block", () => {
    const doc = "First words.\n\nFence\n\nTarget";
    const swap = (text: string, insert: string): Plan => ({ edits: [{ from: doc.indexOf(text), to: doc.indexOf(text) + text.length, insert }], events: [] });
    const { conflicts, buried } = combinePlans(doc, [
      swap("First words", "One"),
      swap("words", "two"),
      swap("Fence", "```"),
      swap("Target", "{==Target==}{>>@claude: SUGGEST: Goal<<}"),
    ]);
    expect({ conflicts, buried }).toEqual({ conflicts: [[0, 1]], buried: [3] });
  });

  test("a decision's recorded place allows for the changes before it", () => {
    const doc = "{==One==}{>>@luis: hm<<} then {==wet==}{>>@claude: SUGGEST: damp<<}.";
    const card = findPending(doc, "damp") as CommentToken;
    const event = structuredSuggestionDecision(doc, card, "accept", "accept", "claude", "cli")!;
    const { content, events } = combinePlans(doc, [
      reply(doc, "hm", "a longer answer"),
      { edits: [decisionEdit(doc, "damp", "accept")], events: [event] },
    ]);
    expect(content.slice(events[0].target.afterFrom, events[0].target.afterTo)).toBe("damp");
  });
});
