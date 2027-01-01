import { describe, expect, test } from "bun:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { detailsFoldField } from "../editor/detailsFold";
import { DetailsMarkup } from "../lib/detailsBlocks";
import { applyHost, hostFragment, isHostKey, lineOfFragment, readHost, unfoldAround } from "./host";

describe("the window around the page", () => {
  test("a page of its own has none", () => {
    expect(readHost("?scheme=dark&c.bg=101010")).toBeNull();
  });

  test("its colours, font and text size are taken from the address", () => {
    const host = readHost("?host=fluide&scheme=dark&c.bg=1f1f1e&c.cm-selection=6fcf8a22&font=Inter%2C%20sans-serif&ui=Geist&size=15")!;
    expect(host.scheme).toBe("dark");
    expect(host.vars).toEqual({
      "--bg": "#1f1f1e",
      "--cm-selection": "#6fcf8a22",
      "--host-font": "Inter, sans-serif",
      "--host-ui": "Geist",
      "--host-size": "15px",
    });
  });

  test.each([
    ["a colour that is a url", "c.bg=url(http%3A%2F%2Fexample.com)"],
    ["a name that is not one of the page's colours", "c.spacing=101010"],
    ["a font that closes the rule", "font=x%3B%7D%20body%7Bdisplay%3Anone"],
    ["a font for the buttons that loads something", "ui=url(http%3A%2F%2Fexample.com)"],
    ["a font that loads something", "font=url(http%3A%2F%2Fexample.com)"],
    ["a text size nobody can read", "size=2"],
    ["a scheme that is neither", "scheme=sepia"],
  ])("%s is left out", (_name, query) => {
    expect(readHost(`?host=fluide&${query}`)).toEqual({ name: "fluide", scheme: null, vars: {} });
  });

  test("a page with no host is left as it is", () => {
    const touched: string[] = [];
    const root = { dataset: {}, style: { setProperty: (name: string) => touched.push(name) } };
    applyHost(root as unknown as HTMLElement, null);
    expect(root.dataset).toEqual({});
    expect(touched).toEqual([]);
  });
});

describe("what the page tells it", () => {
  test.each([
    ["saved", true, "saved"],
    ["saving", true, "saving"],
    ["saved", false, "disconnected"],
    ["unsaved", false, "offline"],
  ] as const)("%s with the server %s reads %s", (state, connected, said) => {
    expect(hostFragment(state, connected, false, 1)).toBe(`#acm=${said}&typing=0&line=1`);
  });

  test("the line it was at is read back from it", () => {
    expect(lineOfFragment(hostFragment("saved", true, true, 42))).toBe(42);
    expect(lineOfFragment("#a-heading")).toBeNull();
    expect(lineOfFragment("")).toBeNull();
  });
});

test("only inside a host are its command palette and settings keys left to it", () => {
  const key = (key: string, more = {}) => ({ key, metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, ...more });
  expect(isHostKey(key("k"), true)).toBe(true);
  expect(isHostKey(key(","), true)).toBe(true);
  expect(isHostKey(key("k"), false)).toBe(false);
  expect(isHostKey(key("s"), true)).toBe(false);
  expect(isHostKey(key("k", { metaKey: false }), true)).toBe(false);
});

test("a page opened again at a line in a closed block opens it; at the block's own title it stays closed", () => {
  const doc = "Top\n\n<details>\n<summary>More</summary>\n\nHidden.\n\n</details>\n";
  const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage, extensions: [DetailsMarkup] }), detailsFoldField] });
  expect(unfoldAround(state, doc.indexOf("Hidden."))).toHaveLength(1);
  expect(unfoldAround(state, doc.indexOf("<details>"))).toHaveLength(0);
});
