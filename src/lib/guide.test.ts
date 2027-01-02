import { describe, expect, test } from "bun:test";
import { applyRangedEdits, groupCards, scanTokens } from "./criticmarkup";
import { besideStop, type Guide, guideStep, guideStops, nextOpenStop, parseGuide, settleGroup } from "./guide";

const DOC =
  "The {==mill==}{>>@claude: Which one?<<} closed {==in May==}{>>@claude: SUGGEST: in June<<}{>>@claude: The sign says June.<<}.\n\n" +
  "A {==garden==}{>>@claude: SUGGEST[g:one-name]: yard<<} and a {==plot==}{>>@claude: SUGGEST[g:one-name]: yard<<}.\n\n" +
  "He left{++ early++}{>>@claude: Is this right?<<}.\n";
const make = (content: string, ...phrases: string[]): Guide => ({
  author: "claude",
  id: "g1",
  steps: phrases.map((phrase) => guideStep(content, phrase, `about ${phrase}`, "Sam")),
});
const states = (guide: Guide, content: string) =>
  guideStops(guide, content, groupCards(scanTokens(content), content), "Sam").map((stop) => stop.state);

describe("guided review (#96)", () => {
  const group = scanTokens(DOC).find((t) => t.type === "comment" && t.body.includes("one-name"))!;
  const guide = make(DOC, "in June", "Which one", `#${group.id}`, "Is this right");

  test("a step is over a suggestion, a thread, a whole group or a tracked change", () => {
    expect(guide.steps.map((step) => [step.targets.length, step.group])).toEqual([[1, null], [1, null], [2, "one-name"], [1, null]]);
    expect(states(guide, DOC)).toEqual(["open", "open", "open", "open"]);
  });

  test("it is settled once what it asks for is decided, whatever talk stays behind", () => {
    const decided = DOC
      .replace("{==in May==}{>>@claude: SUGGEST: in June<<}", "{==in June==}")
      .replace("{++ early++}", " early")
      .replace("{==garden==}{>>@claude: SUGGEST[g:one-name]: yard<<}", "yard");
    expect(decided).toContain("The sign says June.");
    expect(states(guide, decided)).toEqual(["settled", "open", "open", "settled"]);
    expect(states(guide, decided.replace("{==plot==}{>>@claude: SUGGEST[g:one-name]: yard<<}", "yard"))[2]).toBe("settled");
  });

  test("the person's word leaves it with the agent, and the agent's next one brings it back", () => {
    const answered = DOC.replace("Which one?<<}", "Which one?<<}{>>@Sam: The old one.<<}");
    expect(states(guide, answered)[1]).toBe("answered");
    expect(states(guide, answered.replace("old one.<<}", "old one.<<}{>>@claude: By the lock?<<}"))[1]).toBe("open");
  });

  test("a word on one edit of a group is not an answer to the group", () => {
    const first = "{==garden==}{>>@claude: SUGGEST[g:one-name]: yard<<}";
    expect(states(guide, DOC.replace(first, `${first}{>>@Sam: Not here.<<}`))[2]).toBe("open");
    expect(states(guide, DOC.replace(first, `${first}{>>@Sam: NOTE[g:one-name]: No, garden.<<}`))[2]).toBe("answered");
  });

  test("of items that read the same each keeps its own step when another is settled", () => {
    const cut = "{>>@claude: SUGGEST: <<}";
    const text = `The {==old ==}${cut}mill closed. Then the {==very ==}${cut}last baker left.`;
    const [one, two] = scanTokens(text).filter((t) => t.type === "comment");
    const both = make(text, `#${two.id}`, `#${one.id}`);
    expect(states(both, text.replace(`{==old ==}${cut}`, ""))).toEqual(["open", "settled"]);
    expect(states(both, text.replace(`{==very ==}${cut}`, ""))).toEqual(["settled", "open"]);
    expect(states(both, text.replace("==old ==", "==older ==").replace("the {==very", "a {==very"))).toEqual(["open", "open"]);
    expect(states(make(text, `#${one.id}`), text.replace(`{==old ==}${cut}`, ""))).toEqual(["settled"]);
  });

  test("two that read the same in places that read the same keep the order they were given", () => {
    const cut = "{==mill==}{>>@claude: Cut?<<}";
    const text = `He went to the old ${cut} then.\n\nShe went to the old ${cut} too.\n`;
    const [one, two] = scanTokens(text).filter((t) => t.type === "comment");
    const both = make(text, `#${two.id}`, `#${one.id}`);
    const ids = (content: string) => guideStops(both, content, groupCards(scanTokens(content), content), "Sam").map((stop) => stop.ids[0]);
    expect(ids(text)).toEqual([two.id, one.id]);
    expect(ids(text.replaceAll("to the old", "to an old"))).toEqual([two.id, one.id]);
  });

  test("an edit that joined a group since is part of its step, and none is once its own are decided", () => {
    const first = "{==garden==}{>>@claude: SUGGEST[g:one-name]: yard<<}";
    const more = DOC.replace("He left", "He {==left==}{>>@claude: SUGGEST[g:one-name]: went<<}");
    const ids = (content: string) => guideStops(guide, content, groupCards(scanTokens(content), content), "Sam")[2].ids.length;
    expect([ids(DOC), ids(more), ids(more.replace(first, "yard"))]).toEqual([2, 3, 2]);
    expect(states(guide, more.replace(first, "yard").replace("{==plot==}{>>@claude: SUGGEST[g:one-name]: yard<<}", "yard"))[2]).toBe("settled");
  });

  test("two near each other that say the same: settling the first leaves the second", () => {
    const one = "{==mill==}{>>@claude: Which one?<<}";
    const text = `The ${one} and the ${one}.`;
    const ids = scanTokens(text).filter((t) => t.type === "comment").map((t) => `#${t.id}`);
    expect(states(make(text, ...ids), `The mill and the ${one}.`)).toEqual(["settled", "open"]);
    expect(states(make(text, ...ids), `The ${one} and the mill.`)).toEqual(["open", "settled"]);
  });

  test("accepting one of two near each other that say the same leaves the other", () => {
    const cut = "{==old==}{>>@claude: SUGGEST: new<<}";
    const text = `The ${cut} and the ${cut} mill.`;
    const ids = scanTokens(text).flatMap((t) => (t.type === "comment" ? [`#${t.id}`] : []));
    const both = make(text, ...ids);
    expect(states(both, `The new and the ${cut} mill.`)).toEqual(["settled", "open"]);
    expect(states(both, `The ${cut} and the new mill.`)).toEqual(["open", "settled"]);
    expect(states(make(text, ids[0]), `The new and the ${cut} mill.`)).toEqual(["settled"]);
  });

  test("of two with the same words before them, resolving the first leaves the second", () => {
    const one = "We went to see what the old {==mill==}{>>@claude: Which one?<<} ";
    const text = `${one}makes now.\n\n${one}had sold.`;
    const ids = scanTokens(text).flatMap((t) => (t.type === "comment" ? [`#${t.id}`] : []));
    const both = make(text, ...ids);
    const gone = (at: number) => text.slice(0, at) + text.slice(at).replace("{==mill==}{>>@claude: Which one?<<}", "mill");
    expect(states(both, gone(0))).toEqual(["settled", "open"]);
    expect(states(both, gone(text.lastIndexOf("We")))).toEqual(["open", "settled"]);
  });

  test("a comment that is reworded keeps its step, and one that is removed does not pass it on", () => {
    const text = "The {==mill==}{>>@claude: Which one?<<}{>>@claude: There are two.<<} closed.";
    const one = make(text, "Which one");
    const reworded = text.replace("Which one?", "Which mill?");
    expect(states(one, reworded)).toEqual(["open"]);
    expect(states(one, reworded.replace("two.<<}", "two.<<}{>>@claude: Say which.<<}"))).toEqual(["open"]);
    expect(states(one, text.replace("{>>@claude: Which one?<<}", ""))).toEqual(["settled"]);
    expect(states(one, "The mill closed.")).toEqual(["settled"]);
  });

  test("a suggestion that is reworded keeps its step, and one that is decided does not pass it on", () => {
    const two = DOC.replace("SUGGEST: in June<<}", "SUGGEST: in June<<}{>>@claude: SUGGEST: in July<<}");
    const own = make(two, "in June", "Is this right");
    // The last of them is the one to decide, also once it or the one beside it is reworded.
    const wanted = (now: string) => {
      const [stop] = guideStops(own, now, groupCards(scanTokens(now), now), "Sam");
      return scanTokens(now).flatMap((t) => (stop.ids.includes(t.id) && t.type === "comment" ? t.body : []));
    };
    expect(wanted(two.replace("SUGGEST: in July", "SUGGEST: early in July"))).toEqual(["SUGGEST: early in July"]);
    expect(wanted(two.replace("SUGGEST: in June", "SUGGEST: in May"))).toEqual(["SUGGEST: in July"]);
    expect(wanted(two.replace("SUGGEST: in June", "SUGGEST: in May").replace("SUGGEST: in July", "SUGGEST: in August"))).toEqual(["SUGGEST: in August"]);
    expect(wanted(two.replace("SUGGEST: in July<<}", "SUGGEST: in September<<}{>>@claude: SUGGEST: in August<<}"))).toEqual(["SUGGEST: in August"]);
    expect(states(own, two.replace("{>>@claude: SUGGEST: in July<<}", ""))[0]).toBe("settled");
    expect(states(own, two.replace("{++ early++}", "{++ too early++}"))[1]).toBe("open");
  });

  test("an edit proposed in an item's thread is what there is to decide, and its talk stays a step after that", () => {
    const asked = DOC.replace("Which one?<<}", "Which one?<<}{>>@claude: SUGGEST: old mill<<}");
    const [stop] = guideStops(guide, asked, groupCards(scanTokens(asked), asked), "Sam").slice(1);
    expect(stop.ids).toEqual(stop.cards[0].comments.filter((c) => c.body.startsWith("SUGGEST")).map((c) => c.id));
    expect(states(guide, DOC.replace("==mill==", "==old mill=="))[1]).toBe("open");
  });

  test("in a thread of two groups it is the named edit's, and a thread named as one is refused", () => {
    const both = "One {==a==}{>>@claude: SUGGEST[g:x]: b<<}{>>@claude: SUGGEST[g:y]: c<<} and {==d==}{>>@claude: SUGGEST[g:y]: e<<}.";
    const [, second] = scanTokens(both).filter((t) => t.type === "comment");
    expect([guideStep(both, `#${second.id}`, "ask", "Sam").group, guideStep(both, "[g:x]", "ask", "Sam").group]).toEqual(["y", "x"]);
    expect(() => guideStep(both, "SUGGEST", "ask", "Sam")).toThrow();
  });

  test("an example in code is no part of a group", () => {
    const edit = (word: string) => `{==${word}==}{>>@claude: SUGGEST[g:one-name]: yard<<}`;
    const text = `${DOC}\n\`\`\`\n${edit("lot")}\n\`\`\`\n`;
    const own = make(text, `#${group.id}`);
    expect(own.steps[0].targets).toHaveLength(2);
    expect(states(own, text.replace(edit("garden"), "yard").replace(edit("plot"), "yard"))).toEqual(["settled"]);
  });

  test("a person with no name answers too", () => {
    const stops = (content: string) => guideStops(guide, content, groupCards(scanTokens(content), content), " ").map((stop) => stop.state);
    expect(stops(DOC.replace("Which one?<<}", "Which one?<<}{>>The old one.<<}")).slice(0, 3)).toEqual(["open", "answered", "open"]);
  });

  test("a group spoken of in two threads is answered where its replies go", () => {
    const why = (text: string) => `{>>@claude: NOTE[g:one-name]: ${text}<<}`;
    const spoken = DOC.replace("one-name]: yard<<} and", `one-name]: yard<<}${why("Two names.")} and`).replace("one-name]: yard<<}.", `one-name]: yard<<}${why("Here too.")}.`);
    expect(states(guide, spoken)[2]).toBe("open");
    expect(states(guide, spoken.replace("Two names.<<}", "Two names.<<}{>>@Sam: NOTE[g:one-name]: Garden.<<}"))[2]).toBe("answered");
  });

  test("a thread that waits on the agent can't be a step", () => {
    const waiting = "A mill{>>@Sam: Which one?<<}.\n";
    expect(() => make(waiting, "Which one")).toThrow("waits on you");
  });

  test("going on skips what needs nothing, and back and next reach what was answered", () => {
    const stops = (["open", "settled", "answered", "open", "settled"] as const).map((state) => ({ step: guide.steps[0], ids: [], talk: [], cards: [], state }));
    expect([nextOpenStop(stops, -1), nextOpenStop(stops, 0), nextOpenStop(stops, 3)]).toEqual([0, 3, null]);
    expect([besideStop(stops, 0, 1), besideStop(stops, 3, -1), besideStop(stops, 0, -1), besideStop(stops, 3, 1)]).toEqual([2, 2, null, null]);
  });

  test("only a whole guide is read back", () => {
    expect(parseGuide(JSON.parse(JSON.stringify(guide)))).toEqual(guide);
    for (const bad of [null, {}, { ...guide, steps: [] }, { ...guide, steps: [{ ask: "x" }] }]) expect(parseGuide(bad)).toBeNull();
  });
});

