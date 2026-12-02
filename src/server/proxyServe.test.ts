// `acm serve` behind an identity-aware proxy (ADR-0007): every request needs a
// proxy-verified user; comments are signed with that user, provenance and the
// decision history record their address, and each person keeps their own settings.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type AcmServer } from "../../server";
import { headerIdentity } from "./proxyIdentity";
import { createDecisionEvent, type DecisionEvent } from "../lib/decision";
import { resolve as resolvePath } from "node:path";

const HEADER = "x-forwarded-email";
const live: AcmServer[] = [];
let previousConfigHome: string | undefined;

beforeAll(() => {
  previousConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "acm-proxy-serve-xdg-"));
});
afterAll(() => {
  if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousConfigHome;
});
afterEach(() => {
  while (live.length) live.pop()!.stop();
});

async function boot(
  content = "The hall was loud.\n",
  opts: { allowedHosts?: string[]; recovery?: DecisionEvent[]; acceptAnyHost?: boolean } = {},
) {
  const docPath = join(mkdtempSync(join(tmpdir(), "acm-proxy-serve-")), "draft.md");
  await Bun.write(docPath, content);
  const acm = startServer({
    docPath,
    port: 0,
    staticDir: "./dist",
    proxyIdentity: headerIdentity(HEADER),
    allowedHosts: opts.allowedHosts,
    // Most tests stand in for a signed identity (IAP), which accepts any forwarded Host.
    acceptAnyHost: opts.acceptAnyHost ?? true,
    ...(opts.recovery ? { readDecisionRecoveryEvents: async () => opts.recovery! } : {}),
  });
  live.push(acm);
  const base = `http://127.0.0.1:${acm.server.port}`;
  const as = (email: string | null, path: string, init: RequestInit = {}, extra: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(email ? { [HEADER]: email } : {}),
        ...extra,
      },
    });
  return { docPath, base, as, acm };
}

describe("acm serve request gate", () => {
  test("a request without a verified user is refused with 401, page and API alike", async () => {
    const { as } = await boot();
    expect((await as(null, "/")).status).toBe(401);
    expect((await as(null, "/api/doc")).status).toBe(401);
    expect((await as(null, "/ws")).status).toBe(401);
  });

  test("any Host the proxy forwards is accepted, unless hosts were named", async () => {
    const open = await boot();
    expect((await open.as("ada@example.org", "/api/doc", {}, { host: "acm-abc.example.app" })).status).toBe(200);
    const named = await boot("x\n", { allowedHosts: ["review.example.org"] });
    expect((await named.as("ada@example.org", "/api/doc", {}, { host: "other.example.app" })).status).toBe(403);
    expect((await named.as("ada@example.org", "/api/doc", {}, { host: "review.example.org" })).status).toBe(200);
  });

  test("a plain-header identity keeps the Host check, so a rebound page cannot send the header", async () => {
    const plain = await boot("x\n", { acceptAnyHost: false });
    expect((await plain.as("ada@example.org", "/api/doc", {}, { host: "attacker.example" })).status).toBe(403);
    expect((await plain.as("ada@example.org", "/api/doc")).status).toBe(200);
  });

  test("a cross-origin request is refused; the proxy's own https origin is not", async () => {
    const { as } = await boot();
    const host = { host: "acm-abc.example.app" };
    expect((await as("ada@example.org", "/api/doc", {}, { ...host, origin: "https://evil.example" })).status).toBe(403);
    expect((await as("ada@example.org", "/api/doc", {}, { ...host, origin: "https://acm-abc.example.app" })).status).toBe(200);
  });

  test("the session names who the proxy says this is", async () => {
    const { as } = await boot();
    expect(await (await as("accounts.google.com:ada@example.org", "/api/session")).json()).toMatchObject({
      mode: "document",
      identity: { author: "ada", email: "ada@example.org" },
    });
  });

  test("opening the review preferences on the server is refused", async () => {
    const { as } = await boot();
    expect((await as("ada@example.org", "/api/review-skill/open", { method: "POST" })).status).toBe(409);
  });
});

