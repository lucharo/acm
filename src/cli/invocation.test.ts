import { describe, expect, test } from "bun:test";
import { AGENT_ENV_MARKERS, listensByDefault, parseInvocation, type EditInvocation } from "./invocation";

const agentVerbs = new Set(["threads", "reply", "import"]);
const parse = (argv: string[], env: Record<string, string | undefined> = {}) =>
  parseInvocation(argv, (value) => !!value && agentVerbs.has(value), env);

describe("parseInvocation", () => {
  test("bare acm is explanatory and starts no editor", () => {
    expect(parse([])).toEqual({ kind: "overview" });
  });

  test("acm --version and -v print the version, with or without edit (#55)", () => {
    expect([["--version"], ["-v"], ["edit", "--version"], ["edit", "essay.md", "-v"]].map((argv) => parse(argv))).toEqual([
      { kind: "version" },
      { kind: "version" },
      { kind: "version" },
      { kind: "version" },
    ]);
  });

  test("acm edit opens the launcher", () => {
    expect(parse(["edit"])).toEqual({ kind: "edit", open: true });
  });

  test("acm skill opens the review skill and takes the edit options", () => {
    expect(parse(["skill", "--port", "12345", "--no-open"])).toEqual({
      kind: "edit",
      reviewSkill: true,
      port: 12345,
      open: false,
    });
  });

  test("acm skill refuses a document path", () => {
    expect(parse(["skill", "notes.md"])).toEqual({
      kind: "error",
      message: "acm skill: takes no document; it opens your review preferences",
    });
  });

  test("acm edit accepts one explicit file and edit options", () => {
    expect(parse(["edit", "essay.md", "--port", "12345", "--no-open"])).toEqual({
      kind: "edit",
      file: "essay.md",
      port: 12345,
      open: false,
    });
  });

  test("--asset-root names the folder relative images may reach", () => {
    expect(parse(["edit", "spec.md", "--asset-root", "../.."])).toEqual({
      kind: "edit",
      file: "spec.md",
      assetRoot: "../..",
      open: true,
    });
    expect(parse(["edit", "spec.md", "--asset-root"])).toEqual({
      kind: "error",
      message: "acm edit: --asset-root requires a folder",
    });
  });

  test("--allow-host may repeat", () => {
    expect(parse(["edit", "a.md", "--allow-host", "mac.ts.net", "--allow-host", "pi.ts.net"])).toEqual({
      kind: "edit",
      file: "a.md",
      allowHosts: ["mac.ts.net", "pi.ts.net"],
      open: true,
    });
    expect(parse(["edit", "--allow-host"])).toEqual({
      kind: "error",
      message: "acm edit: --allow-host requires a host name",
    });
  });

  test("a bare filename has no compatibility path", () => {
    expect(parse(["essay.md"])).toEqual({
      kind: "error",
      message: "acm: unknown command or bare document path: essay.md\nUse: acm edit essay.md",
    });
  });

  test("agent verbs keep their existing arguments", () => {
    expect(parse(["threads", "--json", "--doc", "essay.md"])).toEqual({
      kind: "agent",
      verb: "threads",
      args: ["--json", "--doc", "essay.md"],
    });
  });

  test("--notify and --wait listen for the agent on a named document (#31)", () => {
    expect(parse(["edit", "notes.md", "--notify"], { CLAUDECODE: "1" })).toEqual({ kind: "edit", file: "notes.md", open: true, listen: "notify" });
    expect(parse(["edit", "notes.md", "--wait", "--no-open"], { CLAUDECODE: "1" })).toEqual({
      kind: "edit",
      file: "notes.md",
      open: false,
      listen: "wait",
    });
  });

  test("--notify and --wait need one document and exclude each other", () => {
    expect(parse(["edit", "--notify"])).toEqual({
      kind: "error",
      message: "acm edit: --notify needs a document: acm edit <file.md> --notify",
    });
    expect(parse(["edit", "a.md", "--notify", "--wait"])).toEqual({
      kind: "error",
      message: "acm edit: use --notify or --wait, not both",
    });
    expect(parse(["skill", "--wait"])).toEqual({
      kind: "error",
      message: "acm skill: --wait needs a document: acm edit <file.md> --wait",
    });
  });

  test("--no-notify is refused beside --notify or --wait", () => {
    expect(parse(["edit", "a.md", "--no-notify", "--notify"])).toEqual({
      kind: "error",
      message: "acm edit: use --notify or --no-notify, not both",
    });
    expect(parse(["edit", "a.md", "--wait", "--no-notify"])).toEqual({
      kind: "error",
      message: "acm edit: use --wait or --no-notify, not both",
    });
  });

  test("invalid edit options fail before starting a server", () => {
    expect(parse(["edit", "--port", "nope"])).toEqual({
      kind: "error",
      message: "acm edit: --port requires an integer from 0 to 65535",
    });
    expect(parse(["edit", "one.md", "two.md"])).toEqual({
      kind: "error",
      message: "acm edit: pass one Markdown document at a time",
    });
  });
});