test("settling a group that can't be applied leaves another group's edit in the same thread", () => {
  const content = "A {==a==}{>>@claude: SUGGEST[g:x]: b<<}{>>@claude: NOTE[g:x]: Why.<<}{>>@claude: SUGGEST[g:y]: c<<} end. {>>@claude: SUGGEST[g:x]: d<<}";
  const { edits, events } = settleGroup(content, groupCards(scanTokens(content), content), "x", "Sam");
  expect(applyRangedEdits(content, edits)).toBe("A {==a==}{>>@claude: SUGGEST[g:y]: c<<} end. ");
  expect(events.map(({ action, comments }) => [action, comments?.length])).toEqual([["resolve", 1], ["resolve", 1], ["resolve", 1]]);
});

test("settling a group of notes leaves another group's edit in the same thread too", () => {
  const content = "A {==a==}{>>@claude: NOTE[g:x]: Look.<<}{>>@claude: SUGGEST[g:y]: c<<} and {==b==}{>>@claude: NOTE[g:x]: Here too.<<}.";
  const { edits } = settleGroup(content, groupCards(scanTokens(content), content), "x", "Sam");
  expect(applyRangedEdits(content, edits)).toBe("A {==a==}{>>@claude: SUGGEST[g:y]: c<<} and b.");
});

