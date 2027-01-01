import { describe, expect, test } from "bun:test";
import { commentDeletion, rebaseDecisionEventsForCommit, structuredSuggestionDecision, structuredSuggestionGroupDecisions, threadResolveDecision, undecidedRemovals, type DecisionEvent } from "./decision";
import { groupThreads, scanTokens } from "./criticmarkup";
import { canPutBack, formatPastThread, pastThreadEvents, pastThreads, putBackEdit, textIsGone } from "./pastThreads";
import type { CommentToken } from "./types";

const at = (event: DecisionEvent, timestamp: string) => ({ ...event, timestamp });
function resolve(content: string, timestamp: string) {
  const comments = scanTokens(content).filter((t): t is CommentToken => t.type === "comment");
  return at(threadResolveDecision(content, groupThreads(comments, content)[0], "Luis", "gui"), timestamp);
}
/** As the log holds them once the write that took `base` to `mine` landed on `theirs`. */
const committed = (events: DecisionEvent[], base: string, mine: string, theirs = base, committed = mine) =>
  rebaseDecisionEventsForCommit(events, { base, mine, theirs, committed });
const MILL = "The {==old mill==}{>>@Luis: Which one?<<}{>>@Claude: By the river.\nIt has two wheels.<<} closed.";
const events = [
  resolve(MILL, "2026-12-29T09:15:00.000Z"),
  at(undecidedRemovals("I walk{>>@Sam: How often?<<} daily.", "I walk daily.", [], "External edit", "cli")[0], "2026-12-30T18:00:00.000Z"),
];

