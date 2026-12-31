import { describe, expect, test } from "bun:test";
import { ProgressTracker } from "./agentProgress";

function tracker() {
  let minute = 0;
  const progress = new ProgressTracker(() => new Date(Date.UTC(2026, 11, 31, 11, minute)));
  const shown = () => {
    const now = progress.current();
    return now && [now.state, `${now.answered} of ${now.sent}`, now.note];
  };
  return { progress, shown, at: (m: number) => (minute = m) };
}

describe("how far the agent is (#119)", () => {
  test("counts the answers from the document, and is ready at the last", () => {
    const { progress, shown } = tracker();
    expect(shown()).toBeNull();
    progress.handedOver(["a", "b", "c"]);
    expect(shown()).toEqual(["working", "0 of 3", null]);
    progress.look(["c"], []);
    expect(shown()).toEqual(["working", "2 of 3", null]);
    progress.look([], []);
    expect(shown()).toEqual(["ready", "3 of 3", null]);
  });

  test("an agent that says it is working is not done at its last answer, only when it says so", () => {
    const { progress, shown } = tracker();
    progress.handedOver(["a", "b"]);
    progress.say("working", "claude", "redrawing the charts");
    progress.look([], []);
    expect(shown()).toEqual(["working", "2 of 2", "redrawing the charts"]);
    progress.say("ready", "claude", null);
    expect(shown()).toEqual(["ready", "2 of 2", null]);
  });

  test("a second Send adds to a round under way, and starts anew after one that is over", () => {
    const { progress, shown } = tracker();
    progress.handedOver(["a", "b", "c", "d", "e"]);
    progress.look(["c", "d", "e"], ["f", "g"]); // two answered while two more were written
    progress.handedOver(["c", "d", "e", "f", "g"]);
    expect(shown()).toEqual(["working", "2 of 7", null]);
    progress.look([], []);
    progress.handedOver(["h"]);
    expect(shown()).toEqual(["working", "0 of 1", null]);
  });

  test("an agent that never says it is ready does not stay at work in the next round", () => {
    const { progress, shown } = tracker();
    progress.handedOver(["a"]);
    progress.say("working", "claude", "redrawing the charts");
    progress.look([], []);
    progress.handedOver(["b"]);
    expect(shown()).toEqual(["working", "0 of 1", null]);
    progress.look([], []);
    expect(shown()).toEqual(["ready", "1 of 1", null]);
  });

  test("what the agent says after its last answer, or before it, keeps the count", () => {
    const { progress, shown } = tracker();
    progress.handedOver(["a", "b"]);
    progress.look(["b"], []);
    progress.say("ready", "claude", null);
    progress.say("working", "claude", "one more picture");
    progress.look([], []);
    expect(shown()).toEqual(["working", "2 of 2", "one more picture"]);
    progress.say("ready", "claude", null);
    expect(shown()).toEqual(["ready", "2 of 2", null]);
  });

  test("a sent comment the person writes in again leaves the round; it is not an answer", () => {
    const { progress, shown } = tracker();
    progress.handedOver(["a", "b", "c"]);
    progress.look(["b", "c"], ["a"]);
    expect(shown()).toEqual(["working", "0 of 2", null]);

    const only = tracker();
    only.progress.handedOver(["a"]);
    only.progress.look([], ["a"]);
    expect(only.shown()).toBeNull();
  });

  test("a new comment while the agent works changes nothing", () => {
    const { progress, shown } = tracker();
    progress.handedOver(["a", "b", "c"]);
    progress.look(["a", "b", "c"], ["d"]);
    expect(shown()).toEqual(["working", "0 of 3", null]);
  });

  test("the time is that of the last thing that moved", () => {
    const { progress, at } = tracker();
    at(5);
    progress.handedOver(["a", "b"]);
    at(9);
    progress.look(["a", "b"], []);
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
