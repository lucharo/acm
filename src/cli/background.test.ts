// The ACM that `acm edit` leaves running, driven as the real CLI: one process holds every
// document, and it outlives the commands and agents that come to it.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listenToEditor } from "./agentListen";
import { personEnv } from "./testEnv";

const cli = resolve(import.meta.dir, "../../cli.ts");
setDefaultTimeout(40_000);

const open: { close(): Promise<void> }[] = [];

function workspace() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "acm-background-")));
  const record = join(home, ".config", "acm", "home.json");
  mkdirSync(join(home, ".config", "acm"), { recursive: true });
  writeFileSync(record, JSON.stringify({ port: 0, pid: 0, version: "0.0.0" })); // any free port
  writeFileSync(join(home, "essay.md"), "The hall was full.\n");
  writeFileSync(join(home, "notes.md"), "Remember the hall.\n");
  const env = { ...personEnv(process.env), HOME: home, CLAUDE_CONFIG_DIR: "", XDG_CONFIG_HOME: join(home, ".config"), ACM_ALLOWED_HOSTS: "" };
  const start = (args: string[], extra: Record<string, string> = {}) =>
    Bun.spawn([process.execPath, cli, ...args], { cwd: home, env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
  const ws = {
    path: (name: string) => join(home, name),
    record: () => JSON.parse(readFileSync(record, "utf8")) as { port: number; pid: number; version: string; assetRoot?: string },
    rewrite: (change: object) => writeFileSync(record, JSON.stringify({ ...ws.record(), ...change })),
    start,
    /** Run a command to its end: what it printed. */
    async run(...args: string[]) {
      return ws.runWith({}, ...args);
    },
    async runWith(extra: Record<string, string>, ...args: string[]) {
      const proc = start(args, extra);
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      return stdout;
    },
    async close() {
      await ws.run("stop");
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
  open.push(ws);
  return ws;
}

afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

const address = (printed: string) => printed.match(/ACM (?:ready|launcher) → (\S+)/)![1];

/** The address a command that keeps running prints. */
async function readyAddress(output: ReadableStream<Uint8Array>): Promise<string> {
  const reader = output.getReader();
  let printed = "";
  while (!/ACM (ready|launcher) → \S+\n/.test(printed)) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`it ended without an address: ${printed}`);
    printed += new TextDecoder().decode(value);
  }
  return address(printed);
}

const session = async (url: string) => (await (await fetch(new URL("api/session", `${url.replace(/\/?$/, "/")}`))).json()) as { mode: string; path?: string };
const answers = (url: string) => fetch(url).then(() => true, () => false);

async function eventually<T>(what: () => Promise<T> | T, wanted: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await what();
    if (wanted(value) || Date.now() > deadline) return value;
    await Bun.sleep(50);
  }
}

