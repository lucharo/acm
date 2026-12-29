// `acm serve` (ADR-0007): the command line, the port the platform hands over, and
// the refusal to serve without a way to know who people are.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HELP_TEXT, parseInvocation } from "./invocation";
import { isAgentVerb } from "./verbs";
import { DEFAULT_SERVE_PORT, resolveServeOptions, servePort } from "./serve";
import { findEditorFor } from "./agentListen";
import { strToU8, zipSync } from "fflate";

const parse = (...argv: string[]) => parseInvocation(["serve", ...argv], isAgentVerb);

const message = (result: ReturnType<typeof parse>) => (result as { message?: string }).message ?? "";

describe("acm serve parsing", () => {
  test("Cloudflare Access: a team, an AUD tag and named agents", () => {
    expect(
      parse("draft.md", "--auth", "cloudflare", "--team", "luis", "--audience", "abc123", "--agent", "id1.access=claude", "--bind", "127.0.0.1"),
    ).toEqual({
      kind: "serve",
      file: "draft.md",
      auth: "cloudflare",
      team: "luis",
      audience: "abc123",
      agents: [["id1.access", "claude"]],
      bind: "127.0.0.1",
    });
  });

  test("Google Cloud IAP: an audience", () => {
    expect(parse("draft.md", "--auth", "iap", "--audience", "/projects/1/locations/r/services/acm")).toEqual({
      kind: "serve",
      file: "draft.md",
      auth: "iap",
      audience: "/projects/1/locations/r/services/acm",
    });
  });

  test("a plain header: a header, a port and hosts", () => {
    expect(
      parse("draft.md", "--auth", "header", "--user-header", "X-Forwarded-Email", "--port", "9000", "--allow-host", "a.example"),
    ).toEqual({
      kind: "serve",
      file: "draft.md",
      auth: "header",
      userHeader: "X-Forwarded-Email",
      port: 9000,
      allowHosts: ["a.example"],
    });
  });

  test("refuses to serve without a proxy", () => {
    expect(message(parse("draft.md"))).toContain("--auth cloudflare");
  });

  test("each proxy asks for what it needs", () => {
    expect(message(parse("d.md", "--auth", "cloudflare", "--audience", "abc"))).toContain("--team");
    expect(message(parse("d.md", "--auth", "cloudflare", "--team", "t"))).toContain("--audience");
    expect(message(parse("d.md", "--auth", "iap"))).toContain("--audience");
    expect(message(parse("d.md", "--auth", "header", "--user-header", "X-E"))).toContain("--allow-host");
    expect(message(parse("d.md", "--auth", "header", "--allow-host", "a.example"))).toContain("--user-header");
  });

  test("refuses an option that belongs to another proxy, an unknown proxy and malformed values", () => {
    expect(message(parse("d.md", "--auth", "iap", "--audience", "a", "--team", "t"))).toContain("does not apply");
    expect(message(parse("d.md", "--auth", "iap", "--audience", "a", "--agent", "x=y"))).toContain("does not apply");
    expect(message(parse("d.md", "--auth", "header", "--user-header", "X", "--allow-host", "h", "--audience", "a"))).toContain(
      "does not apply",
    );
    expect(message(parse("d.md", "--auth", "cloudflare", "--team", "t", "--audience", "a", "--user-header", "X"))).toContain(
      "does not apply",
    );
    expect(parse("d.md", "--auth", "okta").kind).toBe("error");
    expect(parse("d.md", "--auth", "cloudflare", "--team", "t", "--audience", "a", "--agent", "noequals").kind).toBe("error");
    expect(parse("d.md", "--auth", "iap", "--audience", "a", "--port", "70000").kind).toBe("error");
    expect(parse("a.md", "b.md", "--auth", "iap", "--audience", "a").kind).toBe("error");
    expect(parse("--auth", "iap", "--audience", "a").kind).toBe("error");
    // An omitted value never swallows the next option.
    expect(message(parse("d.md", "--auth", "iap", "--audience", "--help"))).toContain("--audience requires");
    expect(message(parse("d.md", "--auth", "cloudflare", "--team", "--audience", "a"))).toContain("--team requires");
  });

  test("is listed in the help", () => {
    expect(HELP_TEXT).toContain("acm serve <file.md> --auth cloudflare|iap|header");
    expect(parse("--help")).toEqual({ kind: "help" });
  });
});

