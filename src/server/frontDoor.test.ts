import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type AcmServer } from "../../server";
import { createFrontDoor, documentId } from "./frontDoor";
import { liveInstances, registerInstance } from "./instances";
import { startLauncherServer, type AcmLauncherServer } from "./launcher";
import { createProject } from "./projects";
import { findAgain } from "../cli/background";
import { recordRecentDocument } from "./recent";

let root: string;
let home: AcmLauncherServer;
let origin: string;
let started: AcmServer[];
let homeFolder: string | undefined; // the image folder the home was given
let own: Map<string, AcmServer>; // what the home page opened itself: it asks for one again and gets the same
const savedConfig = process.env.XDG_CONFIG_HOME;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "acm-door-")));
  process.env.XDG_CONFIG_HOME = join(root, "config");
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist", "index.html"), "the page");
  started = [];
  own = new Map();
  homeFolder = undefined;
  home = startLauncherServer({ cwd: root, port: 0, staticDir: join(root, "dist"), openDocument: async (path, last) => (own.get(path) ?? start(path, true, last ? last.assetRoot : homeFolder)).port });
  origin = `http://127.0.0.1:${home.port}`;
});
afterEach(async () => {
  for (const server of started) server.stop();
  home.stop();
  if (savedConfig === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedConfig;
  for (let tries = 0; ; tries += 1) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (tries === 40) throw error;
      await Bun.sleep(50); // a last history entry was still going in
    }
  }
});

function start(docPath: string, byHome = false, assetRoot?: string): AcmServer {
  const server = startServer({ docPath, assetRoot, port: 0, staticDir: join(root, "dist"), log: () => {} });
  started.push(server);
  if (byHome) own.set(docPath, server);
  return server;
}

/** As when its process ends: every connection is dropped. */
function end(server: AcmServer) {
  server.server.stop(true);
  server.stop();
  own.delete(server.docPath);
}

/** The running-editor list is written just after a server starts. */
async function listed(server: AcmServer) {
  for (let tries = 0; tries < 100; tries += 1) {
    if ((await liveInstances()).some((entry) => entry.port === server.port)) return;
    await Bun.sleep(20);
  }
  throw new Error("the editor was not listed");
}

const write = (name: string, text: string) => {
  writeFileSync(join(root, name), text);
  return join(root, name);
};
const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const open = async (path: string) => origin + (await (await post(`${origin}/api/launcher/open`, { path, create: false })).json()).url;
const read = async (address: string) => (await fetch(`${address}api/doc`)).json();