test("a suggestion reworded after the one right before it was applied is still a step", () => {
  const second = "{==two==}{>>@claude: SUGGEST: 2<<}";
  const content = `Say {==one==}{>>@claude: SUGGEST: 1<<} and ${second} now.`;
  const guide: Guide = { author: "claude", id: "g", steps: scanTokens(content).filter((t) => t.type === "comment").map(({ id }) => guideStep(content, `#${id}`, "Take it", "Sam")) };
  const state = (text: string) => guideStops(guide, text, groupCards(scanTokens(text), text), "Sam").map((stop) => stop.state);
  expect(state(`Say 1 and ${second} now.`)).toEqual(["settled", "open"]);
  expect(state("Say 1 and {==two==}{>>@claude: SUGGEST: a pair<<} now.")).toEqual(["settled", "open"]);
  expect(state("Say 1 and 2 now.")).toEqual(["settled", "settled"]);
});

test("so is a tracked change", () => {
  const content = "Say {++one++}{>>@claude: First.<<} and {++two++}{>>@claude: Second.<<} now.";
  const guide: Guide = { author: "claude", id: "g", steps: ["First", "Second"].map((phrase) => guideStep(content, phrase, "Take it", "Sam")) };
  const state = (text: string) => guideStops(guide, text, groupCards(scanTokens(text), text), "Sam").map((stop) => stop.state);
  expect(state("Say one and {++a pair++}{>>@claude: Second.<<} now.")).toEqual(["settled", "open"]);
  expect(state("Say one and now.")).toEqual(["settled", "settled"]);
});