describe("past threads (#108)", () => {
  test("are listed newest first, with every comment in full", () => {
    expect(pastThreads(events, "The old mill closed.").map(formatPastThread)).toEqual([
      "2026-12-30 18:00 UTC  removed by External edit\n  ⟦I walk daily.⟧\n  @Sam: How often?",
      "2026-12-29 09:15 UTC  resolved by Luis\n  ⟦old mill⟧\n  @Luis: Which one?\n  @Claude: By the river.\n    It has two wheels.",
    ]);
  });

  test("one recorded late is still listed by when it happened", () => {
    expect(pastThreads([...events].reverse(), "").map((t) => t.about)).toEqual(["I walk daily.", "old mill"]);
  });

  test("two that say the same and are both back at the end are both back", () => {
    const text = "The {==mill==}{>>@Luis: Cut?<<} closed.\n\nA {==wheel==}{>>@Luis: Cut?<<} turns.";
    const gone = undecidedRemovals(text, "Nothing is left.", [], "External edit", "cli");
    let now = "Nothing is left.";
    for (const left of [1, 0]) {
      const { event } = pastThreadEvents(gone, now)[0];
      const edit = putBackEdit(now, event)!;
      now = now.slice(0, edit.from) + edit.insert + now.slice(edit.to);
      expect(pastThreads(gone, now)).toHaveLength(left);
    }
  });

  test("one comment of a thread that an outside edit took goes back in its turn", () => {
    const [ask, answer] = ["{>>@Luis: please suggest an edit<<}", "{>>@claude: SUGGEST: windmill<<}"];
    const text = `The {==mill==}${ask}${answer} closed.`;
    const now = text.replace(ask, "");
    const edit = putBackEdit(now, undecidedRemovals(text, now, [], "External edit", "cli")[0])!;
    expect(now.slice(0, edit.from) + edit.insert + now.slice(edit.to)).toBe(text);
  });

  test("an example in code that reads the same is not the thread come back", () => {
    const text = "The {==mill==}{>>@Luis: Cut?<<} closed.";
    const gone = [resolve(text, "2026-12-29T09:15:00.000Z")];
    expect(pastThreads(gone, "The mill closed.\n\n```\n\n{>>@Luis: Cut?<<}\n\n```\n")).toHaveLength(1);
    expect(pastThreads(gone, "The mill closed.\n\n{>>@Luis: Cut?<<}\n")).toEqual([]);
  });

  test("a request that Apply took along goes back before the other suggestion", () => {
    const [ask, one, other] = ["{>>@Luis: please suggest an edit<<}", "{>>@claude: SUGGEST: windmill<<}", "{>>@claude: SUGGEST: watermill<<}"];
    const text = `The {==mill==}${ask}${one}${other} closed.`;
    const comment = scanTokens(text).filter((t): t is CommentToken => t.type === "comment")[1];
    const now = `The {==windmill==}${other} closed.`;
    const edit = putBackEdit(now, structuredSuggestionDecision(text, comment, "accept", "apply", "Luis", "gui")!)!;
    expect(now.slice(0, edit.from) + edit.insert + now.slice(edit.to)).toBe(`The {==windmill==}${ask}${other} closed.`);
  });

  test("comments of a thread taken one by one go back in their order, whichever goes first", () => {
    const [suggest, ask, note] = ["{>>@claude: SUGGEST: windmill<<}", "{>>@Luis: please suggest an edit<<}", "{>>@Sam: Later?<<}"];
    const text = (...comments: string[]) => `The {==mill==}${comments.join("")} closed.`;
    const take = (from: string, to: string) => undecidedRemovals(from, to, [], "External edit", "cli");
    for (const [first, second, left] of [[suggest, ask, note], [ask, suggest, note], [ask, note, suggest]]) {
      const all = [suggest, ask, note];
      const between = text(...all.filter((c) => c !== first));
      const gone = [...take(text(...all), between), ...take(between, text(left))];
      expect(gone).toHaveLength(2);
      for (const events of [gone, [gone[1], gone[0]]]) {
        const now = events.reduce((content, event) => {
          const edit = putBackEdit(content, event, gone)!;
          return content.slice(0, edit.from) + edit.insert + content.slice(edit.to);
        }, text(left));
        expect(now).toBe(text(...all));
      }
    }
  });

  test("the second of two that say the same goes back last", () => {
    const [ask, suggest] = ["{>>@Luis: please suggest an edit<<}", "{>>@claude: SUGGEST: windmill<<}"];
    const text = `The {==mill==}${ask}${suggest}${ask} closed.`;
    const last = scanTokens(text).filter((t): t is CommentToken => t.type === "comment")[2];
    const { edit, event } = commentDeletion(text, last, "Luis", "gui");
    const now = text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
    const back = putBackEdit(now, event)!;
    expect(now.slice(0, back.from) + back.insert + now.slice(back.to)).toBe(text);
  });

  test("a comment on a tracked change does not go in an example in code of it", () => {
    const text = "The {~~old~>new~~}{>>@Sam: Why?<<} mill.";
    const code = "```\n{~~old~>new~~}\n```";
    const now = `The new mill.\n\n${code}\n`;
    const back = putBackEdit(now, undecidedRemovals(text, "The {~~old~>new~~} mill.", [], "External edit", "cli")[0])!;
    expect(now.slice(0, back.from) + back.insert + now.slice(back.to)).toContain(code);
  });

  test("two taken together go back around what stayed between them", () => {
    const [ask, suggest] = ["{>>@Luis: please suggest an edit<<}", "{>>@claude: SUGGEST: windmill<<}"];
    const text = `The {==mill==}${ask}${suggest}${ask} closed.`;
    const now = `The {==mill==}${suggest} closed.`;
    const back = putBackEdit(now, undecidedRemovals(text, now, [], "External edit", "cli")[0])!;
    expect(now.slice(0, back.from) + back.insert + now.slice(back.to)).toBe(text);
    expect(back.at).toBe(text.indexOf(ask));
  });

  test("a comment on a tracked change goes back on it", () => {
    const text = "The {~~old~>new~~}{>>@Sam: Why?<<} mill.";
    const now = "The {~~old~>new~~} mill.";
    const back = putBackEdit(now, undecidedRemovals(text, now, [], "External edit", "cli")[0])!;
    expect(now.slice(0, back.from) + back.insert + now.slice(back.to)).toBe(text);
  });

  test("a comment whose highlight is still there goes back on it", () => {
    const text = "The {==mill==}{>>@Luis: Cut?<<} closed.";
    const now = "The {==mill==} closed.";
    const edit = putBackEdit(now, undecidedRemovals(text, now, [], "External edit", "cli")[0])!;
    expect(now.slice(0, edit.from) + edit.insert + now.slice(edit.to)).toBe(text);
  });

  test("a rejected suggestion goes back before what was asked after it", () => {
    const [suggest, ask] = ["{>>@claude: SUGGEST: windmill<<}", "{>>@Luis: please suggest an edit<<}"];
    const text = `The {==mill==}${suggest}${ask} closed.`;
    const comment = scanTokens(text).find((t): t is CommentToken => t.type === "comment")!;
    const now = text.replace(suggest, "");
    const edit = putBackEdit(now, structuredSuggestionDecision(text, comment, "reject", "reject", "Luis", "gui")!)!;
    expect(now.slice(0, edit.from) + edit.insert + now.slice(edit.to)).toBe(text);
  });

  test("a thread that is back in the document is not past", () => {
    expect(pastThreads(events, MILL).map((t) => t.about)).toEqual(["I walk daily."]);
  });

  test("one that holds a comment twice is back only when both are", () => {
    const twice = resolve("The {==old mill==}{>>@Luis: Cut?<<}{>>@Luis: Cut?<<} closed.", "2026-12-29T09:15:00.000Z");
    expect(pastThreads([twice], "The {==old mill==}{>>@Luis: Cut?<<} closed.")).toHaveLength(1);
    expect(pastThreads([twice], "The {==old mill==}{>>@Luis: Cut?<<}{>>@Luis: Cut?<<} closed.")).toEqual([]);
  });

  test("an open thread that says the same on other text does not hide a past one", () => {
    const ask = resolve("The {==old mill==}{>>@Luis: Cut?<<} closed.", "2026-12-29T09:15:00.000Z");
    expect(pastThreads([ask], "The old mill {==closed==}{>>@Luis: Cut?<<}.").map((t) => t.about)).toEqual(["old mill"]);
  });

  test("nor does one on the same words elsewhere, until both are open", () => {
    const both = "The {==mill==}{>>@Luis: Cut?<<} closed.\n\nA {==mill==}{>>@Luis: Cut?<<} turns.";
    const left = "The mill closed.\n\nA {==mill==}{>>@Luis: Cut?<<} turns.";
    const none = "The mill closed.\n\nA mill turns.";
    const [first] = committed([resolve(both, "2026-12-29T09:15:00.000Z")], both, left);
    expect(pastThreads([first], left)).toHaveLength(1);
    expect(pastThreads([first], both)).toEqual([]);
    // The other one goes too, a moment later and from outside.
    const second = at(undecidedRemovals(left, none, [], "External edit", "cli")[0], "2026-12-29T09:15:20.000Z");
    expect(pastThreads([first, second], none)).toHaveLength(2);
    // Or someone resolves it who had not seen the first go.
    const other = "The {==mill==}{>>@Luis: Cut?<<} closed.\n\nA mill turns.";
    const [third] = committed([resolve(both, "2026-12-29T09:16:00.000Z")], both, other, left, none);
    expect(pastThreads([first, third], left)).toHaveLength(1);
  });

  test("of two that say the same and went in one write, putting one back leaves the other", () => {
    const [one, other] = ["The {==mill==}{>>@Luis: Cut?<<} closed.", "A {==mill==}{>>@Luis: Cut?<<} turns."];
    const gone = undecidedRemovals(`${one}\n\n${other}`, "The mill closed.\n\nA mill turns.", [], "claude", "cli");
    expect(pastThreads(gone, "The mill closed.\n\nA mill turns.")).toHaveLength(2);
    expect(pastThreads(gone, `The mill closed.\n\n${other}`)).toHaveLength(1);
    expect(pastThreads(gone, `${one}\n\n${other}`)).toEqual([]);

    const suggest = "{==mill==}{>>@claude: SUGGEST[g:x]: works<<}";
    const two = `The ${suggest}. A ${suggest}.`;
    const rejected = committed(structuredSuggestionGroupDecisions(two, "x", "reject", "reject", "Luis", "gui"), two, "The mill. A mill.");
    expect(pastThreads(rejected, `The mill. A ${suggest}.`)).toHaveLength(1);
  });

  test("nor when one was resolved and the other went with its text in the same save", () => {
    const [one, other] = ["The {==mill==}{>>@Luis: Cut?<<} closed.", "A {==mill==}{>>@Luis: Cut?<<} turns."];
    const both = `${one}\n\n${other}`;
    const resolved = committed([resolve(both, "2026-12-29T09:15:00.000Z")], both, "The mill closed.");
    const log = [...resolved, ...undecidedRemovals(both, "The mill closed.", resolved, "Luis", "gui")];
    expect(pastThreads(log, "The mill closed.")).toHaveLength(2);
    expect(pastThreads(log, one)).toHaveLength(1);
  });

  test("one of two same comments in a thread is past until it is back", () => {
    const twice = "The {==mill==}{>>@Luis: Cut?<<}{>>@Luis: Cut?<<} closed.";
    const once = "The {==mill==}{>>@Luis: Cut?<<} closed.";
    const gone = undecidedRemovals(twice, once, [], "Luis", "gui");
    expect(pastThreads(gone, once)).toHaveLength(1);
    expect(pastThreads(gone, twice)).toEqual([]);
  });

  test("one resolved, undone and resolved again is listed once, and back once it is open", () => {
    const twice = [resolve(MILL, "2026-12-29T09:15:00.000Z"), resolve(MILL, "2026-12-30T09:15:00.000Z")];
    expect(pastThreads(twice, "The old mill closed.").map((t) => t.time)).toEqual(["2026-12-30T09:15:00.000Z"]);
    expect(pastThreads(twice, MILL)).toEqual([]);
  });

  test("nor does a like suggestion, or one that held more", () => {
    const suggest = "{>>@claude: SUGGEST: works<<}";
    const two = `The {==mill==}${suggest} closed.\n\nA {==mill==}${suggest}{>>@Luis: No.<<} turns.`;
    const [first] = scanTokens(two).filter((t): t is CommentToken => t.type === "comment");
    const rejected = structuredSuggestionDecision(two, first, "reject", "reject", "Luis", "gui")!;
    const after = two.replace(`{==mill==}${suggest} closed`, "mill closed");
    expect(pastThreads(committed([rejected], two, after), after)).toHaveLength(1);

    const talk = "{>>@Luis: Cut?<<}";
    const open = `{==mill==}${talk}{>>@claude: Yes.<<} and {==mill==}${talk}`;
    const partly = `{==mill==}{>>@claude: Yes.<<} and {==mill==}${talk}`;
    expect(pastThreads(undecidedRemovals(open, partly, [], "claude", "cli"), partly)).toHaveLength(1);
  });

  test("nor does one on no text, in another paragraph", () => {
    const before = "The mill closed.{>>@Luis: Cut?<<}\n\nIt reopened.{>>@Luis: Cut?<<}";
    const [ask] = undecidedRemovals(before, "The mill closed.\n\nIt reopened.{>>@Luis: Cut?<<}", [], "Luis", "gui");
    expect(pastThreads([ask], "The mill closed.\n\nIt reopened.{>>@Luis: Cut?<<}").map((t) => t.about)).toEqual(["The mill closed."]);
    expect(pastThreads([ask], before)).toEqual([]);
  });

  test("a thread is listed once when its write was also seen from outside, and by its last end when it was asked again later", () => {
    const outside = undecidedRemovals(MILL, "The old mill closed.", [], "External edit", "cli")[0];
    const byAgent = undecidedRemovals(MILL, "The old mill closed.", [], "claude", "cli")[0];
    const listed = (...log: DecisionEvent[]) => pastThreads(log, "The old mill closed.").map((t) => [t.action, t.by]);
    const soon = at(outside, "2026-12-29T09:15:03.000Z");
    expect(listed(events[0], soon)).toEqual([["resolve", "Luis"]]);
    expect(listed(at(byAgent, "2026-12-29T09:15:00.000Z"), soon)).toEqual([["delete", "claude"]]);
    expect(listed(events[0], at(outside, "2026-12-30T09:15:00.000Z"))).toEqual([["delete", "External edit"]]);
  });

  test("a thread that says part of what another said there is one of its own", () => {
    const LONG = "{==mill==}{>>@Luis: Cut?<<}{>>@Claude: Yes.<<}";
    const both = `The ${LONG} closed.\n\nA {==mill==}{>>@Luis: Cut?<<} turns.`;
    const left = "The mill closed.\n\nA {==mill==}{>>@Luis: Cut?<<} turns.";
    const none = "The mill closed.\n\nA mill turns.";
    const first = committed([resolve(both, "2026-12-29T09:15:00.000Z")], both, left)[0];
    const second = at(undecidedRemovals(left, none, [], "External edit", "cli")[0], "2026-12-29T09:15:20.000Z");
    expect(pastThreads([first, second], none)).toHaveLength(2);

    const together = undecidedRemovals(both, none, [], "External edit", "cli");
    expect(pastThreads(together, `The ${LONG} closed.\n\nA mill turns.`).map((t) => t.comments.length)).toEqual([1]);
  });

  test("a search needs every word, in the text, a comment, a name or the date, in any case", () => {
    const found = (...words: string[]) => pastThreads(events, "", words).map((t) => t.about);
    expect(found("MILL")).toEqual(["old mill"]);
    expect(found("wheels", "luis")).toEqual(["old mill"]);
    expect(found("sam 2026-12-30")).toEqual(["I walk daily."]);
    expect(found("sam", "mill")).toEqual([]);
  });

  test("a log from before comments were recorded still gives those of a resolved thread", () => {
    const { comments: _, ...old } = events[0];
    expect(pastThreads([old], "")[0].comments.map((c) => c.author)).toEqual(["Luis", "Claude"]);
  });

  test("a decision that took out no comment is no thread", () => {
    expect(pastThreads([{ ...events[0], comments: undefined, originalText: "old mill" }], "")).toEqual([]);
  });
});

