import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { startLauncherServer, type AcmLauncherServer } from "./launcher";
import { readConfig, SETTINGS_FILE, writeConfig } from "./config";
import { registerInstance } from "./instances";
import { recordRecentDocument } from "./recent";

const live: AcmLauncherServer[] = [];
const scratch: string[] = [];
let previousXdg: string | undefined;

beforeAll(() => {
  previousXdg = process.env.XDG_CONFIG_HOME;
});

afterAll(() => {
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
});

afterEach(() => {
  while (live.length) live.pop()!.stop();
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

function temp() {
  const path = mkdtempSync(join(tmpdir(), "acm-launcher-"));
  scratch.push(path);
  process.env.XDG_CONFIG_HOME = join(path, ".config");
  return path;
}

function boot(cwd: string, opened: Array<{ path: string; created: boolean }> = []) {
  const launcher = startLauncherServer({
    cwd,
    port: 0,
    staticDir: "./dist",
    activateDocument: async (path, created) => {
      opened.push({ path, created });
      return { url: "http://localhost:54321" };
    },
  });
  live.push(launcher);
  return `http://127.0.0.1:${launcher.port}`;
}

describe("document launcher server", () => {
  test("cold session exposes the launch folder and existing recent documents", async () => {
    const cwd = temp();
    const recentPath = join(cwd, "recent.md");
    writeFileSync(recentPath, "recent\n");
    await recordRecentDocument(recentPath, "2026-08-06T12:00:00.000Z");
    const url = boot(cwd);

    const response = await fetch(`${url}/api/session`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      mode: "launcher",
      cwd,
      recent: [{ path: recentPath, name: "recent.md", openedAt: "2026-08-06T12:00:00.000Z" }],
    });
  });

  test("New creates only the confirmed path and activates it", async () => {
    const cwd = temp();
    const opened: Array<{ path: string; created: boolean }> = [];
    const url = boot(cwd, opened);

    const response = await fetch(`${url}/api/launcher/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "named.md", create: true }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      url: "http://localhost:54321",
      path: join(cwd, "named.md"),
      created: true,
    });
    expect(await Bun.file(join(cwd, "named.md")).text()).toBe("");
    expect(opened).toEqual([{ path: join(cwd, "named.md"), created: true }]);
  });

  test("Open requires an existing file and creates nothing on failure", async () => {
    const cwd = temp();
    const opened: Array<{ path: string; created: boolean }> = [];
    const url = boot(cwd, opened);

    const response = await fetch(`${url}/api/launcher/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "missing.md", create: false }),
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Document not found. Use New to create it." });
    expect(await Bun.file(join(cwd, "missing.md")).exists()).toBe(false);
    expect(opened).toEqual([]);
  });

  test("serves and updates the same global settings used by document editors", async () => {
    const cwd = temp();
    await writeConfig(SETTINGS_FILE, {
      settings: { theme: "dark" },
      seenByDocument: { "/docs/first.md": ["keep"] },
    });
    const url = boot(cwd);

    expect(await (await fetch(`${url}/api/settings`)).json()).toEqual({
      settings: { theme: "dark" },
      seenByDocument: { "/docs/first.md": ["keep"] },
    });

    const response = await fetch(`${url}/api/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        settings: { theme: "light" },
        seenByDocument: { "/docs/second.md": ["second"] },
      }),
    });

    expect(response.status).toBe(200);
    expect(await readConfig(SETTINGS_FILE, {})).toEqual({
      settings: { theme: "light" },
      seenByDocument: {
        "/docs/first.md": ["keep"],
        "/docs/second.md": ["second"],
      },
    });
  });

  test("separate ACM processes preserve concurrent per-document settings patches", async () => {
    const cwd = temp();
    const first = boot(cwd);
    const second = boot(cwd);

    const responses = await Promise.all([
      fetch(`${first}/api/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ seenByDocument: { "/docs/first.md": ["first"] } }),
      }),
      fetch(`${second}/api/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ seenByDocument: { "/docs/second.md": ["second"] } }),
      }),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(await readConfig(SETTINGS_FILE, {})).toEqual({
      seenByDocument: {
        "/docs/first.md": ["first"],
        "/docs/second.md": ["second"],
      },
    });
  });

  test("host and origin checks protect launcher filesystem actions", async () => {
    const cwd = temp();
    const url = boot(cwd);
    const response = await fetch(`${url}/api/launcher/open`, {
      method: "POST",
      headers: {
        Host: "localhost:1234",
        Origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ path: "drive-by.md", create: true }),
    });

    expect(response.status).toBe(403);
    expect(await Bun.file(join(cwd, "drive-by.md")).exists()).toBe(false);
  });

  test("stays up after opening a document, so another can follow", async () => {
    const cwd = temp();
    const opened: Array<{ path: string; created: boolean }> = [];
    const url = boot(cwd, opened);

    const statuses = [];
    for (const path of ["one.md", "two.md"]) statuses.push((await post(`${url}/api/launcher/open`, { path, create: true })).status);

    expect(statuses).toEqual([200, 200]);
    expect(opened.map(({ path }) => path)).toEqual([join(cwd, "one.md"), join(cwd, "two.md")]);
    expect((await fetch(`${url}/api/session`)).status).toBe(200);
  });

  test("two requests at once for one document open it once", async () => {
    const cwd = temp();
    let opened = 0;
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    const launcher = startLauncherServer({
      cwd,
      port: 0,
      activateDocument: async () => {
        opened += 1;
        await held;
        return { url: "http://localhost:54321" };
      },
    });
    live.push(launcher);
    const ask = () => post(`http://127.0.0.1:${launcher.port}/api/launcher/open`, { path: "one.md", create: true });

    const both = [ask(), ask()];
    const refused = await Promise.race(both); // the one that did not get in answers while the other is held
    finish();
    expect(refused.status).toBe(409);
    expect((await Promise.all(both)).map((response) => response.status).sort()).toEqual([200, 409]);
    expect(opened).toBe(1);
  });

  test("reads ~ in a pasted path as the home folder", async () => {
    const response = await post(`${boot(temp())}/api/launcher/open`, { path: "~/no-such-folder-acm/draft.md", create: false });

    // Not found where it was asked for, rather than under the launch folder.
    expect(response.status).toBe(404);
    const created = await post(`${boot(temp())}/api/projects`, { name: "P", folder: "~/.." });
    expect((await created.json()).folder).toBe(realpathSync(join(homedir(), "..")));
  });
});

