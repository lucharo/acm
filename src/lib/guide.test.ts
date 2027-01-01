import { describe, expect, test } from "bun:test";
import { groupCards, scanTokens } from "./criticmarkup";
import { besideStop, type Guide, guideStep, guideStops, nextOpenStop, parseGuide } from "./guide";

const DOC =
  "The {==mill==}{>>@claude: Which one?<<} closed {==in May==}{>>@claude: SUGGEST: in June<<}{>>@claude: The sign says June.<<}.\n\n" +
  "A {==garden==}{>>@claude: SUGGEST[g:one-name]: yard<<} and a {==plot==}{>>@claude: SUGGEST[g:one-name]: yard<<}.\n\n" +
  "He left{++ early++}{>>@claude: Is this right?<<}.\n";
const make = (content: string, ...phrases: string[]): Guide => ({
  author: "claude",
  time: "2027-01-01T10:00:00.000Z",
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

  test("a thread that waits on the agent can't be a step", () => {
    const waiting = "A mill{>>@Sam: Which one?<<}.\n";
    expect(() => make(waiting, "Which one")).toThrow("waits on you");
  });

  test("going on skips what needs nothing, and back and next reach what was answered", () => {
    const stops = (["open", "settled", "answered", "open", "settled"] as const).map((state) => ({ step: guide.steps[0], ids: [], cards: [], state }));
    expect([nextOpenStop(stops, -1), nextOpenStop(stops, 0), nextOpenStop(stops, 3)]).toEqual([0, 3, null]);
    expect([besideStop(stops, 0, 1), besideStop(stops, 3, -1), besideStop(stops, 0, -1), besideStop(stops, 3, 1)]).toEqual([2, 2, null, null]);
  });

  test("only a whole guide is read back", () => {
    expect(parseGuide(JSON.parse(JSON.stringify(guide)))).toEqual(guide);
    for (const bad of [null, {}, { ...guide, steps: [] }, { ...guide, steps: [{ ask: "x" }] }]) expect(parseGuide(bad)).toBeNull();
  });
});
