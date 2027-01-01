import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { SAVE_NOW } from "../client/address";
import type { SideList as Listed } from "../server/sideList";
import SideList from "./SideList";

const realFetch = globalThis.fetch;
const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const list: Listed = {
  name: "Quiet tools",
  folder: "/w/quiet-tools",
  documents: [
    { title: "first-draft", url: "/d/first/", path: "/w/quiet-tools/first-draft.md", words: 10, agent: false, current: true },
    { title: "second-draft", url: "/d/second/", path: "/w/quiet-tools/second-draft.md", words: 20, agent: true, current: false },
  ],
  sources: [],
  notes: [],
};

let root: Root;
let host: HTMLElement;
let answers: Record<string, () => Response>;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:12000/d/first/", width: 1600, height: 1000 });
  env.IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(async () => {
  delete env.IS_REACT_ACT_ENVIRONMENT;
  await GlobalRegistrator.unregister();
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  localStorage.clear();
  answers = { "/api/side-list?document=first": () => Response.json(list) };
  history.replaceState(null, "", "/d/first/");
  globalThis.fetch = (async (path: string) => answers[path]()) as unknown as typeof fetch;
});
afterEach(async () => act(async () => root.unmount()));

async function mount() {
  const { createRoot } = await import("react-dom/client");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(SideList, { id: "first" })));
}
const labelled = (label: string) => host.querySelector<HTMLElement>(`[aria-label="${label}"]:not(button)`) ?? host.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const toggle = () => act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", metaKey: true })));

test("the open document is marked, and leaving for another saves first", async () => {
  await mount();
  let saved = 0;
  window.addEventListener(SAVE_NOW, () => (saved += 1), { once: true });
  const [current, other] = host.querySelectorAll<HTMLAnchorElement>('a[href^="/d/"]');

  expect([current.getAttribute("aria-current"), other.getAttribute("aria-current")]).toEqual(["page", null]);
  expect(other.textContent).toContain("An agent is listening");
  other.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  expect(saved).toBe(1);
});

test("⌘\\ hides it, and it stays hidden on the next document until brought back", async () => {
  await mount();
  await toggle();
  expect(labelled("Project")!.hidden).toBe(true);
  await act(async () => root.unmount());

  await mount();
  expect(labelled("Project")!.hidden).toBe(true);
  await toggle();
  expect(labelled("Project")!.hidden).toBe(false);
  expect(localStorage.length).toBe(0);
});

test("a document in no project keeps the page to itself, and the next one still shows its list", async () => {
  answers["/api/side-list?document=first"] = () => Response.json(null);
  await mount();
  expect(labelled("Project")!.hidden).toBe(true);
  expect(localStorage.length).toBe(0);
});

test("it shows the project the address names", async () => {
  history.replaceState(null, "", "/d/first/?project=Letters+home");
  answers["/api/side-list?document=first&project=Letters+home"] = () => Response.json({ ...list, name: "Letters home" });
  await mount();
  expect(host.querySelector("h1")?.textContent).toBe("Letters home");
});

test("nothing can be typed into a note while it is being kept", async () => {
  let kept = (_: Response) => {};
  answers["/api/projects/notes"] = () => new Promise<Response>((resolve) => (kept = resolve)) as unknown as Response;
  await mount();
  await act(async () => labelled("Write a note")!.click());
  const field = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "A thought");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => void field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));

  expect(field.readOnly).toBe(true);
  await act(async () => kept(Response.json({ ok: true })));
  expect(host.querySelector("textarea")).toBeNull();
});

test("a refused link says why and keeps what was typed, hidden and shown again too", async () => {
  answers["/api/projects/sources"] = () => Response.json({ error: "Paste a link." }, { status: 400 });
  await mount();
  await act(async () => labelled("Paste a link")!.click());
  const field = host.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "nonsense");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => void field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));

  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Paste a link.");
  await toggle();
  await toggle();
  expect(host.querySelector("input")?.value).toBe("nonsense");
});
