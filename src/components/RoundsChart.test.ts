import { describe, expect, test } from "bun:test";
import { roundsSummary } from "./RoundsChart";

const point = (round: number | null, open: number, opened: number, closed: number, words = 100) => ({ round, time: "", open, opened, closed, words });

describe("what the rounds chart says (#109)", () => {
  test.each([
    ["Settling: 17 open, now 9", [point(1, 10, 10, 0), point(2, 17, 11, 4), point(null, 9, 1, 9)]],
    ["Opening up: 4 open, now 7", [point(1, 9, 9, 0), point(2, 4, 0, 5), point(null, 7, 4, 1)]],
    ["Holding at 4 open", [point(1, 4, 4, 0), point(2, 4, 2, 2)]],
    ["Nothing open any more", [point(1, 4, 4, 0), point(null, 0, 0, 4)]],
  ])("%s", (headline, points) => {
    expect(roundsSummary(points).headline).toBe(headline);
  });

  test("what came and went since the last Send, and the words", () => {
    expect(roundsSummary([point(1, 9, 9, 0), point(2, 5, 0, 4, 106), point(null, 2, 1, 4, 100)]).detail).toBe("Since you sent round 2: 4 closed, 1 new, 6 words fewer.");
    expect(roundsSummary([point(1, 9, 9, 0), point(2, 5, 0, 4, 101)]).detail).toBe("From round 1 to 2: 4 closed, 0 new, 1 word more.");
  });
});
