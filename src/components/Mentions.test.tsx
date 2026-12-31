// The `@` list in a comment box, driven through the box's own events.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import { handleCommentKey } from "./commentKeys";
import MentionTextarea, { CommentText, MentionContext } from "./Mentions";

let registeredDom = false;
let createRoot: typeof import("react-dom/client").createRoot;
let root: Root;
let host: HTMLElement;
let calls: string[];

const PEOPLE = {
  people: [
    { name: "codex", listening: true },
    { name: "claude", listening: false },
  ],
  names: ["codex", "claude", "Sam"],
};

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof globalThis.document === "undefined") {
    GlobalRegistrator.register();
    registeredDom = true;
  }
  ({ createRoot } = await import("react-dom/client"));
  // happy-dom has no execCommand; a browser types the text over the selection.
  document.execCommand = (_command, _ui, text = "") => {
    const { value, selectionStart, selectionEnd } = box();
    setBox(value.slice(0, selectionStart) + text + value.slice(selectionEnd), selectionStart + text.length);
    return true;
  };
});
afterAll(() => {
  if (registeredDom) GlobalRegistrator.unregister();
});
beforeEach(() => {
  calls = [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function Box({ mentions }: { mentions?: boolean }) {
  const [text, setText] = useState("");
  return (
    <MentionContext value={PEOPLE}>
      <MentionTextarea
        value={text}
        onText={setText}
        mentions={mentions}
        onKeyDown={(e) =>
          handleCommentKey(e, () => calls.push(`post ${text}`), () => calls.push("post-done"), () => calls.push("cancel"))
        }
      />
    </MentionContext>
  );
}
const box = () => host.querySelector("textarea")!;
const setBox = (value: string, caret: number) => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), value);
  box().setSelectionRange(caret, caret);
  box().dispatchEvent(new Event("input", { bubbles: true }));
};
const type = (value: string) =>
  act(() => {
    box().focus();
    setBox(value, value.length);
  });
const select = (start: number, end: number) =>
  act(() => {
    box().setSelectionRange(start, end);
    box().dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
  });
const press = (key: string, mods: KeyboardEventInit = {}) =>
  act(() => {
    box().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods }));
  });
const rows = () => [...host.querySelectorAll("[role=option]")].map((el) => el.textContent);
const chosen = () => host.querySelector("[aria-selected=true]")?.textContent;

describe("the @ list", () => {
  test("arrows move and wrap, Enter picks without posting, and Enter posts once the list is closed", () => {
    act(() => root.render(<Box />));
    type("heya @");
    expect(rows()).toEqual(["codexlistening", "claude"]);
    press("ArrowDown");
    expect(chosen()).toBe("claude");
    press("ArrowDown");
    press("ArrowUp");
    expect(chosen()).toBe("claude");

    press("Enter");
    expect(box().value).toBe("heya @claude ");
    expect(rows()).toEqual([]);
    expect(calls).toEqual([]);

    press("Enter");
    expect(calls).toEqual(["post heya @claude "]);
  });

  test("Tab picks and a click picks", () => {
    act(() => root.render(<Box />));
    type("@cl");
    press("Tab");
    expect(box().value).toBe("@claude ");
    type("@claude and @");
    act(() => host.querySelector<HTMLElement>("[role=option]")!.click());
    expect(box().value).toBe("@claude and @codex ");
  });

  test("Esc closes only the list; the next Esc is the box's, and another @ lists again", () => {
    act(() => root.render(<Box />));
    type("@c");
    press("Escape");
    expect([rows(), calls, box().value]).toEqual([[], [], "@c"]);
    type("@cl");
    expect(rows()).toEqual([]);
    type("@cl or @");
    expect(rows()).toHaveLength(2);
    press("Escape");
    press("Escape");
    expect(calls).toEqual(["cancel"]);
  });

  test("typing over a closed @ lists again, and typing before one leaves it closed", () => {
    act(() => root.render(<Box />));
    type("@c");
    press("Escape");
    select(0, 2);
    act(() => setBox("@", 1));
    expect(rows()).toHaveLength(2);

    press("Escape");
    select(0, 0);
    act(() => setBox("a @", 2));
    select(3, 3);
    expect(rows()).toEqual([]);
  });

  test("the posting shortcuts still post with the list open", () => {
    act(() => root.render(<Box />));
    type("ask @cl");
    press("Enter", { ctrlKey: true });
    press("Enter", { ctrlKey: true, shiftKey: true });
    expect(calls).toEqual(["post ask @cl", "post-done"]);
  });

  test("a box for replacement text lists nobody", () => {
    act(() => root.render(<Box mentions={false} />));
    type("@");
    expect(rows()).toEqual([]);
  });
});

test("a name stands out in a comment, and one inside a link does not", () => {
  const html = renderToStaticMarkup(
    <MentionContext value={PEOPLE}>
      <CommentText body="@claude see https://x.org/@codex, @Sam" />
    </MentionContext>,
  );
  expect([...html.matchAll(/data-mention="([^"]+)"/g)].map((m) => m[1])).toEqual(["claude", "Sam"]);
});
