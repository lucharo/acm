import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type AcmServer } from "../../server";
import type { ServerMessage } from "../lib/types";

// An edit made outside ACM reaches an open page even when the operating system's file
// watcher reports it late or never.

const live: AcmServer[] = [];
const sockets: WebSocket[] = [];
let previousConfigHome: string | undefined;

beforeAll(() => {
  previousConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "acm-outside-xdg-"));
});
afterAll(() => {
  if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousConfigHome;
});
afterEach(() => {
  while (sockets.length) sockets.pop()!.close();
  while (live.length) live.pop()!.stop();
});

/** A server whose folder watcher speaks only when the test makes it. */
async function boot() {
  const docPath = join(mkdtempSync(join(tmpdir(), "acm-outside-doc-")), "doc.md");
  await Bun.write(docPath, "One.\n");
  let watcherReports: (filename: string) => void = () => {};
  const srv = startServer({
    docPath,
    port: 0,
    watchFolder: (_dir, onChange) => {
      watcherReports = onChange;
      return { close: () => {} };
    },
  });
  live.push(srv);
  await Bun.sleep(400); // past the server's one look at the file just after it starts
  return { srv, docPath, watcherReports: () => watcherReports("doc.md") };
}

async function openPage(srv: AcmServer) {
  const updates: Extract<ServerMessage, { type: "update" }>[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
  sockets.push(ws);
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data as string) as ServerMessage;
    if (message.type === "update") updates.push(message);
  };
  await new Promise((done) => (ws.onopen = done));
  return { ws, updates };
}

async function within(ms: number, reached: () => boolean) {
  for (const end = Date.now() + ms; Date.now() < end && !reached(); ) await Bun.sleep(20);
  return reached();
}

describe("an edit made outside ACM", () => {
  test("reaches the open page within two seconds when the watcher stays silent", async () => {
    const { srv, docPath } = await boot();
    const page = await openPage(srv);

    await Bun.write(docPath, "Two.\n");

    expect(await within(2000, () => page.updates.length > 0)).toBe(true);
    expect(page.updates[0].content).toBe("Two.\n");
  });

  test("reaches it even with the same length and its old modification time put back", async () => {
    const { srv, docPath } = await boot();
    const page = await openPage(srv);
    await Bun.sleep(1300); // the first check has noted the file as it is
    const { atime, mtime } = statSync(docPath);
    utimesSync(docPath, atime, mtime); // to the millisecond, as the restore below sets it
    await Bun.sleep(1300);

    await Bun.write(docPath, "Two.\n");
    utimesSync(docPath, atime, mtime);

    expect(await within(2000, () => page.updates.length > 0)).toBe(true);
    expect(page.updates[0].content).toBe("Two.\n");
  });

  test("is applied once when the watcher reports it too", async () => {
    const { srv, docPath, watcherReports } = await boot();
    const page = await openPage(srv);

    await Bun.write(docPath, "Two.\n");
    watcherReports();
    expect(await within(2000, () => page.updates.length > 0)).toBe(true);
    await Bun.sleep(1300); // over a whole file check
    watcherReports(); // and a late report of the same edit
    await Bun.sleep(300);

    expect(page.updates.map((update) => [update.version, update.content])).toEqual([[1, "Two.\n"]]);
  });

  test("is not looked for with no page open, and is there when one opens", async () => {
    const { srv, docPath } = await boot();
    (await openPage(srv)).ws.close();
    await Bun.sleep(1300); // the check that finds no page and stops

    await Bun.write(docPath, "Two.\n");
    await Bun.sleep(1300);
    const version = async () =>
      ((await (await fetch(`http://127.0.0.1:${srv.port}/api/doc`)).json()) as { version: number }).version;
    expect(await version()).toBe(0);

    const page = await openPage(srv);
    expect(await within(2000, () => page.updates.length > 0)).toBe(true);
    expect(page.updates[0].content).toBe("Two.\n");
  });
});
