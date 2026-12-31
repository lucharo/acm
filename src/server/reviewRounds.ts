// ── Review rounds (#109) ───────────────────────────────────────────────────────
// A round has no formal start. The person's half ends when work is handed to the agent
// (Send, or each comment with "Notify agent on each comment" on), and the round ends when
// nothing handed over still waits on the agent. Each of the two is one line in
// `.acm/rounds/<doc>.jsonl`, so whether a document is converging can be read afterwards:
// comparing `open` between lines gives the threads opened and closed, and `version` is the
// document in `acm history` as it was then. The log holds no text of the document.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ThreadSummary } from "../lib/agentEdits";
import { countWords } from "../lib/criticmarkup";
import { currentVersion, recordHistory, selfIgnoreAcmDir } from "./history";

export interface RoundEntry {
  /** `sent`: work was handed to the agent. `answered`: none of it waits any more. */
  event: "sent" | "answered";
  time: string;
  /** Words in the document, without its comments. */
  words: number;
  /** Every open thread, one id each. Threads that start with the same comment share an id. */
  open: string[];
  /** Those handed over that still wait on the agent. */
  waiting: string[];
  /** The version in `acm history`; null without git. */
  version: string | null;
}

export function roundLogPath(docPath: string): string {
  return join(dirname(docPath), ".acm", "rounds", `${basename(docPath)}.jsonl`);
}

function isRoundEntry(value: unknown): value is RoundEntry {
  const entry = value as RoundEntry | null;
  const ids = (list: unknown) => Array.isArray(list) && list.every((id) => typeof id === "string");
  return (
    (entry?.event === "sent" || entry?.event === "answered") &&
    typeof entry.time === "string" &&
    typeof entry.words === "number" &&
    ids(entry.open) &&
    ids(entry.waiting) &&
    (entry.version === null || typeof entry.version === "string")
  );
}

/** The recorded rounds, oldest first. A damaged line costs only itself. */
export async function readRounds(docPath: string): Promise<RoundEntry[]> {
  const path = roundLogPath(docPath);
  if (!existsSync(path)) return [];
  return (await readFile(path, "utf8")).split("\n").flatMap((line) => {
    try {
      const entry: unknown = JSON.parse(line);
      return isRoundEntry(entry) ? [entry] : [];
    } catch {
      return [];
    }
  });
}

/** A thread is known by its first comment, so replies and edits to the text it is on keep
 *  it the same thread. */
function threadId(thread: ThreadSummary): string {
  const [first] = JSON.parse(thread.contentKey) as unknown[];
  return createHash("sha256").update(JSON.stringify(first)).digest("hex").slice(0, 12);
}

export class ReviewRounds {
  /** Lines are written in the order things happened. */
  private writes: Promise<void> = Promise.resolve();

  private constructor(
    private readonly docPath: string,
    private waiting: string[],
  ) {}

  /** Carries on the round the last editor left open, so an answer that came while no
   *  editor ran still ends it at the next `look`. */
  static async open(docPath: string): Promise<ReviewRounds> {
    const rounds = await readRounds(docPath).catch(() => []); // a log we can't read never stops Send
    return new ReviewRounds(docPath, rounds.at(-1)?.waiting ?? []);
  }

  /** Take in the document as it is now: a round ends once nothing sent waits. */
  look(summary: ThreadSummary[], content: string): Promise<void> {
    if (this.waiting.length === 0) return this.writes;
    this.waiting = this.stillWaiting(summary);
    return this.waiting.length === 0 ? this.record("answered", summary, content) : this.writes;
  }

  /** `handedOver` is everything the agent has been given and not answered. */
  sent(summary: ThreadSummary[], handedOver: ThreadSummary[], content: string): Promise<void> {
    const now = handedOver.map(threadId);
    this.waiting = [...now, ...this.stillWaiting(summary).filter((id) => !now.includes(id))];
    return this.record("sent", summary, content);
  }

  private stillWaiting(summary: ThreadSummary[]): string[] {
    const awaiting = new Set(summary.filter((thread) => thread.awaitingAgent).map(threadId));
    return this.waiting.filter((id) => awaiting.has(id));
  }

  private record(event: RoundEntry["event"], summary: ThreadSummary[], content: string): Promise<void> {
    const entry = {
      event,
      time: new Date().toISOString(),
      words: countWords(content),
      open: summary.map(threadId),
      waiting: this.waiting,
    };
    this.writes = this.writes.then(() => this.write(entry)).catch((error) => {
      console.error(`ACM warning: this review round could not be recorded: ${(error as Error).message}`);
    });
    return this.writes;
  }

  private async write(entry: Omit<RoundEntry, "version">): Promise<void> {
    await recordHistory(this.docPath, entry.event);
    const path = roundLogPath(this.docPath);
    await mkdir(dirname(path), { recursive: true });
    selfIgnoreAcmDir(dirname(dirname(path)));
    const line: RoundEntry = { ...entry, version: await currentVersion(this.docPath) };
    await appendFile(path, `${JSON.stringify(line)}\n`, "utf8");
  }
}