describe("every document at the home page's address", () => {
  test("two documents are read and written side by side", async () => {
    const [one, two] = [await open(write("one.md", "One.")), await open(write("two.md", "Two."))];

    expect(await (await fetch(one)).text()).toBe("the page");
    const page = await read(one);
    const saved = await fetch(`${one}api/doc`, {
      method: "PUT",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ content: "One, edited.", baseVersion: page.version, serverEpoch: page.serverEpoch, documentPath: page.path }),
    });

    expect(saved.status).toBe(200);
    expect(readFileSync(join(root, "one.md"), "utf8")).toBe("One, edited.");
    expect((await read(two)).content).toBe("Two.");
  });

  test("a page hears of changes, and is let go when its editor ends", async () => {
    const address = await open(write("one.md", "One."));
    const page = new WebSocket(`${address.replace("http", "ws")}ws`);
    const heard = new Promise<string>((resolve) => {
      page.onmessage = (event) => JSON.parse(event.data as string).type === "update" && resolve(JSON.parse(event.data as string).content);
    });
    const closed = new Promise<void>((resolve) => (page.onclose = () => resolve()));
    await new Promise((resolve) => (page.onopen = resolve));

    await post(`${address}api/comment`, { anchor: "One", text: "Hello", author: "Ana", documentPath: join(root, "one.md") });
    expect(await heard).toBe("{==One==}{>>@Ana: Hello<<}.");
    end(started[0]);
    await closed;
  });

  test("an agent that listens there is not cut off while nothing happens", async () => {
    const doc = write("quiet.md", "Nothing yet.\n");
    const editor = start(doc);
    await listed(editor);
    // The same door, where a quiet connection is closed after 1 s instead of Bun's 10.
    const door = createFrontDoor(async () => editor.port);
    const at = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 1, fetch: (req, server) => door.pass(req, server), websocket: door.websocket });
    try {
      const { url } = await door.open(doc);
      const listen = new AbortController();
      const answer = await fetch(`http://127.0.0.1:${at.port}${url}api/agent/events`, { headers: { "x-acm-agent": "1" }, signal: listen.signal });
      const lines = answer.body!.getReader();
      await lines.read(); // the blank first line
      const next = lines.read().then(() => "ended", () => "ended");
      expect(await Promise.race([next, Bun.sleep(8000).then(() => "still open")])).toBe("still open");
      listen.abort();
    } finally {
      at.stop(true);
    }
  }, 20_000);

  test("an editor already open elsewhere is used, and taken over from when it ends", async () => {
    const path = write("one.md", "One.");
    createProject({ name: "P", folder: root });
    const agents = start(path);
    await listed(agents);
    const address = `${origin}/d/${documentId(path)}/`;

    expect((await read(address)).serverEpoch).toBe(agents.serverEpoch);
    expect(started).toHaveLength(1);

    end(agents);
    const after = await read(address); // still listed as running: this process is
    expect([after.content, after.serverEpoch === agents.serverEpoch]).toEqual(["One.", false]);
    expect(started).toHaveLength(2);
  });

  test("images an editor was given a folder for still show after it ends", async () => {
    mkdirSync(join(root, "draft"));
    const path = write("draft/one.md", "![](../plot.png)");
    write("plot.png", "pixels");
    const agents = start(path, false, root);
    await listed(agents);
    const address = `${origin}/d/${documentId(path)}/`;
    const image = async () => (await fetch(`${address}api/asset?path=../plot.png`)).status;

    expect(await image()).toBe(200);
    end(agents);
    expect(await image()).toBe(200);
    expect(started).toHaveLength(2);
  });

  test("and the folder of a later editor, which this page never saw, comes before it", async () => {
    mkdirSync(join(root, "draft"));
    const path = write("draft/one.md", "![](../plot.png)");
    write("plot.png", "pixels");
    const agents = start(path, false, root);
    await listed(agents);
    const image = async () => (await fetch(`${origin}/d/${documentId(path)}/api/asset?path=../plot.png`)).status;
    expect(await image()).toBe(200);
    end(agents);
    await recordRecentDocument(path, new Date(Date.now() + 1000).toISOString()); // one with no folder of its own
    expect(await image()).toBe(403);
  });

  test("an editor with the default folder is taken over with it, and a new one gets this ACM's", async () => {
    mkdirSync(join(root, "draft"));
    write("plot.png", "pixels");
    homeFolder = root;
    const image = async (path: string) => (await fetch(`${origin}/d/${documentId(path)}/api/asset?path=../plot.png`)).status;
    const path = write("draft/one.md", "![](../plot.png)");
    const agents = start(path);
    await listed(agents);
    expect(await image(path)).toBe(403);
    end(agents);
    expect(await image(path)).toBe(403);

    const other = write("draft/two.md", "![](../plot.png)");
    await open(other);
    expect(await image(other)).toBe(200);
  });

  test("an agent that looks for its document by another name leaves it as its pages know it", async () => {
    mkdirSync(join(root, "draft"));
    write("plot.png", "pixels");
    homeFolder = root;
    const path = write("draft/one.md", "![](../plot.png)");
    symlinkSync(path, join(root, "draft", "link.md"));
    await recordRecentDocument(join(root, "draft", "link.md"), "2026-08-06T10:00:00.000Z"); // opened by it once
    const agents = start(path);
    await listed(agents);
    await recordRecentDocument(path);
    const address = `${origin}/d/${documentId(path)}/`;
    await read(address);
    end(agents);

    writeFileSync(join(root, "config", "acm", "home.json"), JSON.stringify({ port: home.port, pid: process.pid, version: "1.0.0" }));
    const port = await findAgain(join(root, "draft", "link.md"));
    expect(port).toBe(own.get(path)?.port);
    expect((await read(address)).path).toBe(path);
    expect((await fetch(`${address}api/asset?path=../plot.png`)).status).toBe(403); // as its editor had it
  });

  test("a long document is saved, and one reached by a link keeps the path its editor used", async () => {
    const path = write("one.md", "One.");
    createProject({ name: "P", folder: join(root, "p") });
    symlinkSync(path, join(root, "p", "link.md"));
    const agents = start(path);
    await listed(agents);
    const address = `${origin}/d/${documentId(join(root, "p", "link.md"))}/`;
    const page = await read(address);
    end(agents);

    const long = "A sentence of the draft. ".repeat(20_000);
    const again = await read(address);
    expect(again.path).toBe(page.path);
    const saved = await fetch(`${address}api/doc`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: long, baseVersion: again.version, serverEpoch: again.serverEpoch, documentPath: page.path }),
    });
    expect(saved.status).toBe(200);
    expect(readFileSync(path, "utf8")).toBe(long);
  });

  test("a document of an ACM from before these addresses is shown at its own port", async () => {
    const path = write("one.md", "One.");
    const old = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ mode: "document", path }) });
    try {
      await registerInstance(old.port!, path);
      const answer = await fetch(`${origin}/d/${documentId(path)}/`, { redirect: "manual" });

      expect([answer.status, answer.headers.get("location")]).toEqual([302, `http://localhost:${old.port}/`]);
    } finally {
      old.stop(true);
    }
  });

  test("an address opens nothing ACM was not given, and no other site can use one", async () => {
    const path = write("private.md", "Private.");
    expect((await fetch(`${origin}/d/${documentId(path)}/`)).status).toBe(404);

    const address = await open(path);
    const foreign = await fetch(`${address}api/doc`, { headers: { origin: "https://example.com" } });
    expect(foreign.status).toBe(403);
  });

  test("an address without its last slash goes to the one with it", async () => {
    const address = await open(write("one.md", "One."));
    expect((await fetch(address.slice(0, -1))).url).toBe(address);
  });
});

test("an address reads as the file's name and tells two files of one name apart", () => {
  expect(documentId("/w/Second draft.md")).toMatch(/^second-draft-[0-9a-f]{8}$/);
  expect(documentId("/w/a/draft.md")).not.toBe(documentId("/w/b/draft.md"));
  expect(documentId("/w/読書.md")).toMatch(/^[0-9a-f]{8}$/);
});
