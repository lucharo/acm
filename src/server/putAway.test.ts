import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type AcmServer } from "../../server";
import { scanTokens } from "../lib/criticmarkup";
import { takenByDeletion, takeOut, type Passage } from "../lib/putAway";
import { readDecisionHistory } from "./decisions";

const DOC = "# Mill\n\nOne.\n\nThe {==mill==}{>>@Ana: Which one?<<} closed.\n\nTwo {==words==}{>>@Ana: Cut?<<}.\n";
const live: AcmServer[] = [];
let configHome: string | undefined;

beforeAll(() => {
  configHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "acm-away-xdg-"));
});
afterAll(() => {
  if (configHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = configHome;
});
afterEach(() => {
  while (live.length) live.pop()!.stop();
});

async function open(docPath: string) {
  const srv = startServer({ docPath, port: 0, staticDir: "./dist" });
  live.push(srv);
  const url = `http://127.0.0.1:${srv.port}`;
  const { path: documentPath, serverEpoch, version } = (await (await fetch(`${url}/api/doc`)).json()) as { path: string; serverEpoch: string; version: number };
  const send = (method: string, route: string, body: object) =>
    fetch(`${url}${route}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify({ documentPath, ...body }) });
  const ids = async (response: Promise<Response> | Response) => ((await (await response).json()) as { passages: Passage[] }).passages.map(({ id }) => id);
  return { url, send, ids, serverEpoch, version };
}
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "acm-away-"));
  writeFileSync(join(dir, "draft.md"), DOC);
  return dir;
}
function cut(text: string, id = "a1") {
  const from = DOC.indexOf(text);
  const { from: start, to, passage } = takeOut(DOC, from, from + text.length)!;
  return { passage: { id, at: new Date().toISOString(), ...passage }, left: DOC.slice(0, start) + DOC.slice(to) };
}

describe("passages put away from a document (#98)", () => {
  test("are kept in a file beside it, and the file goes with the last one", async () => {
    const dir = folder();
    const { url, send, ids } = await open(join(dir, "draft.md"));
    const file = join(dir, "draft.put-away.md");
    expect(await ids(fetch(`${url}/api/away`))).toEqual([]);
    expect(await ids(send("POST", "/api/away", { passage: cut("One.").passage }))).toEqual(["a1"]);
    expect(await ids(send("POST", "/api/away", { passage: cut("The {==mill==}", "b2").passage }))).toEqual(["b2", "a1"]);
    expect(readFileSync(file, "utf8")).toContain("{>>@Ana: Which one?<<}");
    expect(await ids(send("DELETE", "/api/away", { id: "a1" }))).toEqual(["b2"]);
    expect(await ids(send("DELETE", "/api/away", { id: "b2" }))).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  test("what a person wrote in that file stays", async () => {
    const dir = folder();
    const { send } = await open(join(dir, "draft.md"));
    await send("POST", "/api/away", { passage: cut("One.").passage });
    const file = join(dir, "draft.put-away.md");
    writeFileSync(file, `${readFileSync(file, "utf8")}\nMy own note.\n`);
    await send("DELETE", "/api/away", { id: "a1" });
    expect(readFileSync(file, "utf8")).toContain("My own note.");
    expect(readFileSync(file, "utf8")).not.toContain("put-away a1");
  });

  test("putting back what the page has does not let go of what was written in it since", async () => {
    const dir = folder();
    const { send, ids } = await open(join(dir, "draft.md"));
    await send("POST", "/api/away", { passage: cut("One.").passage });
    const file = join(dir, "draft.put-away.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("One.", "One, and more."));
    expect(await ids(send("DELETE", "/api/away", { id: "a1", text: "One." }))).toEqual(["a1"]);
    expect(await ids(send("DELETE", "/api/away", { id: "a1", text: "One, and more." }))).toEqual([]);
  });

  test("a link to the document leads to the same passages", async () => {
    const dir = folder();
    const other = mkdtempSync(join(tmpdir(), "acm-away-link-"));
    symlinkSync(join(dir, "draft.md"), join(other, "linked.md"));
    const { send } = await open(join(other, "linked.md"));
    await send("POST", "/api/away", { passage: cut("One.").passage });
    expect(existsSync(join(dir, "draft.put-away.md"))).toBe(true);
  });

  test("draft.markdown beside draft.md has passages of its own", async () => {
    const dir = folder();
    writeFileSync(join(dir, "draft.markdown"), DOC);
    const [one, other] = [await open(join(dir, "draft.md")), await open(join(dir, "draft.markdown"))];
    await one.send("POST", "/api/away", { passage: cut("One.").passage });
    expect(await other.ids(fetch(`${other.url}/api/away`))).toEqual([]);
  });

  test("a thread on the same words as one put away just now is logged when it goes", async () => {
    const dir = folder();
    const docPath = join(dir, "draft.md");
    const same = DOC.replace("{==words==}{>>@Ana: Cut?<<}", "{==mill==}{>>@Ana: Which one?<<}");
    writeFileSync(docPath, same);
    const { send, serverEpoch, version } = await open(docPath);
    const { passage, left } = cut("The {==mill==}{>>@Ana: Which one?<<} closed.");
    await send("POST", "/api/away", { passage });
    const first = left.replace("{==words==}{>>@Ana: Cut?<<}", "{==mill==}{>>@Ana: Which one?<<}");
    const saved = (await (await send("PUT", "/api/doc", { serverEpoch, baseVersion: version, content: first })).json()) as { version: number };
    expect((await readDecisionHistory(docPath)).decisionEvents).toEqual([]);
    await send("PUT", "/api/doc", { serverEpoch, baseVersion: saved.version, content: first.replace("{==mill==}{>>@Ana: Which one?<<}", "mill") });
    expect((await readDecisionHistory(docPath)).decisionEvents).toHaveLength(1);
  });

  test("a wrong request writes nothing, and a file that can't be written says why", async () => {
    const dir = folder();
    const { send } = await open(join(dir, "draft.md"));
    const file = join(dir, "draft.put-away.md");
    const statuses = [];
    for (const [method, body] of [["POST", {}], ["POST", { passage: { id: "a1" } }], ["DELETE", {}], ["PUT", {}], ["POST", { passage: cut("One.").passage, documentPath: "/other.md" }]] as const) {
      statuses.push((await send(method, "/api/away", body)).status);
    }
    expect([statuses, existsSync(file)]).toEqual([[400, 400, 400, 405, 409], false]);
    mkdirSync(file);
    const refused = await send("POST", "/api/away", { passage: cut("One.").passage });
    expect([refused.status, await refused.text()]).toEqual([500, expect.stringContaining("EISDIR")]);
  });

  test("two editors on one document both keep what they put away", async () => {
    const dir = folder();
    const [one, other] = [await open(join(dir, "draft.md")), await open(join(dir, "draft.md"))];
    const ids = Array.from({ length: 12 }, (_, i) => `a${i}`);
    await Promise.all(ids.map((id, i) => (i % 2 ? one : other).send("POST", "/api/away", { passage: cut("One.", id).passage })));
    expect((await one.ids(fetch(`${one.url}/api/away`))).sort()).toEqual([...ids].sort());
  });

  test("a thread that says the same as one put away before is logged", async () => {
    const dir = folder();
    const docPath = join(dir, "draft.md");
    const same = DOC.replace("Cut?", "Which one?");
    writeFileSync(docPath, same);
    const { send, serverEpoch, version } = await open(docPath);
    const { passage, left } = cut("The {==mill==}{>>@Ana: Which one?<<} closed.");
    await send("POST", "/api/away", { passage });
    const first = left.replace("Cut?", "Which one?");
    const saved = (await (await send("PUT", "/api/doc", { serverEpoch, baseVersion: version, content: first })).json()) as { version: number };
    expect((await readDecisionHistory(docPath)).decisionEvents).toEqual([]);
    const second = first.replace("{==words==}{>>@Ana: Which one?<<}", "words");
    expect((await send("PUT", "/api/doc", { serverEpoch, baseVersion: saved.version, content: second })).status).toBe(200);
    expect((await readDecisionHistory(docPath)).decisionEvents.map(({ anchor }) => anchor)).toEqual(["words"]);
  });

  test("nor does another editor on the document log its comments", async () => {
    const dir = folder();
    const docPath = join(dir, "draft.md");
    const { send, serverEpoch, version } = await open(docPath);
    const { url } = await open(docPath);
    const ws = new WebSocket(`${url.replace("http", "ws")}/ws`); // it watches the file while a page is open
    await new Promise((done) => (ws.onopen = done));
    const { passage, left } = cut("The {==mill==}{>>@Ana: Which one?<<} closed.");
    await send("POST", "/api/away", { passage });
    await send("PUT", "/api/doc", { serverEpoch, baseVersion: version, content: left });
    const seen = async () => ((await (await fetch(`${url}/api/doc`)).json()) as { content: string }).content;
    for (const end = Date.now() + 5000; (await seen()) !== left && Date.now() < end; ) await Bun.sleep(50);
    expect(await seen()).toBe(left);
    writeFileSync(docPath, left.replace("{==words==}{>>@Ana: Cut?<<}", "words"));
    const logged = async () => (await readDecisionHistory(docPath)).decisionEvents.flatMap((event) => event.comments ?? []).map(({ body }) => body);
    for (const end = Date.now() + 5000; (await logged()).length === 0 && Date.now() < end; ) await Bun.sleep(50);
    expect(new Set(await logged())).toEqual(new Set(["Cut?"]));
    ws.close();
  }, 15_000);

  test("nor when the document still has another passage that reads the same", async () => {
    const dir = folder();
    const docPath = join(dir, "draft.md");
    const mill = "The {==mill==}{>>@Ana: Which one?<<} closed.";
    writeFileSync(docPath, `${DOC}\n${mill}\n`);
    const { send, serverEpoch, version } = await open(docPath);
    const { passage, left } = cut(mill);
    await send("POST", "/api/away", { passage });
    expect((await send("PUT", "/api/doc", { serverEpoch, baseVersion: version, content: `${left}\n${mill}\n` })).status).toBe(200);
    expect((await readDecisionHistory(docPath)).decisionEvents).toEqual([]);
  });

  test("removing another passage that reads the same is logged", async () => {
    const dir = folder();
    const docPath = join(dir, "draft.md");
    const mill = "The {==mill==}{>>@Ana: Which one?<<} closed.";
    writeFileSync(docPath, `${DOC}\n${mill}\n`);
    const { send, serverEpoch, version } = await open(docPath);
    const { passage, left } = cut(mill);
    await send("POST", "/api/away", { passage });
    const saved = await (await send("PUT", "/api/doc", { serverEpoch, baseVersion: version, content: `${left}\n${mill}\n` })).json() as { version: number };
    expect((await send("PUT", "/api/doc", { serverEpoch, baseVersion: saved.version, content: `${left}\n` })).status).toBe(200);
    expect((await readDecisionHistory(docPath)).decisionEvents).toHaveLength(1);
  });

  test("put away again before the file let go of it, it is there from now on, as it was written there", async () => {
    const dir = folder();
    const { send } = await open(join(dir, "draft.md"));
    const { passage } = cut("One.");
    await send("POST", "/api/away", { passage });
    const file = join(dir, "draft.put-away.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("One.", "One, and more."));
    const at = new Date(Date.parse(passage.at) + 1000).toISOString();
    const { passages } = await (await send("POST", "/api/away", { passage: { ...passage, at } })).json() as { passages: { at: string; text: string }[] };
    expect(passages.map((one) => [one.at, one.text])).toEqual([[at, "One, and more."]]);
  });

  test("another thread that says the same on a part of its words is logged", async () => {
    const dir = folder();
    const docPath = join(dir, "draft.md");
    const [mill, windmill] = ["The {==mill==}{>>@Ana: Which one?<<} closed.", "A {==windmill==}{>>@Ana: Which one?<<} turns."];
    writeFileSync(docPath, `${mill}\n\nBetween.\n\n${windmill}\n`);
    const { send, serverEpoch, version } = await open(docPath);
    await send("POST", "/api/away", { passage: { id: "a1", at: new Date().toISOString(), ...takeOut(windmill, 0, windmill.length)!.passage } });
    expect((await send("PUT", "/api/doc", { serverEpoch, baseVersion: version, content: "Between.\n" })).status).toBe(200);
    expect((await readDecisionHistory(docPath)).decisionEvents.map((event) => event.anchor)).toEqual(["mill"]);
  });

  test("what was said on a suggested cut is not logged as removed by another editor", async () => {
    const dir = folder();
    const docPath = join(dir, "draft.md");
    const content = "One.\n\nThe {==mill==}{>>@Ana: SUGGEST: <<}{>>@Sam: Keep it for later.<<} closed.\n";
    writeFileSync(docPath, content);
    const { send, serverEpoch, version } = await open(docPath);
    const { from, to, passage } = takenByDeletion(content, scanTokens(content).filter((one) => one.type === "comment")[0])!;
    await send("POST", "/api/away", { passage: { id: "a1", at: new Date().toISOString(), ...passage } });
    const left = content.slice(0, from) + content.slice(to);
    expect((await send("PUT", "/api/doc", { serverEpoch, baseVersion: version, content: left })).status).toBe(200);
    const said = (await readDecisionHistory(docPath)).decisionEvents.flatMap((event) => event.comments ?? []).map(({ body }) => body);
    expect(said).not.toContain("Keep it for later.");
  });

  test("its comments are not logged as removed, and others that go at the same time are", async () => {
    const dir = folder();
    const docPath = join(dir, "draft.md");
    const { send, serverEpoch, version } = await open(docPath);
    const { passage, left } = cut("The {==mill==}{>>@Ana: Which one?<<} closed.");
    await send("POST", "/api/away", { passage });
    const content = left.replace("{==words==}{>>@Ana: Cut?<<}", "words");
    expect((await send("PUT", "/api/doc", { serverEpoch, baseVersion: version, content })).status).toBe(200);
    const { decisionEvents } = await readDecisionHistory(docPath);
    expect(decisionEvents.flatMap((event) => event.comments ?? []).map(({ body }) => body)).toEqual(["Cut?"]);
  });
});
