import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { threadsSummary } from "../lib/agentEdits";
import { showVersion } from "./history";
import { readRounds, ReviewRounds, roundLogPath, roundPoints, type RoundEntry } from "./reviewRounds";

let doc: string;
beforeEach(() => {
  doc = join(mkdtempSync(join(tmpdir(), "acm-rounds-")), "doc.md");
});

const summary = (content: string) => threadsSummary(content, new Set(), "Luis");
const waiting = (content: string) => summary(content).filter((thread) => thread.awaitingAgent);
const send = (rounds: ReviewRounds, content: string) => {
  writeFileSync(doc, content);
  return rounds.sent(summary(content), waiting(content), content);
};
const look = (rounds: ReviewRounds, content: string, pending = waiting(content)) => {
  writeFileSync(doc, content);
  return rounds.look(summary(content), pending, content);
};
const shape = async () => (await readRounds(doc)).map((r) => [r.event, r.words, r.open.length, r.waiting]);

const ASKED = "The mill{>>@Luis: Which one?<<} closed{>>@Luis: When?<<}\n";
const HALF = "The mill{>>@Luis: Which one?<<}{>>@Claude: The old one.<<} closed{>>@Luis: When?<<}\n";
const DONE = "The old mill closed{>>@Luis: When?<<}{>>@Claude: In May.<<}\n";

describe("review rounds (#109)", () => {
  test("a round is one line when it is sent and one when nothing sent waits any more", async () => {
    const rounds = await ReviewRounds.open(doc);

    await send(rounds, ASKED);
    await look(rounds, HALF);
    await look(rounds, DONE);
    await look(rounds, DONE);

    const [sent, answered, ...more] = await readRounds(doc);
    const [which, when] = sent.open;
    expect(which).toMatch(/^[0-9a-f]{12}$/);
    expect(which).not.toBe(when);
    expect(sent).toEqual({
      event: "sent",
      time: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
      words: 3,
      open: [which, when],
      waiting: 2,
      version: expect.any(String),
    });
    // The resolved thread is gone; the answered one is the same thread as before.
    expect(answered).toEqual({
      event: "answered",
      time: expect.any(String),
      words: 4,
      open: [when],
      waiting: 0,
      version: expect.any(String),
    });
    expect(more).toEqual([]);
    expect([await showVersion(doc, sent.version!), await showVersion(doc, answered.version!)]).toEqual([ASKED, DONE]);
    expect(readFileSync(roundLogPath(doc), "utf8")).not.toContain("Which one");
  });

  test("a comment still being written does not hold a round open", async () => {
    const rounds = await ReviewRounds.open(doc);
    await send(rounds, "The mill{>>@Luis: Which one?<<} closed\n");

    await look(rounds, "The old mill closed{>>@Luis: When?<<}\n", []); // open, not handed over

    expect((await shape()).at(-1)).toEqual(["answered", 4, 1, 0]);
  });

  test("nothing is recorded before the first Send", async () => {
    await look(await ReviewRounds.open(doc), DONE);
    expect(await readRounds(doc)).toEqual([]);
  });

  test("an editor opened later ends the round the last one left open, once nothing waits", async () => {
    await send(await ReviewRounds.open(doc), ASKED);

    const reopened = await ReviewRounds.open(doc); // it does not know what was sent
    await look(reopened, HALF, []);
    expect(await shape()).toEqual([["sent", 3, 2, 2]]);
    await look(reopened, DONE, []);

    expect(await shape()).toEqual([["sent", 3, 2, 2], ["answered", 4, 1, 0]]);
  });

  test("a version is named only when it holds the text that was counted", async () => {
    const rounds = await ReviewRounds.open(doc);
    writeFileSync(doc, "The mill closed in May.\n"); // saved again before it was recorded

    await rounds.sent(summary(ASKED), waiting(ASKED), ASKED);

    expect((await readRounds(doc))[0].version).toBeNull();
  });

  test("without git a round is recorded, with no version", async () => {
    const rounds = await ReviewRounds.open(doc);
    await send(rounds, ASKED); // leaves a history folder behind
    const noGit = spyOn(Bun, "spawn").mockImplementation(() => {
      throw new Error("Executable not found: git");
    });
    try {
      await look(rounds, DONE);
      expect(noGit).toHaveBeenCalled();
    } finally {
      noGit.mockRestore();
    }

    expect((await readRounds(doc)).map((r) => [r.event, r.version === null])).toEqual([["sent", false], ["answered", true]]);
  });

  test("a line that is damaged or cut short costs only itself", async () => {
    await send(await ReviewRounds.open(doc), ASKED);
    appendFileSync(roundLogPath(doc), '{"event":"sent"}\n{"eve');
    expect(await shape()).toEqual([["sent", 3, 2, 2]]);

    await look(await ReviewRounds.open(doc), DONE);

    expect((await shape()).map(([event]) => event)).toEqual(["sent", "answered"]);
  });

  test("a log that cannot be written or read is reported and stops nothing", async () => {
    mkdirSync(roundLogPath(doc), { recursive: true });
    const rounds = await ReviewRounds.open(doc);

    expect(await send(rounds, ASKED)).toBeUndefined();
    expect(await look(rounds, DONE)).toBeUndefined();
  });
});

describe("the line that is drawn of them (#109)", () => {
  const entry = (event: RoundEntry["event"], open: string, words = 10) => ({ event, time: "", words, open: [...open], waiting: 0, version: null });
  const line = (entries: RoundEntry[], now: string, words = 10) =>
    roundPoints(entries, { time: "", open: [...now], words }).map((p) => [p.round, p.open, `+${p.opened} -${p.closed}`]);

  test("has a point for each Send and one for now, with what came and went between them", () => {
    expect(line([entry("sent", "abc"), entry("answered", "abc"), entry("sent", "cde")], "e")).toEqual([
      [1, 3, "+3 -0"],
      [2, 3, "+2 -2"],
      [null, 1, "+0 -2"],
    ]);
  });

  test("has no point for now while nothing changed since the Send", () => {
    expect(line([entry("sent", "ab")], "ba")).toEqual([[1, 2, "+2 -0"]]);
    expect(line([], "ab")).toEqual([]);
  });

  test("takes Sends with nothing closed between them as one, and counts comments that begin the same", () => {
    expect(line([entry("sent", "a"), entry("sent", "aa"), entry("sent", "aab")], "ab")).toEqual([
      [1, 3, "+3 -0"],
      [null, 2, "+0 -1"],
    ]);
  });

  test("includes a Send that is still being written", async () => {
    const rounds = await ReviewRounds.open(doc);
    void send(rounds, ASKED);
    expect(await rounds.points(summary(ASKED), ASKED)).toMatchObject([{ round: 1, open: 2, words: 3 }]);
  });
});
