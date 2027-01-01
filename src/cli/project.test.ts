import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseInvocation } from "./invocation";
import { parseProject } from "./project";
import { isAgentVerb } from "./verbs";

describe("acm project parsing", () => {
  test("each command", () => {
    expect(
      [
        [],
        ["--json"],
        ["show", "Paper", "--json"],
        ["new", "My paper", "--folder", "drafts", "--about", "On reading"],
        ["add", "Paper", "a.md", "b.md"],
        ["remove", "Paper"],
        ["add", "Paper", "--", "-draft.md"],
      ].map(parseProject),
    ).toEqual([
      { action: "list", json: false },
      { action: "list", json: true },
      { action: "show", name: "Paper", json: true },
      { action: "new", name: "My paper", folder: "drafts", about: "On reading" },
      { action: "add", name: "Paper", files: ["a.md", "b.md"] },
      { action: "remove", name: "Paper", files: [] },
      { action: "add", name: "Paper", files: ["-draft.md"] },
    ]);
  });

  test("refuses what it does not understand", () => {
    const refusals: [string[], string][] = [
      [["rename", "Paper"], "unknown command rename (use list, show, new, add or remove)"],
      [["constructor"], "unknown command constructor (use list, show, new, add or remove)"],
      [["list", "Paper"], "list: takes no name"],
      [["show"], "show: name the project"],
      [["add", "Paper"], "add: name the documents to add"],
      [["new", "My", "paper"], "new: takes one name; put a name with spaces in quotes"],
      [["new", "Paper", "--folder"], "new: --folder requires a folder"],
      [["new", "Paper", "--about", "--folder"], "new: --about requires some text"],
      [["add", "Paper", "a.md", "--json"], "add: unknown option --json"],
    ];
    expect(refusals.map(([argv]) => parseProject(argv))).toEqual(refusals.map(([, error]) => ({ error })));
  });

  test("its help is its own lines, with no document options", () => {
    const help = parseInvocation(["project", "add", "--help"], isAgentVerb);
    expect(help).toEqual({ kind: "verb-help", text: expect.stringContaining("acm project remove <name>") });
    expect((help as { text: string }).text).not.toContain("--doc");
    expect(parseInvocation(["project", "show", "--", "--help"], isAgentVerb)).toEqual({
      kind: "project",
      command: { action: "show", name: "--help", json: false },
    });
  });
});

describe("acm project from the shell", () => {
  let dir: string;
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "acm-project-cli-")));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const acm = (...args: string[]) => {
    const run = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../../cli.ts"), "project", ...args], {
      cwd: dir,
      env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, "config") },
    });
    return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
  };

  test("from an empty list to a project with a document in it, and back", () => {
    const folder = join(dir, "Documents", "writing", "my-paper");
    const draft = join(dir, "draft.md");
    writeFileSync(draft, "# Draft\n\nOne two.\n");

    expect(acm()).toEqual({ code: 0, out: 'No projects yet. Start one: acm project new "My article"\n', err: "" });
    expect(acm("new", "My paper", "--about", "On reading")).toEqual({ code: 0, out: `Created "My paper" in ${folder}\n`, err: "" });
    expect(acm("add", "my paper", "draft.md")).toEqual({ code: 0, out: `Added ${draft}\n`, err: "" });
    expect(acm("show", "My paper")).toEqual({
      code: 0,
      out: `My paper\nOn reading\n${folder}\n\nDocuments\n  ${draft}  3 words\n`,
      err: "",
    });
    expect(JSON.parse(acm("--json").out)).toEqual([{ id: 1, name: "My paper", about: "On reading", folder }]);
    expect(acm("remove", "My paper")).toEqual({ code: 0, out: `Forgot "My paper". Its files stay in ${folder}\n`, err: "" });
  });

  test("a refusal goes to stderr and exits 1", () => {
    expect(acm("show", "Nothing")).toEqual({ code: 1, out: "", err: 'acm project: There is no project called "Nothing".\n' });
  });
});
