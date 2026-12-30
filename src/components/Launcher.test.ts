import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { Home, Shelf } from "../server/projects";
import Launcher from "./Launcher";
import PagePreview from "./PagePreview";

const shelf: Shelf = {
  id: 1,
  name: "Reading on screens",
  about: "A paper",
  folder: "/w/reading",
  documents: [
    { path: "/w/reading/draft.md", title: "Line length", words: 1, modifiedAt: "2020-01-02T12:00:00.000Z", added: false, agent: true, opening: "# Line length" },
    { path: "/repo/gone.md", title: "gone", words: 0, modifiedAt: null, added: true, agent: false, opening: "" },
  ],
  sources: 1,
  notes: 0,
};
const loose = [{ path: "/w/letter.md", name: "letter.md", openedAt: "2020-01-01T12:00:00.000Z" }];

function render(home: Home | null) {
  return renderToStaticMarkup(
    createElement(Launcher, { session: { mode: "launcher" as const, cwd: "/w", recent: loose }, initialHome: home }),
  );
}
const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");

describe("the home page", () => {
  test("a shelf shows its documents, what it holds, and which one an agent is on", () => {
    const page = text(render({ shelves: [shelf], loose: [] }));

    expect(page).toContain("|Reading on screens|A paper · 1 source|");
    expect(page).toContain("|Line length|draft|1 word · 2 Jan 2020| An agent is listening|");
    expect(page).toContain("|This file has moved or been deleted.|gone|/repo/gone.md|");
    expect(page).toContain("| New document|");
  });

  test("recent files on no shelf come after, each with a way onto one", () => {
    const after = text(render({ shelves: [shelf], loose })).split("Files on their own")[1];

    expect(after).toStartWith("|letter.md|/w · 1 Jan 2020|Add to project|Reading on screens|");
  });

  test("with no project it says what one is, and still lists recent files", () => {
    const page = text(render({ shelves: [], loose }));

    expect(page).toContain("A project keeps the drafts");
    expect(page).toContain("|letter.md|");
    expect(page).not.toContain("Add to project");
  });

  test("claims nothing before the projects are read", () => {
    const page = text(render(null));

    expect(page).not.toContain("A project keeps");
    expect(page).not.toContain("letter.md");
  });
});

test("a small page keeps headings, lists and paragraphs, without their marks", () => {
  const html = renderToStaticMarkup(
    createElement(PagePreview, {
      text: "---\ntitle: x\n---\n## Points\n- *one*\n- [two](https://x.y)\n\n> A **quoted** line , with a gap.\n\n![a picture](a.png)",
    }),
  );

  expect(text(html)).toBe("|Points|•  one|•  two|A quoted line, with a gap.|");
});
