// ── acm edit <file.md> --notify | --wait (#31) ────────────────────────────────
// An agent listens to the editor for work the person hands it. Stdout carries only
// wake lines, so a line-watcher (Claude Code's Monitor tool) wakes the agent on each;
// everything else goes to stderr. When an editor is already open on the document,
// the CLI attaches to it (GET /api/agent/events) instead of starting a second one,
// so the clicks in the page the person is using reach the agent. An agent that runs
// plain `acm edit <file.md>` gets --notify by default (listensByDefault in invocation.ts).

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { liveInstances, probeInstanceState, type InstanceEntry } from "../server/instances";

/** The name an agent comments under when no --author is given. */
export function agentAuthor(): string {
  return process.env.ACM_AUTHOR ?? "claude";
}

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

/** The live editor serving `docPath`, if any (never the review-preferences one).
 *  A running `acm serve` on it is returned unprobed (it may listen off loopback),
 *  marked `proxied`, so the caller refuses rather than attaching or starting a
 *  second writer. */
export async function findEditorFor(docPath: string): Promise<InstanceEntry | undefined> {
  for (const entry of await liveInstances()) {
    if (entry.auxiliary || !samePath(entry.doc, docPath)) continue;
    if (entry.proxied) return entry;
    if ((await probeInstanceState(entry)) === "live") return entry;
  }
  return undefined;
}

/** A running `acm serve` that owns `docPath`, if any: local editors and verbs
 *  refuse its document rather than write past its identity gate. */
export async function servedOwnerOf(docPath: string): Promise<InstanceEntry | undefined> {
  return (await liveInstances()).find((entry) => entry.proxied && samePath(entry.doc, docPath));
}

/** The refusal for a local command on a document `acm serve` owns. */
export function servedDocumentMessage(command: string, docPath: string, port: number): string {
  return (
    `${command}: ${docPath} is being served by \`acm serve\` (port ${port}) behind an identity-aware ` +
    `proxy, so it takes writes from signed-in people only. Comment in the browser, or stop acm serve ` +
    `first. Nothing written. (If acm serve is no longer running, remove its :${port} entry from ` +
    `~/.config/acm/instances.json.)`
  );
}

/** Print the editor's wake lines to stdout. `once` (--wait) returns 0 after the
 *  first answer; otherwise it streams until the editor goes away. `findAgain` then says
 *  where the document is served now, if it still is. A stream that ends without work
 *  prints an `acm: closed` line, so a watcher is never left silent, and returns 1. */
export async function listenToEditor(
  port: number,
  once: boolean,
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  findAgain: () => Promise<number | undefined> = async () => undefined,
): Promise<number> {
  for (let at: number | undefined = port; at !== undefined; at = await findAgain().catch(() => undefined)) {
    port = at;
    const heard = await streamWakeLines(port, once, write);
    if (heard === "too old") {
      write(`acm: closed the editor at http://localhost:${port} is older than this acm and has no agent events; restart it with acm edit`);
      return 1;
    }
    if (once && heard > 0) return 0;
  }
  write(`acm: closed the editor at http://localhost:${port} stopped; run acm edit again to keep listening`);
  return 1;
}

/** One connection to an editor, until it ends: how many lines it gave. */
async function streamWakeLines(port: number, once: boolean, write: (line: string) => void): Promise<number | "too old"> {
  const url = `http://127.0.0.1:${port}/api/agent/events${once ? "?wait=1" : ""}`;
  let printed = 0;
  try {
    // A listener waits hours: the editor sends a blank line every 30 s, so fetch's
    // own idle timeout (about 5 minutes in Bun) never reads a quiet stream as dead.
    const res = await fetch(url, { headers: { "X-ACM-Agent": "1", "X-ACM-Agent-Name": encodeURIComponent(agentAuthor()) } });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    // An editor from before #31 answers this path with the page's HTML.
    if (!res.headers.get("content-type")?.startsWith("text/plain")) return "too old";
    const decoder = new TextDecoder();
    let buffer = "";
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line) {
          write(line);
          printed += 1;
        }
        newline = buffer.indexOf("\n");
      }
    }
  } catch {
    // the editor went away mid-stream: the caller says so
  }
  return printed;
}

/** The argv that re-runs this CLI: the compiled binary alone, or bun plus cli.ts. */
export function selfCommand(): string[] {
  const script = process.argv[1] ?? "";
  const compiled = script.startsWith("/$bunfs/") || script.includes("~BUN");
  return compiled ? [process.execPath] : [process.execPath, script];
}

/** Start a detached editor on `docPath` that outlives this process (--wait with no
 *  editor open), then wait for it to register. Its stdout goes nowhere, so it never
 *  listens itself (--no-notify), even though it inherits the agent's environment:
 *  otherwise the page would say an agent listens after the --wait has exited. */
export async function startDetachedEditor(docPath: string, editArgs: string[]): Promise<InstanceEntry> {
  const [command, ...prefix] = selfCommand();
  const child = spawn(command, [...prefix, "edit", docPath, "--no-notify", ...editArgs], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const entry = (await liveInstances()).find((e) => e.pid === child.pid && samePath(e.doc, docPath));
    if (entry && (await probeInstanceState(entry)) === "live") return entry;
    if (child.exitCode !== null) break;
    await Bun.sleep(100);
  }
  throw new Error("the editor did not start; run acm edit <file.md> to see why");
}
