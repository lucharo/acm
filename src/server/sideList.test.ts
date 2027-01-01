import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentId } from "./frontDoor";
import { startLauncherServer, type AcmLauncherServer } from "./launcher";
import { addDocuments, createProject } from "./projects";
import { readSideList } from "./sideList";

let root: string;
let home: AcmLauncherServer;
let origin: string;
const savedConfig = process.env.XDG_CONFIG_HOME;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "acm-side-")));
  process.env.XDG_CONFIG_HOME = join(root, "config");
  createProject({ name: "Paper", folder: join(root, "paper") });
  home = startLauncherServer({ cwd: root, port: 0, openDocument: async () => 0 });
  origin = `http://127.0.0.1:${home.port}`;
});
afterEach(() => {
  home.stop();
  if (savedConfig === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedConfig;
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, text: string): string {
  const file = join(root, path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
  return file;
}
const post = (path: string, body: unknown) =>
  fetch(`${origin}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const listed = async (path: string) => (await fetch(`${origin}/api/side-list?document=${documentId(path)}`)).json();

describe("the list beside a document", () => {
  test("holds its project's documents by name, with the open one and an agent's marked", async () => {
    const draft = write("paper/draft-10.md", "# Same title\n\nTwo words.");
    const first = write("paper/draft-2.md", "# Same title");
    const elsewhere = write("repo/appendix.md", "One");
    addDocuments("Paper", [elsewhere]);

    const list = await readSideList(documentId(draft), [first]);
    expect(list!.documents.map(({ title, url, words, current, agent }) => [title, url!.split("?")[0], words, current, agent])).toEqual([
      ["appendix", `/d/${documentId(elsewhere)}/`, 1, false, false],
      ["draft-2", `/d/${documentId(first)}/`, 2, false, true],
      ["draft-10", `/d/${documentId(draft)}/`, 4, true, false],
    ]);
  });

  test("in two projects, a document shows the one it was opened from, and so do its neighbours", async () => {
    const draft = write("paper/draft.md", "");
    createProject({ name: "Another", folder: join(root, "another") });
    addDocuments("Another", [draft]);

    const from = async (project: string) => (await readSideList(documentId(draft), [], project))!;
    expect([(await from("Paper")).name, (await from("Another")).name, (await from("Neither")).name]).toEqual(["Paper", "Another", "Another"]);
    expect((await from("Paper")).documents[0].url).toBe(`/d/${documentId(draft)}/?project=Paper`);
  });

  test("a file reached by its other name is still the project's, with its agent", async () => {
    const draft = write("repo/draft.md", "");
    mkdirSync(join(root, "paper"), { recursive: true });
    symlinkSync(draft, join(root, "paper", "link.md"));

    const [document] = (await readSideList(documentId(draft), [draft]))!.documents;
    expect([document.title, document.current, document.agent]).toEqual(["link", true, true]);
  });

  test("a note opened from it is in the same project, titled by how it starts", async () => {
    const note = write("paper/notes/ask.md", "- Who drafts by hand?\nAsk them.");
    write("paper/notes/end.md", "# Endings\n\nCome back to it.");

    expect((await listed(note)).notes.map((item: { title: string; current: boolean }) => [item.title, item.current])).toEqual([
      ["Endings", false],
      ["Who drafts by hand?", true],
    ]);
  });

  test("a document in no project has none; one that has gone stays listed with nowhere to go", async () => {
    expect(await listed(write("loose.md", ""))).toBeNull();

    const draft = write("paper/draft.md", "");
    const gone = write("gone.md", "");
    addDocuments("Paper", [gone]);
    rmSync(gone);
    const { documents } = await listed(draft);
    expect(documents.find((item: { title: string }) => item.title === "gone").url).toBeNull();
  });
});

describe("adding to it", () => {
  test("a link joins links.md, after what is there", async () => {
    const draft = write("paper/draft.md", "");
    const links = write("paper/sources/links.md", "# Links\n\n- [Calm](https://calmtech.com): the idea");
    expect((await post("/api/projects/sources", { project: "Paper", text: "https://www.example.org/a: the\nsecond" })).status).toBe(200);

    expect(readFileSync(links, "utf8")).toBe("# Links\n\n- [Calm](https://calmtech.com): the idea\n- https://www.example.org/a: the second\n");
    expect((await listed(draft)).sources).toEqual([
      { title: "Calm", url: "https://calmtech.com", why: "the idea", from: "calmtech.com" },
      { title: "example.org/a", url: "https://www.example.org/a", why: "the second", from: "example.org" },
    ]);
  });

  test("what is not a web link is refused, and nothing is written", async () => {
    const refused = await post("/api/projects/sources", { project: "Paper", text: "javascript:alert(1)" });

    expect([refused.status, (await refused.json()).error]).toEqual([400, "Paste a link that starts with http:// or https://."]);
    expect(await Bun.file(join(root, "paper", "sources", "links.md")).exists()).toBe(false);
  });

  test("each note gets a file of its own, even when two start alike", async () => {
    for (const end of ["one", "two"]) {
      await post("/api/projects/notes", { project: "Paper", text: `The end should go back to the ${end}` });
    }
    const read = (name: string) => readFileSync(join(root, "paper", "notes", name), "utf8");
    expect([read("the-end-should-go-back-to.md"), read("the-end-should-go-back-to-2.md")]).toEqual([
      "The end should go back to the one\n",
      "The end should go back to the two\n",
    ]);
  });
});

test("a source file is shown or saved, and nothing outside the project's sources is served", async () => {
  write("paper/draft.md", "private");
  write("paper/sources/paper.pdf", "%PDF");
  write("paper/sources/saved.html", "<script>1</script>");
  const ask = (file: string) => fetch(`${origin}/api/source?${new URLSearchParams({ project: "Paper", file })}`);

  const [pdf, page] = [await ask("paper.pdf"), await ask("saved.html")];
  expect([pdf.headers.get("content-type"), pdf.headers.get("content-disposition")?.split(";")[0]]).toEqual(["application/pdf", "inline"]);
  expect(page.headers.get("content-disposition")).toStartWith("attachment;");
  expect((await ask("../draft.md")).status).toBe(404);
});
