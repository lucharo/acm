import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { threadsSummary } from "../lib/agentEdits";
import { showVersion } from "./history";
import { readRounds, ReviewRounds, roundLogPath } from "./reviewRounds";

let doc: string;
beforeEach(() => {
  doc = join(mkdtempSync(join(tmpdir(), "acm-rounds-")), "doc.md");
});

const summary = (content: string) => threadsSummary(content, new Set(), "Luis");
const pending = (content: string) => summary(content).filter((thread) => thread.awaitingAgent);
const send = (rounds: ReviewRounds, content: string) => {
  writeFileSync(doc, content);
  return rounds.sent(summary(content), pending(content), content);
};
const look = (rounds: ReviewRounds, content: string) => {
  writeFileSync(doc, content);
  return rounds.look(summary(content), content);
};
const shape = async () => (await readRounds(doc)).map((r) => [r.event, r.words, r.open.length, r.waiting.length]);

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
    expect(which).toMatch(/^[0-9a-f]{12}\.[0-9a-f]{12}$/);
    expect(which).not.toBe(when);
    expect(sent).toEqual({
      event: "sent",
      time: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
      words: 3,
      open: [which, when],
      waiting: [which, when],
      version: expect.any(String),
    });
    // The resolved thread is gone; the answered one is the same thread as before.
    expect(answered).toEqual({
      event: "answered",
      time: expect.any(String),
      words: 4,
      open: [when],
      waiting: [],
      version: expect.any(String),
    });
    expect(more).toEqual([]);
    expect([await showVersion(doc, sent.version!), await showVersion(doc, answered.version!)]).toEqual([ASKED, DONE]);
    expect(readFileSync(roundLogPath(doc), "utf8")).not.toContain("Which one");
  });

  test("the person adding to a sent thread is not an answer", async () => {
    const rounds = await ReviewRounds.open(doc);
    await send(rounds, "The mill{>>@Luis: Which one?<<} closed.\n");

    await look(rounds, "The mill{>>@Luis: Which one?<<}{>>@Luis: Old or new?<<} closed.\n");

    expect(await shape()).toEqual([["sent", 3, 1, 1]]);
  });

  test("of two threads that say the same, one left waiting keeps the round open", async () => {
    const rounds = await ReviewRounds.open(doc);
    await send(rounds, "The {==mill==}{>>@Luis: Cut?<<} {==closed==}{>>@Luis: Cut?<<}\n");
    await look(rounds, "The {==mill==}{>>@Luis: Cut?<<} closed.\n");
    expect(await shape()).toEqual([["sent", 3, 2, 2]]);

    await look(rounds, "The mill closed.\n");
    expect(await shape()).toEqual([["sent", 3, 2, 2], ["answered", 3, 0, 0]]);
  });

  const ASK = "{>>@Luis: please suggest an edit<<}";
  test("a thread not sent yet never holds a round open, though it starts the same", async () => {
    const rounds = await ReviewRounds.open(doc);
    await send(rounds, `The {==mill==}${ASK} closed.\n`);
    await look(rounds, `The {==mill==}${ASK} {==closed==}${ASK}\n`);
    expect(await shape()).toHaveLength(1);

    // The sent one is answered and resolved; the other was there all along.
    await look(rounds, `The old mill {==closed==}${ASK}\n`);

    expect((await shape()).at(-1)).toEqual(["answered", 4, 1, 0]);
  });

  test("a sent thread still waits when the text it is on was edited", async () => {
    const rounds = await ReviewRounds.open(doc);
    await send(rounds, `The {==mill==}${ASK} closed.\n`);
    await look(rounds, `The {==old mill==}${ASK} closed.\n`);
    await look(rounds, `The {==old stone mill==}${ASK} closed.\n`);
    expect(await shape()).toHaveLength(1);

    await look(rounds, "The old stone mill closed.\n");
    expect((await shape()).at(-1)).toEqual(["answered", 5, 0, 0]);
  });

  test("two sent threads that start the same both wait when both their texts are edited at once", async () => {
    const rounds = await ReviewRounds.open(doc);
    await send(rounds, `The {==mill==}${ASK} {==closed==}${ASK}\n`);
    await look(rounds, `The {==old mill==}${ASK} {==shut==}${ASK}\n`);

    await look(rounds, `The old mill {==shut==}${ASK}\n`);
    expect(await shape()).toHaveLength(1);

    await look(rounds, "The old mill shut\n");
    expect((await shape()).at(-1)).toEqual(["answered", 4, 0, 0]);
  });

  test.each([
    ["on text", "The {==mill==}{>>@Luis: Wich one?<<} closed.\n"],
    ["on no text", "The mill{>>@Luis: Wich one?<<} closed.\n"],
  ])("correcting a sent comment %s is not an answer", async (_where, content) => {
    const rounds = await ReviewRounds.open(doc);
    await send(rounds, content);
    const corrected = content.replace("Wich", "Which");
    await look(rounds, corrected);
    expect(await shape()).toHaveLength(1);

    await look(rounds, corrected.replace("one?<<}", "one?<<}{>>@Claude: The old one.<<}"));
    expect((await shape()).at(-1)).toEqual(["answered", 3, 1, 0]);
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

  test("a new Send first ends the round whose answer came just before it", async () => {
    const rounds = await ReviewRounds.open(doc);
    await send(rounds, "The {==mill==}{>>@Luis: Which one?<<} closed.\n");
    const next = "The old mill {==closed==}{>>@Luis: When?<<}.\n";
    await send(rounds, next);

    expect((await readRounds(doc)).map((r) => r.event)).toEqual(["sent", "answered", "sent"]);
  });

  test("a version is named only when it holds the text that was counted", async () => {
    const rounds = await ReviewRounds.open(doc);
    writeFileSync(doc, "The mill closed in May.\n"); // saved again before it was recorded

    await rounds.sent(summary(ASKED), pending(ASKED), ASKED);

    expect((await readRounds(doc))[0].version).toBeNull();
  });

  test("an editor opened later ends the round the last one left open", async () => {
    await send(await ReviewRounds.open(doc), ASKED);

    const reopened = await ReviewRounds.open(doc);
    await look(reopened, HALF);
    expect(await shape()).toEqual([["sent", 3, 2, 2]]);
    await look(reopened, DONE);

    expect(await shape()).toEqual([["sent", 3, 2, 2], ["answered", 4, 1, 0]]);
  });

  test("a second hand-over keeps what an earlier editor sent and is not answered", async () => {
    await send(await ReviewRounds.open(doc), "The mill{>>@Luis: Which one?<<} closed.\n");
    const reopened = await ReviewRounds.open(doc);
    writeFileSync(doc, ASKED);

    // This editor knows only of the thread it handed over itself.
    await reopened.sent(summary(ASKED), pending(ASKED).slice(1), ASKED);

    expect(await shape()).toEqual([["sent", 3, 1, 1], ["sent", 3, 2, 2]]);
  });

  test("a damaged line costs only itself", async () => {
    await send(await ReviewRounds.open(doc), ASKED);
    appendFileSync(roundLogPath(doc), '{"event":"sent"}\n{"eve');

    await look(await ReviewRounds.open(doc), DONE);

    expect((await shape()).map(([event]) => event)).toEqual(["sent", "answered"]);
  });

  test("a log that cannot be written or read is reported and stops nothing", async () => {
    mkdirSync(dirname(roundLogPath(doc)), { recursive: true });
    mkdirSync(roundLogPath(doc));
    const rounds = await ReviewRounds.open(doc);

    expect(await send(rounds, ASKED)).toBeUndefined();
    expect(await look(rounds, DONE)).toBeUndefined();
  });
});
