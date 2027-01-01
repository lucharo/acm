// What the page tells a host as it is used, drawn in happy-dom at a hosted address.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { EditorState } from "@codemirror/state";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { SaveState } from "../client/useDocSync";
import { dropUnposted, keepUnposted } from "../lib/unposted";

const PATH = "/docs/allotment.md";
const DOC = "One\n\nTwo\n\nThree\n";
const registered = typeof document !== "undefined";
const wait = (ms: number) => act(() => new Promise((done) => setTimeout(done, ms)));

beforeAll(() => {
  if (!registered) GlobalRegistrator.register({ url: "http://127.0.0.1:12005/?host=fluide" });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(async () => {
  if (!registered) await GlobalRegistrator.unregister();
});

test("the address says what is saved and what is typed as it changes, and nothing once the page has gone", async () => {
  const { createRoot } = await import("react-dom/client");
  const { EditorView } = await import("@codemirror/view");
  // (whether there is a host is read from the address once, as the module loads)
  const hosted = "./host?hosted";
  const { useHostReport } = (await import(hosted)) as typeof import("./host");
  const view = new EditorView({ state: EditorState.create({ doc: DOC }), parent: document.body });
  const Page = ({ state }: { state: SaveState }) => (useHostReport(view, PATH, DOC, state, true), null);
  const root = createRoot(document.createElement("div"));
  const draw = (state: SaveState) => act(() => root.render(createElement(Page, { state })));
  const said = () => new URLSearchParams(location.hash.slice(1));

  draw("saved");
  await wait(400);
  expect(said().get("acm")).toBe("saved");
  expect(said().get("line")).toBe("1");
  draw("saving");
  expect(said().get("acm")).toBe("saving");
  keepUnposted(PATH, { key: "a", text: "half a reply", mode: "reply", quote: "", spot: null });
  expect(said().get("typing")).toBe("1");
  dropUnposted(PATH, "a");
  expect(said().get("typing")).toBe("0");

  act(() => root.unmount());
  keepUnposted(PATH, { key: "a", text: "half a reply", mode: "reply", quote: "", spot: null });
  await wait(400);
  expect(said().get("typing")).toBe("0");
  dropUnposted(PATH, "a");
  view.destroy();
});