describe("acm serve options", () => {
  test("the port: --port, else $PORT, else the default", () => {
    expect(servePort(9000, "8081")).toBe(9000);
    expect(servePort(undefined, "8081")).toBe(8081);
    expect(servePort(undefined, undefined)).toBe(DEFAULT_SERVE_PORT);
    expect(servePort(undefined, "eighty")).toEqual({ error: expect.stringContaining("$PORT") });
  });

  test("a plain header keeps its named hosts; a signed identity accepts any forwarded Host", () => {
    const header = resolveServeOptions(
      { kind: "serve", file: "d.md", auth: "header", userHeader: "X-Forwarded-Email", allowHosts: ["Review.Example.org."] },
      { PORT: "8081" },
    );
    expect(header).toMatchObject({ port: 8081, hostname: "0.0.0.0", allowedHosts: ["review.example.org"], acceptAnyHost: false });
    expect(
      resolveServeOptions({ kind: "serve", file: "d.md", auth: "iap", audience: "/projects/1/locations/r/services/s" }, {}),
    ).toMatchObject({ acceptAnyHost: true });
    expect(
      resolveServeOptions({ kind: "serve", file: "d.md", auth: "cloudflare", team: "luis", audience: "abc" }, {}),
    ).toMatchObject({ acceptAnyHost: true, identityLine: expect.stringContaining("luis.cloudflareaccess.com") });
  });

  test("refuses a Cloudflare team that is not a host label", () => {
    expect(
      resolveServeOptions({ kind: "serve", file: "d.md", auth: "cloudflare", team: "evil.example/x", audience: "abc" }, {}),
    ).toEqual({ error: expect.stringContaining("--team") });
  });

  test("the header mode reads the named header", async () => {
    const options = resolveServeOptions(
      { kind: "serve", file: "d.md", auth: "header", userHeader: "X-Forwarded-Email", allowHosts: ["a.example"] },
      {},
    );
    if ("error" in options) throw new Error(options.error);
    const req = new Request("http://x/", { headers: { "x-forwarded-email": "ada@example.org" } });
    expect(await options.proxyIdentity(req)).toEqual({ email: "ada@example.org", author: "ada" });
  });
});

describe("a local verb on a document acm serve owns", () => {
  test("is refused, even when the server listens where loopback cannot reach it", () => {
    const dir = mkdtempSync(join(tmpdir(), "acm-serve-owned-"));
    const doc = join(dir, "draft.md");
    writeFileSync(doc, "The hall was loud.\n");
    mkdirSync(join(dir, "config", "acm"), { recursive: true });
    // A live pid (this test) on a port nothing listens on: a probe would read "dead".
    writeFileSync(
      join(dir, "config", "acm", "instances.json"),
      JSON.stringify({
        "1": { port: 1, doc, pid: process.pid, startedAt: new Date().toISOString(), proxied: true },
      }),
    );
    // ACM_NOTIFY=1: the --wait below stands for an agent's, whoever runs the tests.
    const env = { ...process.env, ACM_NOTIFY: "1", XDG_CONFIG_HOME: join(dir, "config") };
    const run = Bun.spawnSync(
      ["bun", resolve(import.meta.dir, "../../cli.ts"), "comment", "The hall was loud.", "cut", "--doc", doc],
      { cwd: resolve(import.meta.dir, "../.."), env, timeout: 15_000 },
    );
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("is being served by `acm serve`");
    expect(run.stderr.toString()).toContain("remove its :1 entry");
    expect(readFileSync(doc, "utf8")).toBe("The hall was loud.\n");

    // acm edit --wait neither attaches to it nor starts a second writer on the file.
    const wait = Bun.spawnSync(["bun", resolve(import.meta.dir, "../../cli.ts"), "edit", doc, "--wait", "--no-open"], {
      cwd: resolve(import.meta.dir, "../.."),
      env,
      timeout: 15_000,
    });
    expect(wait.exitCode).toBe(2);
    expect(wait.stderr.toString()).toContain("is being served by `acm serve`");
    const plain = Bun.spawnSync(["bun", resolve(import.meta.dir, "../../cli.ts"), "edit", doc, "--no-open"], {
      cwd: resolve(import.meta.dir, "../.."),
      env,
      timeout: 15_000,
    });
    expect(plain.exitCode).toBe(2);
    expect(plain.stderr.toString()).toContain("is being served by `acm serve`");
  });

  test("acm import refuses to overwrite it", () => {
    const dir = mkdtempSync(join(tmpdir(), "acm-serve-import-"));
    const doc = join(dir, "draft.md");
    writeFileSync(doc, "The hall was loud.\n");
    const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
    writeFileSync(
      join(dir, "source.docx"),
      zipSync({
        "word/document.xml": strToU8(
          `<?xml version="1.0"?><w:document xmlns:w="${word}"><w:body><w:p><w:r><w:t>Replaced</w:t></w:r></w:p></w:body></w:document>`,
        ),
      }),
    );
    mkdirSync(join(dir, "config", "acm"), { recursive: true });
    writeFileSync(
      join(dir, "config", "acm", "instances.json"),
      JSON.stringify({ "1": { port: 1, doc, pid: process.pid, startedAt: new Date().toISOString(), proxied: true } }),
    );
    const run = Bun.spawnSync(
      ["bun", resolve(import.meta.dir, "../../cli.ts"), "import", join(dir, "source.docx"), doc],
      { cwd: resolve(import.meta.dir, "../.."), env: { ...process.env, XDG_CONFIG_HOME: join(dir, "config") }, timeout: 15_000 },
    );
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("is being served by `acm serve`");
    expect(readFileSync(doc, "utf8")).toBe("The hall was loud.\n");
  });

  test("findEditorFor returns the served instance unprobed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acm-serve-find-"));
    const doc = join(dir, "draft.md");
    writeFileSync(doc, "x\n");
    mkdirSync(join(dir, "config", "acm"), { recursive: true });
    writeFileSync(
      join(dir, "config", "acm", "instances.json"),
      JSON.stringify({ "1": { port: 1, doc, pid: process.pid, startedAt: new Date().toISOString(), proxied: true } }),
    );
    const previous = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    try {
      expect(await findEditorFor(doc)).toMatchObject({ port: 1, proxied: true });
    } finally {
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previous;
    }
  });
});
