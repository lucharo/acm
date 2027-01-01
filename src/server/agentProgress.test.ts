import { describe, expect, test } from "bun:test";
import { threadsSummary } from "../lib/agentEdits";
import { placeAfter, ProgressTracker } from "./agentProgress";

function tracker() {
  let minute = 0;
  const progress = new ProgressTracker(() => new Date(Date.UTC(2026, 11, 31, 11, minute)));
  const shown = () => {
    const now = progress.current();
    return now && [now.state, `${now.answered} of ${now.sent}`, now.note];
  };
  return { progress, shown, at: (m: number) => (minute = m) };
}

/** Sent threads by letter, each on words of its own, in a place of its own. */
const threads = (...ids: string[]) => ids.map((id) => ({ id, anchor: `words ${id}`, from: id.charCodeAt(0) * 100, contentKey: `says ${id}` }));

describe("how far the agent is (#119)", () => {
  test("counts the answers from the document, and is ready at the last", () => {
    const { progress, shown } = tracker();
    expect(shown()).toBeNull();
    progress.handedOver(threads("a", "b", "c"));
    expect(shown()).toEqual(["working", "0 of 3", null]);
    progress.look(threads("c"), threads());
    expect(shown()).toEqual(["working", "2 of 3", null]);
    progress.look(threads(), threads());
    expect(shown()).toEqual(["ready", "3 of 3", null]);
  });

  test("an agent that says it is working is not done at its last answer, only when it says so", () => {
    const { progress, shown } = tracker();
    progress.handedOver(threads("a", "b"));
    progress.say("working", "claude", "redrawing the charts");
    progress.look(threads(), threads());
    expect(shown()).toEqual(["working", "2 of 2", "redrawing the charts"]);
    progress.say("ready", "claude", null);
    expect(shown()).toEqual(["ready", "2 of 2", null]);
  });

  test("a second Send adds to a round under way, and starts anew after one that is over", () => {
    const { progress, shown } = tracker();
    progress.handedOver(threads("a", "b", "c", "d", "e"));
    progress.look(threads("c", "d", "e"), threads("f", "g")); // two answered while two more were written
    progress.handedOver(threads("c", "d", "e", "f", "g"));
    expect(shown()).toEqual(["working", "2 of 7", null]);
    progress.look(threads(), threads());
    progress.handedOver(threads("h"));
    expect(shown()).toEqual(["working", "0 of 1", null]);
  });

  test("an agent that never says it is ready does not stay at work in the next round", () => {
    const { progress, shown } = tracker();
    progress.handedOver(threads("a"));
    progress.say("working", "claude", "redrawing the charts");
    progress.look(threads(), threads());
    progress.handedOver(threads("b"));
    expect(shown()).toEqual(["working", "0 of 1", null]);
    progress.look(threads(), threads());
    expect(shown()).toEqual(["ready", "1 of 1", null]);
  });

  test("what the agent says after its last answer, or before it, keeps the count", () => {
    const { progress, shown } = tracker();
    progress.handedOver(threads("a", "b"));
    progress.look(threads("b"), threads());
    progress.say("ready", "claude", null);
    progress.say("working", "claude", "one more picture");
    progress.look(threads(), threads());
    expect(shown()).toEqual(["working", "2 of 2", "one more picture"]);
    progress.say("ready", "claude", null);
    expect(shown()).toEqual(["ready", "2 of 2", null]);
  });

  test("a sent comment the person writes in again leaves the round; it is not an answer", () => {
    const { progress, shown } = tracker();
    progress.handedOver(threads("a", "b", "c"));
    progress.look(threads("b", "c"), threads("a"));
    expect(shown()).toEqual(["working", "0 of 2", null]);

    const only = tracker();
    only.progress.handedOver(threads("a"));
    only.progress.look(threads(), threads("a"));
    expect(only.shown()).toBeNull();
  });

  test("nor is rewording a sent comment, which gives its thread a new id", () => {
    const { progress, shown } = tracker();
    progress.handedOver(threads("a", "b"));
    progress.look(threads("b"), [{ id: "a, reworded", anchor: "words a", from: 9700, contentKey: "says a, reworded" }]);
    expect(shown()).toEqual(["working", "0 of 1", null]);
    // A comment written since, somewhere else, is not that one: b was answered.
    progress.look([], [{ id: "a, reworded", anchor: "words a", from: 9700, contentKey: "says a, reworded" }, { id: "c", anchor: "words c", from: 9900, contentKey: "says c" }]);
    expect(shown()).toEqual(["ready", "1 of 1", null]);
  });

  test("an answer counts although a comment on no words is written at the same moment", () => {
    const { progress, shown } = tracker();
    progress.handedOver([{ id: "a", anchor: null, from: 0, contentKey: "says a" }]);
    progress.look([], [{ id: "b", anchor: null, from: 40, contentKey: "says b" }]);
    expect(shown()).toEqual(["ready", "1 of 1", null]);
  });

  test("a sent comment on no words that is reworded in its place is not answered", () => {
    const { progress, shown } = tracker();
    progress.handedOver([{ id: "a", anchor: null, from: 12, contentKey: "says a" }]);
    progress.look([], [{ id: "a, reworded", anchor: null, from: 12, contentKey: "says a better" }]);
    expect(shown()).toBeNull();
  });

  test("an answer counts although another comment is written on the same words elsewhere", () => {
    const all = (text: string) => threadsSummary(text, new Set(), "Luis");
    const { progress, shown } = tracker();
    progress.handedOver(all("The {==mill==}{>>@Luis: Which?<<} and the mill."));
    const [answered, other] = all("The {==mill==}{>>@Luis: Which?<<}{>>@claude: The old one.<<} and the {==mill==}{>>@Luis: Cut?<<}.");
    progress.look([], [other], [answered]);
    expect(shown()).toEqual(["ready", "1 of 1", null]);
  });

  test("a sent comment that is reworded is not answered by an older thread that began the same", () => {
    const all = (text: string) => threadsSummary(text, new Set(), "Luis");
    const { progress, shown } = tracker();
    const [old, sent] = all("The {==mill==}{>>@Luis: Which?<<}{>>@claude: The old one.<<} and the {==mill==}{>>@Luis: Which?<<}.");
    const [, reworded] = all("The {==mill==}{>>@Luis: Which?<<}{>>@claude: The old one.<<} and the {==mill==}{>>@Luis: Which one?<<}.");
    progress.look([], [sent], [old]);
    progress.handedOver([sent]);
    progress.look([], [reworded], [old]);
    expect(shown()).toBeNull();
  });

  test("a sent comment that now says what an unsent one said, itself reworded, is not answered", () => {
    const { progress, shown } = tracker();
    const [a, b, c] = threads("a", "b", "c");
    progress.look([], [b]);
    progress.handedOver([a, c]);
    progress.look([c], [{ ...a, id: "a2", contentKey: b.contentKey }, { ...b, id: "b2", contentKey: "says more" }]);
    expect(shown()).toEqual(["working", "0 of 1", null]);
  });

  test("a sent comment whose words are edited is not answered", () => {
    const all = (text: string) => threadsSummary(text, new Set(), "Luis");
    const { progress, shown } = tracker();
    const before = "The {==mill==}{>>@Luis: Which?<<} closed.";
    const after = "The {==old mill==}{>>@Luis: Which?<<} closed.";
    progress.handedOver(all(before));
    progress.look([], all(after), [], placeAfter(before, after));
    expect(shown()).toBeNull();
  });

  test.each([
    ["reworded, with text written before it", "In May, the {==mill==}{>>@Luis: Which one?<<} closed.\n\nA bridge.", null],
    ["resolved, with one that says the same elsewhere", "The mill closed.\n\nA {==bridge==}{>>@Luis: Which?<<}.", ["ready", "1 of 1", null]],
  ])("a sent comment is %s", (_, after, expected) => {
    const all = (text: string) => threadsSummary(text, new Set(), "Luis");
    const before = "The {==mill==}{>>@Luis: Which?<<} closed.\n\nA bridge.";
    const { progress, shown } = tracker();
    progress.handedOver(all(before));
    progress.look([], all(after), [], placeAfter(before, after));
    expect(shown()).toEqual(expected);
  });

  test.each([
    ["answered", "{>>@Luis: Which?<<}{>>@Claude: The old one.<<}", ["ready", "1 of 1", null]],
    ["still waiting", "{>>@Luis: Which?<<}", ["working", "0 of 1", null]],
  ])("of two that say the same on the same words, one reworded and the other %s", (_, second, expected) => {
    const all = (text: string) => threadsSummary(text, new Set(), "Luis");
    const before = "The {==mill==}{>>@Luis: Which?<<} closed.\n\nA {==mill==}{>>@Luis: Which?<<} turns.";
    const after = `The {==mill==}{>>@Luis: What year?<<} closed.\n\nA {==mill==}${second} turns.`;
    const { progress, shown } = tracker();
    progress.handedOver(all(before));
    const [reworded, other] = all(after);
    const waits = other.awaitingAgent;
    progress.look(waits ? [other] : [], [reworded], waits ? [] : [other], placeAfter(before, after));
    expect(shown()).toEqual(expected);
  });

  test("a new comment on the same words elsewhere leaves a resolved one answered", () => {
    const all = (text: string) => threadsSummary(text, new Set(), "Luis");
    const { progress, shown } = tracker();
    progress.handedOver(all("The {==mill==}{>>@Luis: Which?<<} closed. A mill turns."));
    progress.look([], all("The mill closed. A {==mill==}{>>@Luis: Cut?<<} turns."));
    expect(shown()).toEqual(["ready", "1 of 1", null]);
  });

  test("an answer counts beside an older comment on the same words that was never sent", () => {
    const { progress, shown } = tracker();
    const older = { id: "older", anchor: "words a", from: 40, contentKey: "says older" };
    progress.look([], [older]);
    progress.handedOver(threads("a"));
    progress.look([], [older]);
    expect(shown()).toEqual(["ready", "1 of 1", null]);
  });

  test("a comment that says the same, written above a sent one, takes its id and not its place", () => {
    const summary = (text: string) => threadsSummary(text, new Set(), "Luis");
    const ask = "{>>@Luis: please suggest an edit<<}";
    const { progress, shown } = tracker();
    const before = summary(`The mill closed in {==May==}${ask}.`);
    progress.handedOver(before);
    const [above, sent] = summary(`The {==mill==}${ask} closed in {==May==}${ask}.`);
    expect([above.id === before[0].id, sent.id === before[0].id]).toEqual([true, false]);

    progress.look([sent], [above]);
    expect(shown()).toEqual(["working", "0 of 1", null]);
    progress.look([], summary(`The {==mill==}${ask} closed in May.`));
    expect(shown()).toEqual(["ready", "1 of 1", null]);
  });

  test("a new comment while the agent works changes nothing", () => {
    const { progress, shown } = tracker();
    progress.handedOver(threads("a", "b", "c"));
    progress.look(threads("a", "b", "c"), threads("d"));
    expect(shown()).toEqual(["working", "0 of 3", null]);
  });

  test("the time is that of the last thing that moved", () => {
    const { progress, at } = tracker();
    at(5);
    progress.handedOver(threads("a", "b"));
    at(9);
    progress.look(threads("a", "b"), threads());
    expect(progress.current()?.since).toBe("2026-12-31T11:05:00.000Z");
    progress.say("working", "claude", null);
    expect(progress.current()?.since).toBe("2026-12-31T11:09:00.000Z");
  });

  test("the agent can say it is working without a Send, and the person can clear it", () => {
    const { progress, shown } = tracker();
    progress.say("working", "claude", "checking the sources");
    expect(shown()).toEqual(["working", "0 of 0", "checking the sources"]);
    progress.clear();
    expect(shown()).toBeNull();
  });
});