const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const home = async (url: string) => (await fetch(`${url}/api/home`)).json();

describe("projects on the home page", () => {
  test("a project made on the page is listed with the start of each document", async () => {
    const cwd = realpathSync(temp());
    const url = boot(cwd);
    expect(await home(url)).toEqual({ shelves: [], loose: [] });

    const created = await post(`${url}/api/projects`, { name: "Paper", about: "On reading", folder: "paper" });
    expect(await created.json()).toEqual({ id: 1, name: "Paper", about: "On reading", folder: join(cwd, "paper") });
    writeFileSync(join(cwd, "paper", "draft.md"), "# Draft\n\nOne {--two--}{++three++}.\n");
    mkdirSync(join(cwd, "paper", "notes"));
    writeFileSync(join(cwd, "paper", "notes", "idea.md"), "Idea");
    const loose = join(cwd, "loose.md");
    writeFileSync(loose, "Loose");
    expect((await post(`${url}/api/projects/documents`, { project: "Paper", path: loose })).status).toBe(200);

    const { shelves: [shelf, ...others] } = await home(url);
    expect(others).toEqual([]);
    expect({ sources: shelf.sources, notes: shelf.notes }).toEqual({ sources: 0, notes: 1 });
    expect(
      Object.fromEntries(shelf.documents.map(({ path, opening, added, agent }: Record<string, unknown>) => [path, { opening, added, agent }])),
    ).toEqual({
      [join(cwd, "paper", "draft.md")]: { opening: "# Draft\n\nOne  three.\n", added: false, agent: false },
      [loose]: { opening: "Loose", added: true, agent: false },
    });
  });

  test("a document an agent listens to is marked; an editor with no listener, or gone, is not", async () => {
    const cwd = realpathSync(temp());
    const url = boot(cwd);
    await post(`${url}/api/projects`, { name: "Paper", folder: cwd });
    const editors = [1, 0].map((listening) =>
      Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ listening }) }),
    );
    try {
      for (const name of ["heard", "quiet", "gone"]) writeFileSync(join(cwd, `${name}.md`), "");
      await registerInstance(editors[0].port!, join(cwd, "heard.md"));
      await registerInstance(editors[1].port!, join(cwd, "quiet.md"));
      await registerInstance(1, join(cwd, "gone.md"));

      const { shelves: [shelf] } = await home(url);
      expect(Object.fromEntries(shelf.documents.map((document: { path: string; agent: boolean }) => [document.path, document.agent]))).toEqual({
        [join(cwd, "heard.md")]: true,
        [join(cwd, "quiet.md")]: false,
        [join(cwd, "gone.md")]: false,
      });
    } finally {
      for (const editor of editors) editor.stop(true);
    }
  });

  test("a recent file is loose until a project holds it, even reached by a link", async () => {
    const cwd = realpathSync(temp());
    const url = boot(cwd);
    await post(`${url}/api/projects`, { name: "Paper", folder: "paper" });
    writeFileSync(join(cwd, "real.md"), "");
    symlinkSync(join(cwd, "real.md"), join(cwd, "link.md"));
    writeFileSync(join(cwd, "other.md"), "");
    await recordRecentDocument(join(cwd, "other.md"));
    await recordRecentDocument(join(cwd, "link.md"));
    const loose = async () => (await home(url)).loose.map((document: { name: string }) => document.name);

    expect(await loose()).toEqual(["link.md", "other.md"]);
    await post(`${url}/api/projects/documents`, { project: "Paper", path: join(cwd, "link.md") });
    expect(await loose()).toEqual(["other.md"]);
  });

  test("a project that cannot be read says why, and the others are still shown", async () => {
    const cwd = realpathSync(temp());
    const url = boot(cwd);
    for (const name of ["Broken", "Fine"]) await post(`${url}/api/projects`, { name, folder: name });
    symlinkSync("sources", join(cwd, "Broken", "sources")); // a link that leads only to itself

    const { shelves } = await home(url);
    expect(shelves.map((shelf: { name: string; problem?: string }) => [shelf.name, shelf.problem?.split(":")[0]])).toEqual([
      ["Broken", "This project could not be read"],
      ["Fine", undefined],
    ]);
  });

  test("a refusal is a message for the person, and nothing is made", async () => {
    const cwd = temp();
    const url = boot(cwd);
    await post(`${url}/api/projects`, { name: "Paper", folder: "paper" });

    const again = await post(`${url}/api/projects`, { name: "paper", folder: "other" });
    expect([again.status, await again.json()]).toEqual([400, { error: 'There is already a project called "paper".' }]);
    expect(existsSync(join(cwd, "other"))).toBe(false);
    const unnamed = await post(`${url}/api/projects`, {});
    expect([unnamed.status, await unnamed.json()]).toEqual([400, { error: "Name the project." }]);
    const unknown = await post(`${url}/api/projects/documents`, { project: "None", path: 3 });
    expect([unknown.status, await unknown.json()]).toEqual([400, { error: "Expected a project and a document." }]);
  });

  test("another site cannot make a project", async () => {
    const cwd = temp();
    const response = await fetch(`${boot(cwd)}/api/projects`, {
      method: "POST",
      headers: { Origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ name: "Theirs", folder: "theirs" }),
    });

    expect(response.status).toBe(403);
    expect(existsSync(join(cwd, "theirs"))).toBe(false);
  });
});
