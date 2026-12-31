import { readFile } from "node:fs/promises";

/** Seconds in the elapsed time `ps` prints, `[[days-]hours:]minutes:seconds`. */
export function elapsedSeconds(text: string): number | null {
  const match = /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/.exec(text);
  if (!match) return null;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

export async function startedAtFromPs(pid: number): Promise<number | null> {
  try {
    const ps = Bun.spawn(["ps", "-o", "etime=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
    const elapsed = elapsedSeconds(await new Response(ps.stdout).text());
    return elapsed === null ? null : Date.now() - elapsed * 1000;
  } catch {
    return null; // no `ps` here
  }
}

/** Linux keeps the start in clock ticks after boot (100 a second for every program).
 *  Small containers have this but no `ps`. */
async function startedAtFromProc(pid: number): Promise<number | null> {
  try {
    const [stat, system] = await Promise.all([readFile(`/proc/${pid}/stat`, "utf8"), readFile("/proc/stat", "utf8")]);
    // The name, in brackets, may hold spaces and brackets; the start is the 20th field after it.
    const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    const boot = Number(/^btime (\d+)$/m.exec(system)?.[1]);
    return Number.isFinite(ticks) && Number.isFinite(boot) ? (boot + ticks / 100) * 1000 : null;
  } catch {
    return null;
  }
}

const REMEMBER_MS = 1_000;
let last: { pid: number; at: number; startedAt: Promise<number | null> } | null = null;

/** When process `pid` started, in epoch milliseconds to within a few seconds, or null when
 *  that cannot be told. Remembered for a second: a caller waiting on a lock asks a hundred
 *  times a second, and `ps` is a process of its own. */
export function processStartedAt(pid: number): Promise<number | null> {
  if (last?.pid !== pid || Date.now() - last.at > REMEMBER_MS) {
    const startedAt = process.platform === "linux" ? startedAtFromProc(pid) : startedAtFromPs(pid);
    last = { pid, at: Date.now(), startedAt };
  }
  return last.startedAt;
}