describe("the ACM in the background", () => {
  test("stays after the command ends, and every later command opens in it", async () => {
    const ws = workspace();
    const home = address(await ws.run("edit", "--no-open"));
    const { pid } = ws.record();

    const essay = address(await ws.run("edit", "essay.md", "--no-open"));
    const notes = address(await ws.run("edit", "notes.md", "--no-open"));

    expect(address(await ws.run("edit", "--no-open"))).toBe(home);
    expect([essay, notes].every((url) => url.startsWith(`${home}/d/`))).toBe(true);
    expect([(await session(essay)).path, (await session(notes)).path]).toEqual([ws.path("essay.md"), ws.path("notes.md")]);
    expect(ws.record().pid).toBe(pid);
  });

  test("two started at the same moment leave one", async () => {
    const ws = workspace();
    const printed = await Promise.all([ws.run("edit", "--no-open"), ws.run("edit", "--no-open")]);

    expect(address(printed[0])).toBe(address(printed[1]));
  });

  test("acm stop ends it, and the next one has the same address", async () => {
    const ws = workspace();
    const home = address(await ws.run("edit", "--no-open"));

    expect(await ws.run("stop")).toStartWith("Stopped ACM.");
    expect(await answers(home)).toBe(false);
    expect(await ws.run("stop")).toBe("ACM is not running in the background.\n");
    expect(address(await ws.run("edit", "--no-open"))).toBe(home);
  });

  test("a newer release takes the place of an older one; an older one joins", async () => {
    const ws = workspace();
    await ws.runWith({ ACM_ASSET_ROOT: "." }, "edit", "--no-open");
    const { pid, version, assetRoot } = ws.record();

    ws.rewrite({ version: "999.0.0" });
    await ws.run("edit", "--no-open");
    expect(ws.record().pid).toBe(pid);

    ws.rewrite({ version: "0.0.1" });
    expect(await ws.run("edit", "--no-open")).toContain("Replacing the running ACM 0.0.1");
    expect(ws.record().pid).not.toBe(pid);
    expect(ws.record()).toMatchObject({ version, assetRoot });
  });

  test("a page left open finds its document in the next one, however many were opened since", async () => {
    const ws = workspace();
    const home = address(await ws.run("edit", "--no-open"));
    const first = address(await ws.run("edit", "essay.md", "--no-open"));
    for (let n = 0; n < 21; n += 1) {
      writeFileSync(ws.path(`${n}.md`), "");
      const opened = await fetch(`${home}/api/launcher/open`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: ws.path(`${n}.md`), create: false }),
      });
      expect(opened.status).toBe(200);
    }
    await ws.run("stop");
    await ws.run("edit", "--no-open");

    expect((await session(first)).path).toBe(ws.path("essay.md"));
  });

  test("a page that reached a document by another name finds it under the same path in the next one", async () => {
    const ws = workspace();
    symlinkSync(ws.path("essay.md"), ws.path("link.md"));
    await ws.run("edit", "--no-open");
    await ws.run("edit", "essay.md", "--no-open");
    const link = address(await ws.run("edit", "link.md", "--no-open"));
    const { path } = await session(link);
    await ws.run("stop");
    await ws.run("edit", "--no-open");

    expect((await session(link)).path).toBe(path);
  });

  test("a relative image folder is the one it was started from", async () => {
    const ws = workspace();
    const home = address(await ws.runWith({ ACM_ASSET_ROOT: "." }, "edit", "--no-open"));

    expect(address(await ws.runWith({ ACM_ASSET_ROOT: ws.path("") }, "edit", "essay.md", "--no-open"))).toStartWith(`${home}/d/`);
  });

  test("one that names no folder joins an ACM that was started with one", async () => {
    const ws = workspace();
    const home = address(await ws.runWith({ ACM_ASSET_ROOT: tmpdir() }, "edit", "--no-open"));

    expect(address(await ws.run("edit", "essay.md", "--no-open"))).toStartWith(`${home}/d/`);
  });

  test("a document that needs another folder for its images gets an editor of its own", async () => {
    const ws = workspace();
    const home = address(await ws.run("edit", "--no-open"));
    const own = ws.start(["edit", "essay.md", "--no-open"], { ACM_ASSET_ROOT: tmpdir() });
    try {
      expect(await readyAddress(own.stdout)).not.toStartWith(home);
    } finally {
      own.kill();
      await own.exited;
    }
  });

  test("so does a home page that is asked for with another folder", async () => {
    const ws = workspace();
    const home = address(await ws.run("edit", "--no-open"));
    const own = ws.start(["edit", "--no-open"], { ACM_ASSET_ROOT: tmpdir() });
    try {
      expect(await readyAddress(own.stdout)).not.toStartWith(home);
    } finally {
      own.kill();
      await own.exited;
    }
    expect(ws.record().assetRoot).toBeUndefined();
  });

  /** The image folder each running editor was given. */
  function folders(ws: ReturnType<typeof workspace>) {
    const editors = JSON.parse(readFileSync(ws.path(".config/acm/instances.json"), "utf8")) as Record<string, { assetRoot?: string }>;
    return Object.values(editors).map((entry) => entry.assetRoot);
  }

  test("a document only an agent has open keeps its image folder when its editor ends", async () => {
    const ws = workspace();
    await ws.run("edit", "--no-open");
    const own = ws.start(["edit", "essay.md", "--no-open", "--port", "0", "--asset-root", tmpdir()]);
    await readyAddress(own.stdout);
    await ws.run("edit", "essay.md", "--no-open");
    own.kill();
    await own.exited;
    await ws.run("edit", "essay.md", "--no-open");

    expect(folders(ws)).toEqual([resolve(tmpdir())]);
  });

  test("a document keeps the image folder its editor was given, in the next one too", async () => {
    const ws = workspace();
    const home = address(await ws.run("edit", "--no-open"));
    const own = ws.start(["edit", "essay.md", "--no-open", "--port", "0", "--asset-root", tmpdir()]);
    await readyAddress(own.stdout);
    const page = address(await ws.run("edit", "essay.md", "--no-open"));
    expect(page).toStartWith(home);
    await session(page);
    own.kill();
    await own.exited;
    await session(page); // the home page has it now
    await ws.run("stop");
    await ws.run("edit", "--no-open");
    await session(page);
    expect(folders(ws)).toEqual([resolve(tmpdir())]);

    await ws.run("stop");
    await ws.run("edit", "--no-open");
    await ws.run("edit", "essay.md", "--no-open"); // an agent's, before the page is back
    expect(folders(ws)).toEqual([resolve(tmpdir())]);
  });

  test("also when that editor ended before this ACM knew of it", async () => {
    const ws = workspace();
    const own = ws.start(["edit", "essay.md", "--no-open", "--port", "0", "--asset-root", tmpdir()]);
    await readyAddress(own.stdout);
    await Bun.sleep(300); // the list of recent documents is written just after
    own.kill();
    await own.exited;
    await ws.run("edit", "--no-open");
    await ws.run("edit", "essay.md", "--no-open");

    expect(folders(ws)).toEqual([resolve(tmpdir())]);
  });

  test("--port runs a separate one, and leaves it alone", async () => {
    const ws = workspace();
    const home = address(await ws.run("edit", "--no-open"));
    const own = ws.start(["edit", "essay.md", "--no-open", "--port", "0"]);
    try {
      const url = await readyAddress(own.stdout);
      expect(url).not.toStartWith(home);
      expect((await session(url)).path).toBe(ws.path("essay.md"));
    } finally {
      own.kill();
      await own.exited;
    }
    expect(await answers(home)).toBe(true);
  });

  test("an agent listens to its document there; the page stays when the agent ends", async () => {
    const ws = workspace();
    await ws.run("edit", "--no-open");
    const agent = ws.start(["edit", "essay.md", "--no-open"], { CLAUDECODE: "1" });
    const page = await readyAddress(agent.stderr);
    const listening = async () => ((await (await fetch(`${page}api/agent`)).json()) as { listening: number }).listening;

    expect(await eventually(listening, (count) => count === 1)).toBe(1);
    agent.kill();
    await agent.exited;
    expect(await eventually(listening, (count) => count === 0)).toBe(0);
    expect((await session(page)).path).toBe(ws.path("essay.md"));
  });
});

test("a listener whose editor has gone carries on with the one that took its place", async () => {
  const says = (line: string) =>
    Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(line, { headers: { "Content-Type": "text/plain" } }) });
  const [first, second] = [says("acm: first\n"), says("acm: second\n")];
  const last = second.port;
  const next = [last, undefined];
  const lines: string[] = [];
  try {
    expect(await listenToEditor(first.port!, false, (line) => lines.push(line), async () => next.shift())).toBe(1);
  } finally {
    first.stop(true);
    second.stop(true);
  }
  expect(lines).toEqual([
    "acm: first",
    "acm: second",
    `acm: closed the editor at http://localhost:${last} stopped; run acm edit again to keep listening`,
  ]);
});