describe("putting a past thread back (#108)", () => {
  const CUT = "{>>@Luis: Cut?<<}";
  const ask = (text = `The {==old mill==}${CUT} closed.`) => resolve(text, "2026-12-29T09:15:00.000Z");
  const putBack = (content: string, event: DecisionEvent) => {
    const edit = putBackEdit(content, event)!;
    return { text: content.slice(0, edit.from) + edit.insert + content.slice(edit.to), atEnd: edit.atEnd };
  };

  test("goes on its text again, the one nearest to where it was, and is no longer past", () => {
    const second = `The old mill closed. An {==old mill==}${CUT} turns.`;
    const back = putBack("The old mill closed. An old mill turns.", ask(second));
    expect(back).toEqual({ text: second, atEnd: false });
    expect(pastThreads([ask(second)], back.text)).toEqual([]);
  });

  test("goes beside a thread that is on the text now", () => {
    expect(putBack("The {==old mill==}{>>@Sam: Where?<<} closed.", ask()).text).toBe(`The {==old mill==}{>>@Sam: Where?<<}${CUT} closed.`);
  });

  test("goes at the end, on no text, when its words are gone", () => {
    const text = "The factory closed.\n";
    expect(textIsGone(text, ask())).toBe(true);
    const back = putBack(text, ask());
    expect(back).toEqual({ text: `The factory closed.\n\n${CUT}\n`, atEnd: true });
    expect(pastThreads([ask()], back.text)).toEqual([]);
  });

  test("leaves out a suggestion that was applied, and there is nothing to put back of that alone", () => {
    const comments = [{ author: "Claude", body: "SUGGEST: new mill" }, { author: "Luis", body: "Cut?" }];
    const applied: DecisionEvent = { ...ask(), action: "apply", resultingText: "new mill", comments };
    expect(putBack("The new mill closed.", applied)).toEqual({ text: `The {==new mill==}${CUT} closed.`, atEnd: false });
    expect(textIsGone("The new mill closed.", applied)).toBe(false);
    expect(canPutBack({ ...applied, comments: comments.slice(0, 1) })).toBe(false);
  });

  test("goes where it was, beside the thread there now, before the same words elsewhere", () => {
    const now = "The {==old mill==}{>>@Sam: Where?<<} closed. An old mill turns.";
    expect(putBack(now, ask()).text).toBe(`The {==old mill==}{>>@Sam: Where?<<}${CUT} closed. An old mill turns.`);
  });

  test("of two that say the same, one put at the end leaves the other in the list", () => {
    const both = [ask(), { ...ask(`A {==river==}${CUT} ran.`), timestamp: "2026-12-29T09:20:00.000Z" }];
    expect(pastThreads(both, `Nothing left.\n\n${CUT}\n`)).toHaveLength(1);
  });

  test("keeps a suggestion that was not the one applied", () => {
    const comments = [{ author: "Claude", body: "SUGGEST: new mill" }, { author: "Sam", body: "SUGGEST: mill" }];
    const applied: DecisionEvent = { ...ask(), action: "apply-resolve", proposedText: "new mill", resultingText: "new mill", comments };
    expect(putBack("An old mill turns. The new mill closed.", applied).text).toBe("An old mill turns. The {==new mill==}{>>@Sam: SUGGEST: mill<<} closed.");
  });

  test("of two who suggested the same, only the one that was applied is left out", () => {
    const comments = [{ author: "Claude", body: "SUGGEST: new mill" }, { author: "Sam", body: "SUGGEST: new mill" }];
    const applied: DecisionEvent = { ...ask(), action: "apply-resolve", proposedText: "new mill", resultingText: "new mill", proposer: "Sam", comments };
    expect(putBack("The new mill closed.", applied).text).toBe("The {==new mill==}{>>@Claude: SUGGEST: new mill<<} closed.");
  });

  test("a comment deleted by itself goes back on the words it was on, not on the first like them", () => {
    const text = `The old mill closed. An {==old mill==}${CUT} turns.`;
    const comment = scanTokens(text).find((t): t is CommentToken => t.type === "comment")!;
    expect(putBack("The old mill closed. An old mill turns.", commentDeletion(text, comment, "Luis", "gui").event).text).toBe(text);
  });

  test("one that went with its paragraph is past, whatever another paragraph says", () => {
    const before = `The mill closed.${CUT}\n\nIt reopened.${CUT}`;
    const [gone] = undecidedRemovals(before, `It reopened.${CUT}`, [], "Luis", "gui");
    expect(pastThreads([gone], `It reopened.${CUT}`)).toHaveLength(1);
    expect(pastThreads([gone], `It reopened.${CUT}\n\n${CUT}\n`)).toEqual([]);
  });

  test("the same said on the new words all along does not count as one put back", () => {
    const other = `A {==new mill==}${CUT} turns.`;
    const before = `The {==old mill==}{>>@Claude: SUGGEST: new mill<<}${CUT} closed.\n\n${other}`;
    const after = `The new mill closed.\n\n${other}`;
    const suggestion = scanTokens(before).find((t): t is CommentToken => t.type === "comment")!;
    const log = committed([structuredSuggestionDecision(before, suggestion, "accept", "apply-resolve", "Luis", "gui")!], before, after);
    expect(pastThreads(log, after)).toHaveLength(1);
    expect(pastThreads(log, putBack(after, log[0]).text)).toEqual([]);
  });

  test("two that go back on the same words are both back", () => {
    const one = `{==mill==}{>>@Claude: SUGGEST: works<<}${CUT}`;
    const before = `The ${one} closed.\n\nA ${one} turns.`;
    const suggestions = scanTokens(before).filter((t): t is CommentToken => t.type === "comment" && t.body.startsWith("SUGGEST"));
    const after = "The works closed.\n\nA works turns.";
    const log = committed(suggestions.map((c) => structuredSuggestionDecision(before, c, "accept", "apply-resolve", "Luis", "gui")!), before, after);
    const left = "The works closed.";
    const first = putBack(left, log[0]).text;
    expect([pastThreads(log, left).length, pastThreads(log, first).length, pastThreads(log, putBack(first, log[1]).text).length]).toEqual([2, 1, 0]);
  });

  test("back on its own words, after the applied edit was changed back by hand", () => {
    const before = "The {==mill==}{>>@Claude: SUGGEST: works<<}{>>@Luis: Why?<<} closed.";
    const suggestion = scanTokens(before).find((t): t is CommentToken => t.type === "comment")!;
    const log = committed([structuredSuggestionDecision(before, suggestion, "accept", "apply-resolve", "Luis", "gui")!], before, "The works closed.");
    const back = putBack("The mill closed.", log[0]).text;
    expect(back).toBe("The {==mill==}{>>@Luis: Why?<<} closed.");
    expect([pastThreads(log, "The mill closed.").length, pastThreads(log, back).length, pastThreads(log, before).length]).toEqual([1, 0, 0]);
  });

  test("a reply goes back to its thread, however long that is, and not to the same word further on", () => {
    const talk = `The {==mill==}{>>@Ana: ${"A long comment. ".repeat(9)}End.<<}{>>@Luis: Reply<<}.\n\nOther mill.`;
    const reply = scanTokens(talk).filter((t): t is CommentToken => t.type === "comment")[1];
    const { edit, event } = commentDeletion(talk, reply, "Luis", "gui");
    const without = talk.slice(0, edit.from) + edit.insert + talk.slice(edit.to);
    expect(putBack(without, event)).toEqual({ text: talk, atEnd: false });
    // The first one goes back before the others.
    const first = scanTokens(talk).filter((t): t is CommentToken => t.type === "comment")[0];
    const gone = commentDeletion(talk, first, "Luis", "gui");
    expect(putBack(talk.slice(0, gone.edit.from) + gone.edit.insert + talk.slice(gone.edit.to), gone.event).text).toBe(talk);
  });

  test("one comment of a thread on no text goes back in its turn, and says where it is", () => {
    const talk = "Text.{>>@Ana: Question<<}{>>@Luis: Answer<<}";
    const first = scanTokens(talk).find((t): t is CommentToken => t.type === "comment")!;
    const { edit, event } = commentDeletion(talk, first, "Luis", "gui");
    const left = talk.slice(0, edit.from) + edit.insert + talk.slice(edit.to);
    expect(putBack(left, event).text).toBe(talk);
    expect(putBackEdit(left, event)!.at).toBe(5);
    const beside = "{==one==}{>>@Ana: Why?<<}two";
    expect(putBackEdit(beside, { ...event, anchor: "two", paragraph: undefined })!.at).toBe(beside.length + 6);
  });

  test("one whose words are inside a longer highlight now goes to the end, and is back there", () => {
    const thread = "The {==old mill==}{>>@Luis: Cut this?<<} closed.";
    const [first] = groupThreads(scanTokens(thread).filter((t): t is CommentToken => t.type === "comment"), thread);
    const log = [threadResolveDecision(thread, first, "Luis", "gui")];
    const back = putBack("The {==old mill closed==}{>>@Ana: Which one?<<}.", log[0]);
    expect(back.atEnd).toBe(true);
    expect(pastThreads(log, back.text)).toEqual([]);
  });

  test("a shorter thread resolved before a longer one that says the same is told from it", () => {
    const on = (...said: string[]) => `{==mill==}${said.map((text) => `{>>@Luis: ${text}<<}`).join("")}`;
    const resolve = (content: string, n: number) => {
      const thread = groupThreads(scanTokens(content).filter((t): t is CommentToken => t.type === "comment"), content)[n];
      return threadResolveDecision(content, thread, "Luis", "gui");
    };
    const both = `The ${on("A")} closed.\n\nA ${on("A", "B")} turns.`;
    const one = `The mill closed.\n\nA ${on("A", "B")} turns.`;
    const none = "The mill closed.\n\nA mill turns.";
    const log = [...committed([resolve(both, 0)], both, one), ...committed([resolve(one, 0)], one, none)];
    const left = (content: string) => pastThreads(log, content).map(({ comments }) => comments.length);
    expect(left(none).sort()).toEqual([1, 2]);
    expect(left("The mill closed.\n\nA mill turns.".replace("mill", on("A")))).toEqual([2]);
    expect(left(one)).toEqual([1]);
    const twice = both.replace(on("A", "B"), on("A", "A"));
    const then = one.replace(on("A", "B"), on("A", "A"));
    const again = [...committed([resolve(twice, 0)], twice, then), ...committed([resolve(then, 0)], then, none)];
    expect(pastThreads(again, none.replace("mill", on("A"))).map(({ comments }) => comments.length)).toEqual([2]);
  });

  test("a code block that never closes does not take it in", () => {
    const text = "Else.\n\n```\ncode";
    const back = putBack(text, ask());
    expect(back.text).toBe(`Else.\n\n${CUT}\n\n\`\`\`\ncode`);
    expect(pastThreads([ask()], back.text)).toEqual([]);
  });

  test("an example in code is left as it is", () => {
    const example = "Write `{==old mill==}{>>@Sam: Example<<}` for it.";
    const back = putBack(example, ask());
    expect(back).toEqual({ text: `${example}\n\n${CUT}`, atEnd: true });
    expect(pastThreads([ask()], example)).toHaveLength(1);
    expect(pastThreads([ask()], back.text)).toEqual([]);
  });

  test("of two paragraphs that read the same it goes back to its own, before it if it stood there", () => {
    for (const text of [`Text.\n\n${CUT}Text.`, `Text.\n\nText.${CUT}`, `Text.${CUT}\n\nText.`]) {
      expect(putBack("Text.\n\nText.", ask(text)).text).toBe(text);
    }
  });

  test("one on no text is not put inside a comment that says the same", () => {
    const gone = "The end.{>>@Sam: I walk daily.<<}";
    expect(putBack(gone, ask(`I walk daily.${CUT}\n\nThe end.`))).toEqual({ text: `${gone}\n\n${CUT}`, atEnd: true });
  });

  test("one on no text goes after its paragraph", () => {
    const text = `I walk daily.${CUT}\n\nI run.`;
    expect(putBack("I walk daily.\n\nI run.", ask(text)).text).toBe(text);
  });
});
