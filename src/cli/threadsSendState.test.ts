// ── `acm threads` against a live editor: sent, or still being written ─────────
// The person's half-written comments must not read as the agent's turn. The sent
// state lives in the open editor's memory, so the CLI asks it (GET /api/agent) and
// marks what has not been sent `[not sent yet]`. With no editor open, the file is
// the whole truth and everything waiting is `[your turn]`, as before.

import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startServer, type AcmServer } from "../../server";

setDefaultTimeout(30_000); // each test boots a server and spawns the CLI

const CLI = resolve(import.meta.dir, "../../cli.ts");
const J = { "content-type": "application/json" };
const DOC = "# Title\n\nThe conference hall was beaming full of people. It was loud.\n";
const live: AcmServer[] = [];
let prevXdg: string | undefined;
let xdg: string;

beforeAll(() => {
  prevXdg = process.env.XDG_CONFIG_HOME;
  xdg = mkdtempSync(join(tmpdir(), "acm-sendstate-xdg-"));
  process.env.XDG_CONFIG_HOME = xdg;
  mkdirSync(join(xdg, "acm"), { recursive: true });
  writeFileSync(join(xdg, "acm", "settings.json"), JSON.stringify({ settings: { author: "Luis" } }));
});
afterAll(() => {
  if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = prevXdg;
});
afterEach(() => {
  while (live.length) live.pop()!.stop();
});

async function boot() {
  const docPath = join(mkdtempSync(join(tmpdir(), "acm-sendstate-doc-")), "doc.md");
  await Bun.write(docPath, DOC);
  const srv = startServer({ docPath, port: 0, staticDir: "./dist" });
  live.push(srv);
  const base = `http://127.0.0.1:${srv.server.port}`;
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(`${base}/api/doc`)).ok) break;
    } catch {
      /* not up yet */
    }
    await Bun.sleep(10);
  }
  // The server registers itself in the background; the CLI resolves the editor
  // through that registry, so wait for it rather than racing it.
  const port = String(srv.server.port);
  for (let i = 0; i < 200; i++) {
    try {
      if ((JSON.parse(readFileSync(join(xdg, "acm", "instances.json"), "utf8")) as Record<string, unknown>)[port]) break;
    } catch {
      /* not written yet */
    }
    await Bun.sleep(20);
  }
  const comment = (text: string, anchor: string) =>
    fetch(`${base}/api/comment`, {
      method: "POST",
      headers: J,
      body: JSON.stringify({ documentPath: docPath, author: "Luis", text, anchor }),
    });
  const send = () =>
    fetch(`${base}/api/agent/wake`, { method: "POST", headers: J, body: JSON.stringify({ documentPath: docPath }) });
  return { base, docPath, comment, send, stop: () => srv.stop() };
}

