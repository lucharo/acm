// ── Review rounds (#109) ───────────────────────────────────────────────────────
// A round has no formal start. The person's half ends when work is handed to the agent
// (Send, or each comment with "Notify agent on each comment" on), and the round ends when
// nothing handed over is the agent's turn any more, by the same rule `acm threads` and the
// Send button go by (`AgentWake.pending`). Each of the two is one line in
// `.acm/rounds/<doc>.jsonl`, so whether a document is converging can be read afterwards:
// comparing `open` between lines gives the threads opened and closed, and `version` is the
// document in `acm history` as it was then. The log holds no text of the document.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ThreadSummary } from "../lib/agentEdits";
import type { RoundPoint } from "../lib/types";
import { countWords } from "../lib/criticmarkup";
import { currentVersion, recordHistory, selfIgnoreAcmDir, showVersion } from "./history";

export interface RoundEntry {
  /** `sent`: work was handed to the agent. `answered`: none of it is its turn any more.
   *  A `sent` with no `answered` before it ended the round before it too. */
  event: "sent" | "answered";
  time: string;
  /** Words in the document, without its comments. */
  words: number;
  /** Every open thread, as a hash of its first comment: threads that start with the same
   *  words share one, so compare two lines by how often each occurs. */
  open: string[];
  /** How many threads were the agent's turn. */
  waiting: number;
  /** The version in `acm history`; null without git, or when the next change came too soon. */
  version: string | null;
}

export function roundLogPath(docPath: string): string {
  return join(dirname(docPath), ".acm", "rounds", `${basename(docPath)}.jsonl`);
}

function isRoundEntry(value: unknown): value is RoundEntry {
  const entry = value as RoundEntry | null;
  return (
    (entry?.event === "sent" || entry?.event === "answered") &&
    typeof entry.time === "string" &&
    typeof entry.words === "number" &&
    Array.isArray(entry.open) &&
    entry.open.every((id) => typeof id === "string") &&
    typeof entry.waiting === "number" &&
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

/** How many of `all` are not in `others`, where the same id can be there more than once. */
function missing(all: readonly string[], others: readonly string[]): number {
  const left = [...others];
  return all.filter((id) => {
    const at = left.indexOf(id);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  }).length;
}

/** The review as a line to draw: what was open at each Send, and now when that has changed.
 *  Sends with nothing closed between them are one (each comment sent by itself). */
export function roundPoints(entries: readonly RoundEntry[], now: Pick<RoundEntry, "time" | "open" | "words">): RoundPoint[] {
  const sends: RoundEntry[] = [];
  for (const entry of entries) {
    if (entry.event !== "sent") continue;
    const before = sends.at(-1);
    if (before && missing(before.open, entry.open) === 0) sends.pop();
    sends.push(entry);
  }
  const last = sends.at(-1);
  const changed = last && missing(last.open, now.open) + missing(now.open, last.open) > 0;
  return [...sends, ...(changed ? [now] : [])].map((point, i, all) => ({
    round: i < sends.length ? i + 1 : null,
    time: point.time,
    open: point.open.length,
    words: point.words,
    opened: missing(point.open, all[i - 1]?.open ?? []),
    closed: missing(all[i - 1]?.open ?? [], point.open),
  }));
}

function threadId(thread: ThreadSummary): string {
  const [first] = JSON.parse(thread.contentKey) as unknown[];
  return createHash("sha256").update(JSON.stringify(first)).digest("hex").slice(0, 12);
}

export class ReviewRounds {
  /** How many times work was handed over since this editor started. */
  sends = 0;
  /** Lines are written in the order things happened. */
  private writes: Promise<void> = Promise.resolve();

  private constructor(
    private readonly docPath: string,
    /** Whether a round is under way, and whether it was sent by an earlier editor. */
    private round: "none" | "ours" | "earlier",
  ) {}

  static async open(docPath: string): Promise<ReviewRounds> {
    const rounds = await readRounds(docPath).catch(() => []); // a log we can't read never stops Send
    return new ReviewRounds(docPath, rounds.at(-1)?.event === "sent" ? "earlier" : "none");
  }

  /** Take in the document as it is now, with what is `pending` on the agent. What an
   *  earlier editor sent is not known here, so its round ends once nothing waits at all. */
  look(summary: ThreadSummary[], pending: ThreadSummary[], content: string): Promise<void> {
    const waiting = this.round === "earlier" ? summary.filter((thread) => thread.awaitingAgent) : pending;
    if (this.round === "none" || waiting.length > 0) return this.writes;
    this.round = "none";
    return this.record("answered", summary, 0, content);
  }

  /** Work was handed over; `pending` is everything that waits on the agent now. */
  sent(summary: ThreadSummary[], pending: ThreadSummary[], content: string): Promise<void> {
    this.round = "ours";
    this.sends += 1;
    return this.record("sent", summary, pending.length, content);
  }

  /** The line to draw, with what was just sent in it. */
  async points(summary: ThreadSummary[], content: string): Promise<RoundPoint[]> {
    await this.writes;
    const now = { time: new Date().toISOString(), words: countWords(content), open: summary.map(threadId) };
    return roundPoints(await readRounds(this.docPath), now);
  }

  private record(
    event: RoundEntry["event"],
    summary: ThreadSummary[],
    waiting: number,
    content: string,
  ): Promise<void> {
    const entry = { event, time: new Date().toISOString(), words: countWords(content), open: summary.map(threadId), waiting };
    this.writes = this.writes.then(() => this.write(entry, content)).catch((error) => {
      console.error(`ACM warning: this review round could not be recorded: ${(error as Error).message}`);
    });
    return this.writes;
  }

  /** The latest version, if it holds `content`: the file may have moved on by then. */
  private async versionOf(content: string): Promise<string | null> {
    const version = await currentVersion(this.docPath);
    const recorded = version && (await showVersion(this.docPath, version));
    return recorded?.replace(/^\uFEFF/, "") === content ? version : null;
  }

  private async write(entry: Omit<RoundEntry, "version">, content: string): Promise<void> {
    await recordHistory(this.docPath, entry.event);
    const version = await this.versionOf(content).catch(() => null); // no git: a round without one
    const path = roundLogPath(this.docPath);
    await mkdir(dirname(path), { recursive: true });
    selfIgnoreAcmDir(dirname(dirname(path)));
    const line: RoundEntry = { ...entry, version };
    // A line cut short by a crash is closed first, so it cannot take this one with it.
    const cutShort = existsSync(path) && !/(^|\n)$/.test(await readFile(path, "utf8"));
    await appendFile(path, `${cutShort ? "\n" : ""}${JSON.stringify(line)}\n`, "utf8");
  }
}