describe("acm serve authorship", () => {
  test("a comment is signed with the verified user, whatever author the body claims", async () => {
    const { docPath, as } = await boot();
    const response = await as("bob@example.org", "/api/comment", {
      method: "POST",
      body: JSON.stringify({ documentPath: docPath, anchor: "The hall was loud.", text: "cut", author: "ada" }),
    });
    expect(response.status).toBe(200);
    expect(await Bun.file(docPath).text()).toBe("{==The hall was loud.==}{>>@bob: cut<<}\n");
  });

  test("an editor save records the verified address in provenance and the decision history", async () => {
    const { docPath, as } = await boot("Alpha beta gamma");
    const snapshot = (await (await as("ada@example.org", "/api/doc")).json()) as {
      version: number;
      serverEpoch: string;
    };
    const event = createDecisionEvent({
      action: "resolve",
      actor: "Somebody else",
      source: "gui",
      target: { kind: "comment", id: "c1" },
      anchor: "beta",
      originalText: null,
      proposedText: null,
      resultingText: null,
    });
    const saved = await as("ada@example.org", "/api/doc", {
      method: "PUT",
      body: JSON.stringify({
        content: "Alpha BETA gamma",
        baseVersion: snapshot.version,
        serverEpoch: snapshot.serverEpoch,
        documentPath: docPath,
        author: "Somebody else",
      }),
    });
    expect(saved.status).toBe(200);
    const provenance = await (await as("ada@example.org", "/api/provenance?from=6&to=10")).json();
    expect(provenance).toMatchObject({ segments: [{ from: 6, to: 10, author: "ada@example.org", source: "human" }] });

    const posted = await as("ada@example.org", "/api/decisions", {
      method: "POST",
      body: JSON.stringify({ documentPath: docPath, decisionEvents: [event] }),
    });
    expect(posted.status).toBe(200);
    const history = (await (await as("ada@example.org", "/api/decisions")).json()) as {
      decisionEvents: { id: string; actor: string }[];
    };
    expect(history.decisionEvents.find((e) => e.id === event.id)?.actor).toBe("ada@example.org");
  });
});

describe("acm serve settings", () => {
  test("each person keeps their own settings", async () => {
    const { as } = await boot();
    const put = await as("ada@example.org", "/api/settings", {
      method: "PUT",
      body: JSON.stringify({ settings: { theme: "dark" } }),
    });
    expect(put.status).toBe(200);
    expect(await (await as("ada@example.org", "/api/settings")).json()).toMatchObject({ settings: { theme: "dark" } });
    expect(await (await as("bob@example.org", "/api/settings")).json()).toEqual({});
  });
});

describe("acm serve audit retries", () => {
  test("a decision the server holds for recovery keeps the person who made it, whoever re-sends it", async () => {
    const draft = {
      action: "resolve" as const,
      source: "gui" as const,
      target: { kind: "comment" as const, id: "c1" },
      anchor: "loud",
      originalText: null,
      proposedText: null,
      resultingText: null,
    };
    const held = createDecisionEvent({ ...draft, actor: "ada@example.org" });
    const fresh = createDecisionEvent({ ...draft, actor: "whoever" });
    const { docPath, as } = await boot("The hall was loud.\n", { recovery: [held] });
    const posted = await as("bob@example.org", "/api/decisions", {
      method: "POST",
      body: JSON.stringify({ documentPath: docPath, decisionEvents: [{ ...held, actor: "bob" }, fresh] }),
    });
    expect(posted.status).toBe(200);
    const history = (await (await as("bob@example.org", "/api/decisions")).json()) as {
      decisionEvents: { id: string; actor: string }[];
    };
    const actorOf = (id: string) => history.decisionEvents.find((e) => e.id === id)?.actor;
    expect(actorOf(held.id)).toBe("ada@example.org");
    expect(actorOf(fresh.id)).toBe("bob@example.org");
  });
});

describe("acm serve in the instance registry", () => {
  test("is registered as proxied, so local verbs never pick it implicitly", async () => {
    const { docPath, acm } = await boot();
    const file = join(process.env.XDG_CONFIG_HOME!, "acm", "instances.json");
    let entry: { doc?: string; proxied?: boolean } | undefined;
    for (let i = 0; i < 50 && !entry; i += 1) {
      const all = (await Bun.file(file).exists()) ? ((await Bun.file(file).json()) as Record<string, typeof entry>) : {};
      entry = all[String(acm.port)];
      if (!entry) await Bun.sleep(20);
    }
    expect(entry).toMatchObject({ doc: resolvePath(docPath), proxied: true });
  });
});