describe("an agent that runs acm edit <file.md> listens by default", () => {
  const notifying = (file = "notes.md"): EditInvocation => ({ kind: "edit", file, open: true, listen: "notify", listenByDefault: true });
  const plain: EditInvocation = { kind: "edit", file: "notes.md", open: true };

  test("each agent's marker turns --notify on: Pi, Claude Code, Codex", () => {
    expect(AGENT_ENV_MARKERS).toEqual(["PI_CODING_AGENT", "CLAUDECODE", "CODEX_THREAD_ID"]);
    expect(parse(["edit", "notes.md"], { PI_CODING_AGENT: "true" })).toEqual(notifying());
    expect(parse(["edit", "notes.md"], { CLAUDECODE: "1" })).toEqual(notifying());
    expect(parse(["edit", "notes.md"], { CODEX_THREAD_ID: "019a5c1e-7f42-7d31-9b1a-2f0c8e4d6a10" })).toEqual(notifying());
  });

  test("a person's shell, with no marker, sees no change", () => {
    expect(parse(["edit", "notes.md"], {})).toEqual(plain);
    expect(parse(["edit", "notes.md"], { PI_CODING_AGENT: "", CLAUDECODE: "0", CODEX_THREAD_ID: " " })).toEqual(plain);
  });

  test("ACM_NOTIFY=0 or --no-notify turns the default off", () => {
    expect(parse(["edit", "notes.md"], { CLAUDECODE: "1", ACM_NOTIFY: "0" })).toEqual(plain);
    expect(parse(["edit", "notes.md", "--no-notify"], { CLAUDECODE: "1" })).toEqual(plain);
    // The flag beats the variable both ways.
    expect(parse(["edit", "notes.md", "--no-notify"], { ACM_NOTIFY: "1" })).toEqual(plain);
  });

  test("ACM_NOTIFY=1 turns it on for anyone", () => {
    expect(parse(["edit", "notes.md"], { ACM_NOTIFY: "1" })).toEqual(notifying());
    expect(listensByDefault({ ACM_NOTIFY: "1" })).toBe(true);
    expect(listensByDefault({ ACM_NOTIFY: "0", PI_CODING_AGENT: "true" })).toBe(false);
    expect(listensByDefault({ ACM_NOTIFY: "" })).toBe(false);
  });

  test("an explicit --wait or --notify still wins over the environment", () => {
    expect(parse(["edit", "notes.md", "--wait"], { CLAUDECODE: "1" })).toEqual({ ...plain, listen: "wait" });
    expect(parse(["edit", "notes.md", "--wait"], { CLAUDECODE: "1", ACM_NOTIFY: "0" })).toEqual({ ...plain, listen: "wait" });
    expect(parse(["edit", "notes.md", "--notify"], { CLAUDECODE: "1", ACM_NOTIFY: "0" })).toEqual({ ...plain, listen: "notify" });
  });

  test("--notify and --wait are refused in a person's shell, unless ACM_NOTIFY=1 vouches for the agent", () => {
    for (const mode of ["notify", "wait"] as const) {
      for (const env of [{}, { ACM_NOTIFY: "0" }, { CLAUDECODE: "0" }]) {
        const refused = parse(["edit", "notes.md", `--${mode}`], env);
        expect(refused.kind).toBe("error");
        expect((refused as { message: string }).message).toStartWith(`acm edit: --${mode} is for an agent, and no agent is running this command.`);
      }
      expect(parse(["edit", "notes.md", `--${mode}`], { ACM_NOTIFY: "1" })).toEqual({ ...plain, listen: mode });
    }
  });

  test("the launcher and acm skill never listen, marker or not", () => {
    const env = { PI_CODING_AGENT: "true", ACM_NOTIFY: "1" };
    expect(parse(["edit"], env)).toEqual({ kind: "edit", open: true });
    expect(parse(["skill"], env)).toEqual({ kind: "edit", reviewSkill: true, open: true });
    expect(parse(["edit", "--no-notify"], {})).toEqual({ kind: "edit", open: true });
  });
});

describe("acm <verb> --help (#117)", () => {
  test("--help or -h after a verb prints that verb's usage and the shared options", () => {
    const text = [
      "Usage:",
      '  acm reply "<phrase>" "<text>"     Reply to the thread matching <phrase> (= comment -r)',
      "  acm reply --batch <round.json>    A whole round in one write, or none of it:",
      '                                    [["reply","<phrase>","<text>"],["resolve","…"],…]',
      "",
      "Options:",
      "  --doc <file.md>    The document (else $ACM_DOC, else the doc open in the running ACM editor)",
      "  --author <name>    Who the comment or decision is from (default: $ACM_AUTHOR, else claude)",
      "  --group <id>       comment, suggest: tag a set; accept, reject: act on the whole set",
      "  --json             threads, spell list, decisions, heal --check: machine-readable output",
      "  --                 End of options: text after it may start with --",
      "  (--doc, --author and --group also take --flag=value; every write snapshots the doc first)",
    ].join("\n");
    expect(parse(["reply", "--help"])).toEqual({ kind: "verb-help", text });
    expect(parse(["reply", "hmm", "-h"])).toEqual({ kind: "verb-help", text });
  });

  test("a wrapped usage line keeps its continuation; import lists no document options", () => {
    expect(parse(["import", "--help"])).toEqual({
      kind: "verb-help",
      text: [
        "Usage:",
        "  acm import <Google Docs URL|file.docx> [out.md]",
        "                                     Google Docs/Word → CriticMarkup, including comments",
      ].join("\n"),
    });
  });

  test("after `--`, --help is text for the verb", () => {
    expect(parse(["reply", "hmm", "--", "--help"])).toEqual({ kind: "agent", verb: "reply", args: ["hmm", "--", "--help"] });
  });
});
