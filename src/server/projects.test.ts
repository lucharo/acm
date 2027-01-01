import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addDocuments,
  createProject,
  folderName,
  listProjects,
  parseLinks,
  ProjectError,
  readProject,
  removeDocuments,
  removeProject,
} from "./projects";

let root: string;
const savedConfig = process.env.XDG_CONFIG_HOME;
const store = () => join(root, "config", "acm", "acm.db");

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "acm-projects-")));
  process.env.XDG_CONFIG_HOME = join(root, "config");
});
afterEach(() => {
  if (savedConfig === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedConfig;
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, text: string, modified?: string): string {
  const file = join(root, path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
  if (modified) utimesSync(file, new Date(modified), new Date(modified));
  return file;
}

describe("the project store", () => {
  test("a new project makes its folder and is listed by name", () => {
    const reading = createProject({ name: " Reading on screens ", about: " A paper ", folder: join(root, "reading") });
    const article = createProject({ name: "Article", folder: join(root, "article") });

    expect(reading).toEqual({ id: 1, name: "Reading on screens", about: "A paper", folder: join(root, "reading") });
    expect(existsSync(reading.folder)).toBe(true);
    expect(listProjects()).toEqual([article, reading]);
  });

  test("a project around a folder that exists leaves its files alone", async () => {
    const draft = write("mine/draft.md", "# Draft\n", "2026-01-02T00:00:00Z");
    createProject({ name: "Mine", folder: join(root, "mine") });

    expect(readFileSync(draft, "utf8")).toBe("# Draft\n");
    expect((await readProject("mine")).documents.map((document) => document.path)).toEqual([draft]);
  });

  test("refuses a second project of the same name, and leaves no folder behind", () => {
    createProject({ name: "Article", folder: join(root, "one") });

    expect(() => createProject({ name: "article", folder: join(root, "two") })).toThrow('already a project called "article"');
    expect(existsSync(join(root, "two"))).toBe(false);
  });

  test("refuses a folder another project has, reached by a link too", () => {
    createProject({ name: "Article", folder: join(root, "one") });
    symlinkSync(join(root, "one"), join(root, "link"));

    expect(() => createProject({ name: "Other", folder: join(root, "link") })).toThrow('already the folder of "Article"');
  });

  test("refuses a file as the folder, and a name with no letters", () => {
    const file = write("file.md", "");

    expect(() => createProject({ name: "Article", folder: file })).toThrow("is a file, not a folder");
    expect(() => createProject({ name: " -- ", folder: join(root, "x") })).toThrow("Give the project a name");
  });

  test("a project name becomes a folder name, accents and other scripts kept", () => {
    expect(["Reading on screens!", "  Año / 2026 ", "読書"].map(folderName)).toEqual(["reading-on-screens", "año-2026", "読書"]);
  });

  test("refuses a store a newer ACM wrote rather than changing it", () => {
    listProjects();
    const db = new Database(store());
    db.run("PRAGMA user_version = 99");
    db.close();

    expect(() => listProjects()).toThrow(ProjectError);
    expect(() => listProjects()).toThrow("newer ACM");
  });

  test("processes that start at once share one store", async () => {
    const script = write(
      "make.ts",
      `import { createProject } from ${JSON.stringify(join(import.meta.dir, "projects.ts"))};
       createProject({ name: process.argv[2], folder: process.argv[3] });`,
    );
    const wanted = Array.from({ length: 6 }, (_, index) => `Project ${index}`);
    const children = wanted.map((name) =>
      Bun.spawn([process.execPath, script, name, join(root, folderName(name))], { env: { ...process.env }, stderr: "pipe" }),
    );
    const results = await Promise.all(children.map(async (child) => [await child.exited, await new Response(child.stderr).text()]));

    expect(results).toEqual(wanted.map(() => [0, ""]));
    expect(listProjects().map((project) => project.name)).toEqual(wanted);
  });
});

describe("documents that live elsewhere", () => {
  test("join a project without moving, once however often they are added", async () => {
    createProject({ name: "Paper", folder: join(root, "paper") });
    const draft = write("repo/draft.md", "# A {++better ++}title\n\nTwo words.\n", "2026-02-01T00:00:00Z");
    addDocuments("paper", [draft]);
    addDocuments("paper", [draft]);

    expect((await readProject("Paper")).documents).toEqual([
      { path: draft, title: "A better title", words: 5, modifiedAt: "2026-02-01T00:00:00.000Z", added: true },
    ]);
  });

  test("a document already in the project's folder is not listed twice", async () => {
    createProject({ name: "Paper", folder: join(root, "paper") });
    const elsewhere = write("repo/draft.md", "text", "2026-02-01T00:00:00Z");
    addDocuments("Paper", [elsewhere]);
    const own = join(root, "paper", "draft.md");
    addDocuments("Paper", [write("paper/draft.md", "text", "2026-02-02T00:00:00Z")]);

    expect((await readProject("Paper")).documents.map(({ path, added }) => [path, added])).toEqual([
      [own, false],
      [elsewhere, true],
    ]);
  });

  test("a document that has gone is shown as missing, and can be taken out", async () => {
    createProject({ name: "Paper", folder: join(root, "paper") });
    const draft = write("repo/draft.md", "# Draft");
    addDocuments("Paper", [draft]);
    renameSync(draft, join(root, "moved.md"));

    expect((await readProject("Paper")).documents).toEqual([
      { path: draft, title: "draft", words: 0, modifiedAt: null, added: true },
    ]);
    removeDocuments("Paper", [draft]);
    expect((await readProject("Paper")).documents).toEqual([]);
  });

  test("a document can be taken out by its old path once that is a link to its new one", async () => {
    createProject({ name: "Paper", folder: join(root, "paper") });
    const draft = write("repo/draft.md", "# Draft");
    addDocuments("Paper", [draft]);
    renameSync(draft, join(root, "moved.md"));
    symlinkSync(join(root, "moved.md"), draft);

    removeDocuments("Paper", [draft]);
    expect((await readProject("Paper")).documents).toEqual([]);
  });

  test("a file given by two names joins once and leaves by either, both at once too", async () => {
    createProject({ name: "Paper", folder: join(root, "paper") });
    const draft = write("repo/draft.md", "# Draft");
    const link = join(root, "repo", "link.md");
    symlinkSync(draft, link);
    const paths = async () => (await readProject("Paper")).documents.map((document) => document.path);

    addDocuments("Paper", [link, draft]);
    expect(await paths()).toEqual([link]);
    removeDocuments("Paper", [draft, link]);
    expect(await paths()).toEqual([]);
  });

  test("a Markdown name for a file that has another keeps the name ACM can open", async () => {
    createProject({ name: "Paper", folder: join(root, "paper") });
    const link = join(root, "draft.md");
    symlinkSync(write("paper/plain.txt", "Plain"), link);

    addDocuments("Paper", [link]);
    expect((await readProject("Paper")).documents.map((document) => document.path)).toEqual([link]);
  });

  test("refuses a file that is not there, one that is not Markdown, and an unknown project", () => {
    createProject({ name: "Paper", folder: join(root, "paper") });
    const pdf = write("a.pdf", "");
    const draft = write("a.md", "");

    expect(() => addDocuments("Paper", [join(root, "none.md")])).toThrow("no such document");
    expect(() => addDocuments("Paper", [pdf])).toThrow("must use .md or .markdown");
    expect(() => addDocuments("Papre", [draft])).toThrow('no project called "Papre"');
  });

  test("taking out a document says why when it cannot", () => {
    createProject({ name: "Paper", folder: join(root, "paper") });
    const own = write("paper/draft.md", "");
    const other = write("other.md", "");

    expect(() => removeDocuments("Paper", [own])).toThrow("Move the file out");
    expect(() => removeDocuments("Paper", [other])).toThrow('is not in "Paper"');
  });

  test("a list with one refusal in it changes nothing", async () => {
    createProject({ name: "Paper", folder: join(root, "paper") });
    const [first, second] = [write("a.md", "a", "2026-01-02T00:00:00Z"), write("b.md", "b", "2026-01-01T00:00:00Z")];

    expect(() => addDocuments("Paper", [first, join(root, "none.md")])).toThrow("no such document");
    expect((await readProject("Paper")).documents).toEqual([]);
    expect(addDocuments("Paper", [first, second])).toEqual([first, second]);
    expect(() => removeDocuments("Paper", [first, write("c.md", "")])).toThrow('c.md is not in "Paper"');
    expect((await readProject("Paper")).documents.map((document) => document.path)).toEqual([first, second]);
  });

  test("a link in the project's folder and the file it names are one document", async () => {
    createProject({ name: "Paper", folder: join(root, "paper") });
    const draft = write("repo/draft.md", "# Draft");
    symlinkSync(draft, join(root, "paper", "draft.md"));
    addDocuments("Paper", [draft]);

    expect((await readProject("Paper")).documents.map(({ path, added }) => [path, added])).toEqual([
      [join(root, "paper", "draft.md"), false],
    ]);
  });

  test("forgetting a project keeps every file and frees its name and folder", async () => {
    const folder = join(root, "paper");
    createProject({ name: "Paper", folder });
    const own = write("paper/draft.md", "own");
    const other = write("other.md", "other");
    addDocuments("Paper", [other]);
    removeProject("paper");

    expect(listProjects()).toEqual([]);
    expect([own, other].map((path) => readFileSync(path, "utf8"))).toEqual(["own", "other"]);
    createProject({ name: "Paper", folder });
    expect((await readProject("Paper")).documents.map((document) => document.path)).toEqual([own]);
  });
});

describe("what a project holds", () => {
  test("documents newest first, sources and notes, and nothing else in the folder", async () => {
    const folder = join(root, "p");
    createProject({ name: "P", folder });
    const old = write("p/old.md", "no heading here", "2026-01-01T00:00:00Z");
    const recent = write("p/recent.markdown", "## Recent \n\nwords", "2026-03-01T00:00:00Z");
    write("p/data.csv", "a,b");
    write("p/.hidden.md", "x");
    write("p/deeper/inside.md", "x");
    write("p/sources/links.md", "# Links\n\n- [Calm](https://calmtech.com): where the idea comes from\n");
    const pdf = write("p/sources/paper.pdf", "%PDF");
    write("p/notes/ending.put-away.md", "what was put away from the note");
    const note = write("p/notes/ending.md", "# Ending ideas\n\nCome back to the pencil?\n");

    expect(await readProject("P")).toEqual({
      id: 1,
      name: "P",
      about: "",
      folder,
      documents: [
        { path: recent, title: "Recent", words: 2, modifiedAt: "2026-03-01T00:00:00.000Z", added: false },
        { path: old, title: "old", words: 3, modifiedAt: "2026-01-01T00:00:00.000Z", added: false },
      ],
      sources: [
        { title: "Calm", url: "https://calmtech.com", why: "where the idea comes from" },
        { title: "paper.pdf", path: pdf, why: "" },
      ],
      notes: [{ path: note, title: "Ending ideas", text: "# Ending ideas\n\nCome back to the pencil?\n" }],
    });
  });

  test("a note or links file that names nothing is left out, and the rest is shown", async () => {
    createProject({ name: "P", folder: join(root, "p") });
    const kept = write("p/notes/kept.md", "Kept");
    symlinkSync(join(root, "gone.md"), join(root, "p", "notes", "gone.md"));
    write("p/sources/paper.pdf", "%PDF");
    symlinkSync(join(root, "gone.md"), join(root, "p", "sources", "links.md"));

    const { notes, sources } = await readProject("P");
    expect(notes).toEqual([{ path: kept, title: "Kept", text: "Kept" }]);
    expect(sources.map((source) => source.title)).toEqual(["paper.pdf"]);
  });

  test("a link to a folder is not a document, and a file with two names is one", async () => {
    createProject({ name: "P", folder: join(root, "p") });
    const draft = write("p/draft.md", "Draft");
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(root, "p", "archive.md"));
    symlinkSync(draft, join(root, "p", "also-draft.md"));
    write("p/plain.txt", "Plain");
    symlinkSync(join(root, "p", "plain.txt"), join(root, "p", "plain.md"));
    mkdirSync(join(root, "p", "sources", "links.md"), { recursive: true });

    const paths = (await readProject("P")).documents.map((document) => document.path);
    expect(paths.sort()).toEqual([draft, join(root, "p", "plain.md")]);
  });

  test("a file named notes or sources is not theirs, and the documents are still shown", async () => {
    createProject({ name: "P", folder: join(root, "p") });
    const draft = write("p/draft.md", "");
    write("p/notes", "");
    write("p/sources", "");

    const { documents, sources, notes } = await readProject("P");
    expect([documents.map((document) => document.path), sources, notes]).toEqual([[draft], [], []]);
  });

  test("links.md may be a link to another file", async () => {
    createProject({ name: "P", folder: join(root, "p") });
    symlinkSync(write("p/sources/refs.md", "- https://calmtech.com"), join(root, "p", "sources", "links.md"));

    expect((await readProject("P")).sources.map((source) => source.url)).toEqual(["https://calmtech.com"]);
  });

  test("a line of links.md is a link and why it matters", () => {
    expect(
      parseLinks(
        [
          "# Links",
          "- [Interrupted work](https://ics.uci.edu/a_(1).pdf) - the key number",
          "* https://example.com/x?y=1: bare address",
          "[No reason](<https://example.com>)",
          "- a line with no link",
        ].join("\n"),
      ),
    ).toEqual([
      { title: "Interrupted work", url: "https://ics.uci.edu/a_(1).pdf", why: "the key number" },
      { title: "https://example.com/x?y=1", url: "https://example.com/x?y=1", why: "bare address" },
      { title: "No reason", url: "https://example.com", why: "" },
    ]);
  });
});
