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
import { currentVersion, recordHistory, selfIgnoreAcmDir, showVersion } from "./history";

export interface RoundEntry {
  /** `sent`: work was handed to the agent. `answered`: none of it waits any more. */
  event: "sent" | "answered";
  time: string;
  /** Words in the document, without its comments. */
  words: number;
  /** Every open thread as `<its first comment>.<the text it is on>`, both hashed. The first
   *  half is the thread: the second only tells apart threads that start with the same words,
   *  as every "please suggest an edit" does, and changes when that text is edited. */
  open: string[];
  /** Those handed over that still wait on the agent. */
  waiting: string[];
  /** The version in `acm history`; null without git, or when the next change came too soon. */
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

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);

function threadId(thread: ThreadSummary): string {
  const [first] = JSON.parse(thread.contentKey) as unknown[];
  return `${hash(first)}.${hash(thread.anchor)}`;
}
const threadHalf = (id: string) => id.slice(0, id.indexOf("."));
const textHalf = (id: string) => id.slice(id.indexOf(".") + 1);

interface Tracked {
  id: string;
  /** Handed over, and still the agent's turn. */
  waiting: boolean;
}

/** The threads of `summary`, each carrying on from the one of `before` it is, one to one.
 *  The same words on the same text come first; then a thread whose text was edited, then
 *  one whose first comment was. Looks follow every write, so little differs between two. */
function track(before: readonly Tracked[], summary: readonly ThreadSummary[]): Tracked[] {
  const ids = summary.map(threadId);
  const from: (Tracked | undefined)[] = ids.map(() => undefined);
  const left = [...before];
  for (const part of [(id: string) => id, threadHalf, textHalf]) {
    ids.forEach((id, i) => {
      if (from[i]) return;
      const index = left.findIndex((thread) => part(thread.id) === part(id));
      if (index >= 0) [from[i]] = left.splice(index, 1);
    });
  }
  return summary.map((thread, i) => ({ id: ids[i], waiting: !!from[i]?.waiting && thread.awaitingAgent }));
}

export class ReviewRounds {
  /** Lines are written in the order things happened. */
  private writes: Promise<void> = Promise.resolve();

  private constructor(
    private readonly docPath: string,
    private threads: Tracked[],
  ) {}

  /** Carries on the round the last editor left open, so an answer that came while no
   *  editor ran still ends it at the next `look`. */
  static async open(docPath: string): Promise<ReviewRounds> {
    const rounds = await readRounds(docPath).catch(() => []); // a log we can't read never stops Send
    const waiting = [...(rounds.at(-1)?.waiting ?? [])];
    const threads = (rounds.at(-1)?.open ?? []).map((id) => {
      const index = waiting.indexOf(id);
      if (index >= 0) waiting.splice(index, 1);
      return { id, waiting: index >= 0 };
    });
    return new ReviewRounds(docPath, threads);
  }

  /** Take in the document as it is now: a round ends once nothing sent waits. */
  look(summary: ThreadSummary[], content: string): Promise<void> {
    const underWay = this.waiting().length > 0;
    this.threads = track(this.threads, summary);
    return underWay && this.waiting().length === 0 ? this.record("answered", content) : this.writes;
  }

  /** `handedOver`, of `summary`, is everything the agent has been given and not answered. */
  sent(summary: ThreadSummary[], handedOver: ThreadSummary[], content: string): Promise<void> {
    void this.look(summary, content); // an answer to the last round may be in it too
    const now = new Set(handedOver.map((thread) => thread.id));
    this.threads = this.threads.map(({ id, waiting }, i) => ({ id, waiting: waiting || now.has(summary[i].id) }));
    return this.record("sent", content);
  }

  private waiting(): string[] {
    return this.threads.filter((thread) => thread.waiting).map((thread) => thread.id);
  }

  private record(event: RoundEntry["event"], content: string): Promise<void> {
    const entry = {
      event,
      time: new Date().toISOString(),
      words: countWords(content),
      open: this.threads.map((thread) => thread.id),
      waiting: this.waiting(),
    };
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