/** Run the CLI out of process (the editors live in this one, so never spawnSync). */
const threads = (docPath: string, args: string[] = []) => acm("threads", docPath, args);
async function acm(verb: string, docPath: string, args: string[] = []) {
  const env: Record<string, string | undefined> = { ...process.env, XDG_CONFIG_HOME: xdg };
  delete env.ACM_AUTHOR;
  delete env.ACM_DOC;
  const p = Bun.spawn(["bun", CLI, verb, "--doc", docPath, ...args], {
    cwd: resolve(import.meta.dir, "../.."),
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 25_000,
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { out, err, code };
}

test("a comment the person has not sent is [not sent yet], never [your turn]", async () => {
  const { docPath, comment } = await boot();
  expect((await comment("Too wordy?", "conference hall")).status).toBe(200);

  const listed = await threads(docPath);

  expect(listed.code).toBe(0);
  expect(listed.out).toContain("[not sent yet]");
  expect(listed.out).not.toContain("[your turn]");
  expect(listed.out.trim().split("\n").at(-1)).toBe("1 threads, 1 unseen, 0 your turn, 1 not sent yet");
});

test("an unsent edit request is held back too, and --json says awaitingSend", async () => {
  const { docPath, comment } = await boot();
  await comment("please suggest an edit", "It was loud");

  const listed = await threads(docPath);
  expect(listed.out).toContain("[edit requested] [not sent yet]");

  const json = JSON.parse((await threads(docPath, ["--json"])).out) as {
    awaitingAgent: boolean;
    awaitingSend?: boolean;
  }[];
  expect(json.map((t) => [t.awaitingAgent, t.awaitingSend ?? false])).toEqual([[false, true]]);
});

test("after Send, the same threads are the agent's turn", async () => {
  const { docPath, comment, send } = await boot();
  await comment("Too wordy?", "conference hall");
  await comment("please suggest an edit", "It was loud");
  expect(await (await send()).json()).toEqual({ listening: 0, sent: { comments: 1, editRequests: 1 } });

  const listed = await threads(docPath);

  expect(listed.out).not.toContain("[not sent yet]");
  expect(listed.out.trim().split("\n").at(-1)).toBe("2 threads, 2 unseen, 2 your turn");
});

test("--your-turn lists only what was sent, in text and in --json", async () => {
  const { docPath, comment, send } = await boot();
  await comment("Too wordy?", "conference hall");
  await send();
  await comment("Still thinking about this", "It was loud");

  const listed = await threads(docPath, ["--your-turn"]);
  const json = JSON.parse((await threads(docPath, ["--your-turn", "--json"])).out) as { comments: unknown }[];

  expect(listed.out).toContain("Too wordy?");
  expect(listed.out).not.toContain("Still thinking");
  expect(listed.out.trim().split("\n").at(-1)).toBe("2 threads, 2 unseen, 1 your turn, 1 not sent yet");
  expect(json.map((t) => t.comments)).toEqual([[{ author: "Luis", body: "Too wordy?" }]]);
});

test.each([
  ["an error", () => new Response("boom", { status: 500 })],
  ["a cut-off answer", () => new Response('{"listening":1,"sentK')],
])("an editor that is there but gives %s holds everything back (roborev round 1)", async (_, answer) => {
  // An editor alive enough to answer /api/doc but erroring on /api/agent: its sent
  // state is unknown, and unknown must never read as the agent's turn.
  const { docPath, comment, send, stop } = await boot();
  await comment("Too wordy?", "conference hall");
  await send(); // really sent — but the listing cannot learn that
  stop();
  const stand = Bun.serve({
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === "/api/doc"
        ? Response.json({ path: docPath })
        : answer(),
  });
  const registry = join(xdg, "acm", "instances.json");
  writeFileSync(
    registry,
    JSON.stringify({
      [String(stand.port)]: {
        port: stand.port,
        doc: docPath,
        pid: process.pid,
        startedAt: new Date().toISOString(),
      },
    }),
  );

  const listed = await threads(docPath);
  stand.stop(true);
  writeFileSync(registry, "{}");

  expect(listed.out).toContain("[not sent yet]");
  expect(listed.out).not.toContain("[your turn]");
  expect(listed.err).toContain("did not answer what has been sent to the agent");
});

test("with no editor open the file is the whole truth: everything waiting is [your turn]", async () => {
  const { docPath, comment, stop } = await boot();
  await comment("Too wordy?", "conference hall");
  stop();
  // The registry entry dies with the process it names; this one shares ours, so the
  // CLI probes the port instead and finds nothing listening.

  const listed = await threads(docPath);

  expect(listed.out).toContain("[your turn]");
  expect(listed.out).not.toContain("[not sent yet]");
  expect(listed.out.trim().split("\n").at(-1)).toBe("1 threads, 1 unseen, 1 your turn");
});

test("acm status tells the open page what the agent is doing, and when it is the person's turn (#119)", async () => {
  const { base, docPath, comment, send } = await boot();
  const progress = async () => ((await (await fetch(`${base}/api/agent`)).json()) as { progress: unknown }).progress;
  expect(await progress()).toBeNull();
  await comment("Too wordy?", "conference hall");
  await send();
  expect(await progress()).toMatchObject({ state: "working", sent: 1, answered: 0, by: null });

  const working = await acm("status", docPath, ["working", "redrawing  the charts"]);
  expect([working.code, working.out.trim()]).toEqual([0, "the page says you are working: redrawing the charts"]);
  expect(await progress()).toMatchObject({ state: "working", sent: 1, by: "claude", note: "redrawing the charts" });

  expect((await acm("status", docPath, ["ready"])).code).toBe(0);
  expect(await progress()).toMatchObject({ state: "ready", sent: 1, answered: 0, note: null });
  expect((await acm("status", docPath, ["busy"])).code).toBe(1);
});

test("acm status with no editor open says so and is no failure", async () => {
  const { docPath, stop } = await boot();
  stop();
  const said = await acm("status", docPath, ["ready"]);
  expect([said.code, said.out]).toEqual([0, ""]);
  expect(said.err).toContain("no local editor is open");
});

test("a page cannot speak for the agent: the status route takes only the CLI", async () => {
  const { base, docPath } = await boot();
  const res = await fetch(`${base}/api/agent/status`, { method: "POST", headers: J, body: JSON.stringify({ documentPath: docPath, state: "ready" }) });
  expect(res.status).toBe(403);
});
