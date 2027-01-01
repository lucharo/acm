import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement } from "react";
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
  const page = "---\ntitle: x\n---\n## Points\n- *one*\n- [two](https://x.y)\n\n> A **quoted** line , with a gap.\n\n![a picture](a.png)";
  const drawn = [page, page.replaceAll("\n", "\r\n")].map((source) => text(renderToStaticMarkup(createElement(PagePreview, { text: source }))));

  const expected = "|Points|•  one|•  two|A quoted line, with a gap.|";
  expect(drawn).toEqual([expected, expected]);
});

describe("coming back to the home page", () => {
  const realFetch = globalThis.fetch;
  beforeAll(() => {
    GlobalRegistrator.register();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });
  afterAll(async () => {
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    await GlobalRegistrator.unregister();
    globalThis.fetch = realFetch;
  });

  test("shows what was written and opened meanwhile", async () => {
    let home: Home | null = { shelves: [], loose: [] };
    globalThis.fetch = (async () => (home ? Response.json(home) : Response.json({ error: "busy" }, { status: 400 }))) as unknown as typeof fetch;
    const { createRoot } = await import("react-dom/client");
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Launcher, { session: { mode: "launcher", cwd: "/w", recent: [] } })));
      expect(container.textContent).toContain("A project keeps the drafts");

      home = null;
      await act(async () => void window.dispatchEvent(new Event("pageshow")));
      expect(container.textContent).toContain("Your projects could not be read: busy");

      home = { shelves: [shelf], loose };
      await act(async () => void window.dispatchEvent(new Event("focus")));
      expect(container.textContent).toContain("Reading on screens");
      expect(container.textContent).toContain("letter.md");
      expect(container.textContent).not.toContain("could not be read");

      // A slow answer that a later one has overtaken changes nothing.
      let answerLate = (_: Response) => {};
      const quick = globalThis.fetch;
      globalThis.fetch = (() => new Promise<Response>((resolve) => (answerLate = resolve))) as unknown as typeof fetch;
      await act(async () => void window.dispatchEvent(new Event("focus")));
      globalThis.fetch = quick;
      await act(async () => void window.dispatchEvent(new Event("focus")));
      await act(async () => answerLate(Response.json({ shelves: [], loose: [] })));
      expect(container.textContent).toContain("Reading on screens");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
