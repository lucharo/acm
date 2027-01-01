// ── The ACM that stays running ────────────────────────────────────────────────
// `acm edit` starts one ACM in the background: the home page, and every document opened
// from it. It belongs to no terminal and no agent, so none of them ending closes a page
// someone is writing in. `~/.config/acm/home.json` says where it is; what answers at that
// address is what counts, since a process id can pass to another program.

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { readConfig, updateConfig } from "../server/config";
import { selfCommand } from "./agentListen";

const FILE = "home.json";
/** Set for the process that is to be the ACM in the background. */
export const BACKGROUND = "ACM_BACKGROUND";

export interface Home {
  port: number;
  pid: number;
  version: string;
  /** The folder its images may come from, when it was started with ACM_ASSET_ROOT. */
  assetRoot?: string;
}

const lastHome = () => readConfig<Home | null>(FILE, null);

async function answers(home: Home): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${home.port}/api/session`, { signal: AbortSignal.timeout(3_000) });
    const session = (await response.json()) as { mode?: string; pid?: number };
    return session.mode === "launcher" && session.pid === home.pid;
  } catch {
    return false;
  }
}

export async function runningHome(): Promise<Home | undefined> {
  const home = await lastHome();
  return home && (await answers(home)) ? home : undefined;
}

/** Say that this process is the ACM in the background. False when another already is: two
 *  commands can start one at the same moment. */
export async function becomeHome(here: Omit<Home, "pid">): Promise<boolean> {
  const home = await updateConfig<Home | null>(FILE, null, async (current) =>
    current && (await answers(current)) ? current : { ...here, pid: process.pid },
  );
  return home?.pid === process.pid;
}

/** Start one, at the address the last one had, so a page left open finds it again. */
export async function startHome(assetRoot?: string): Promise<Home> {
  const [command, ...args] = selfCommand();
  const port = (await lastHome())?.port ?? 12000;
  const child = spawn(command, [...args, "edit", "--no-open", "--port", String(port)], {
    cwd: homedir(), // the folder this was run in may go
    detached: true,
    stdio: "ignore",
    env: { ...process.env, [BACKGROUND]: "1", ...(assetRoot && { ACM_ASSET_ROOT: assetRoot }) },
  });
  child.unref();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const home = await runningHome();
    if (home) return home;
    if (child.exitCode) break;
    await Bun.sleep(100);
  }
  throw new Error("ACM did not start in the background; `acm edit --port 12000` runs it here and shows why");
}

export async function stopHome(home: Home): Promise<void> {
  process.kill(home.pid, "SIGTERM");
  const deadline = Date.now() + 10_000;
  while (await answers(home)) {
    if (Date.now() > deadline) throw new Error(`ACM (process ${home.pid}) did not stop`);
    await Bun.sleep(50);
  }
}

/** Whether `version` is a later release than `other`. */
export function isNewer(version: string, other: string): boolean {
  return Bun.semver.order(version, other) > 0;
}

/** Have the ACM in the background open a document, or find the editor that has it. `again`:
 *  the editor it had has gone, and this one goes on from it. */
export async function openInHome(home: Home, path: string, again = false): Promise<{ url: string; port: number; wasOpen: boolean }> {
  const response = await fetch(`http://127.0.0.1:${home.port}/api/launcher/open`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path, create: false, again }),
  });
  const answer = (await response.json()) as { url: string; port: number; wasOpen: boolean; error?: string };
  if (!response.ok) throw new Error(answer.error);
  return { ...answer, url: `http://localhost:${home.port}${answer.url}` };
}

/** For an agent whose editor has gone: the port of the same document in the ACM now running,
 *  which a newer one may just be starting. Undefined when there is none. */
export async function findAgain(path: string, patience = 5_000): Promise<number | undefined> {
  const deadline = Date.now() + patience;
  do {
    await Bun.sleep(250);
    const home = await runningHome();
    if (home) return (await openInHome(home, path, true)).port;
  } while (Date.now() < deadline);
  return undefined;
}
