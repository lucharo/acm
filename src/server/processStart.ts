import { readFile } from "node:fs/promises";

/** The start `ps` prints. macOS keeps it from the moment the process began, so a later
 *  change of the clock does not move it. */
export async function startFromPs(pid: number): Promise<string | null> {
  try {
    const ps = Bun.spawn(["ps", "-o", "lstart=", "-p", String(pid)], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      stdout: "pipe",
      stderr: "ignore",
    });
    return (await new Response(ps.stdout).text()).trim() || null;
  } catch {
    return null; // no `ps` here
  }
}

/** Linux counts a start in clock ticks after boot, so the boot is part of it. `ps` works
 *  the date out from the clock there, and small containers have no `ps`. */
async function startFromProc(pid: number): Promise<string | null> {
  try {
    const [stat, boot] = await Promise.all([
      readFile(`/proc/${pid}/stat`, "utf8"),
      readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    ]);
    // The name, in brackets, may hold spaces and brackets; the start is the 20th field after it.
    const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return ticks ? `${boot.trim()} ${ticks}` : null;
  } catch {
    return null;
  }
}

const REMEMBER_MS = 1_000;
let last: { pid: number; at: number; start: Promise<string | null> } | null = null;

/** When process `pid` started, as text to compare: with the number it names one process,
 *  though the number is reused and the clock is changed. Null when it cannot be told.
 *  Remembered for a second: a caller waiting on a lock asks a hundred times a second, and
 *  `ps` is a process of its own. */
export function processStart(pid: number): Promise<string | null> {
  const now = performance.now();
  if (last?.pid !== pid || now - last.at > REMEMBER_MS) {
    last = { pid, at: now, start: process.platform === "linux" ? startFromProc(pid) : startFromPs(pid) };
  }
  return last.start;
}

/** This process's own start, which never changes. */
let own: Promise<string | null> | undefined;
export function ownStart(): Promise<string | null> {
  return (own ??= processStart(process.pid));
}
