// The bars beside the page and the list they open (#135): when they show, and how the
// list closes. Where the page is read is the editor's part and is not tested here.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act, useState } from "react";
import type { Root } from "react-dom/client";

import { documentHeadings } from "../lib/headings";
import Toc from "./Toc";

let registeredDom = false;
let createRoot: typeof import("react-dom/client").createRoot;
let root: Root;
let host: HTMLElement;
let jumps: number[];
const realObserver = globalThis.ResizeObserver;
const source = "# Hills\n\nText.\n\n## Food\n\nText.\n";

/** Lays the column out `width` wide, which the test page has no layout to do. The open list
 *  is 400 wide. */
function layOut(width: number) {
  Object.defineProperty(HTMLDivElement.prototype, "offsetWidth", { value: 400, configurable: true });
  globalThis.ResizeObserver = class {
    constructor(private readonly changed: () => void) {}
    observe(el: Element) {
      Object.defineProperties(el, {
        clientWidth: { value: width, configurable: true },
        clientHeight: { value: 700, configurable: true },
      });
      this.changed();
    }
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof globalThis.document === "undefined") {
    GlobalRegistrator.register();
    registeredDom = true;
  }
  ({ createRoot } = await import("react-dom/client"));
});
afterAll(() => {
  if (registeredDom) GlobalRegistrator.unregister();
});
beforeEach(() => {
  jumps = [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  globalThis.ResizeObserver = realObserver;
  Reflect.deleteProperty(HTMLDivElement.prototype, "offsetWidth");
});

function Page({ text }: { text: string }) {
  const [pinned, setPinned] = useState(false);
  return (
    <>
      <button type="button" id="header" data-toc-toggle onClick={() => setPinned(!pinned)} />
      <textarea />
      <Toc
        view={null}
        headings={documentHeadings(text, [])}
        pinned={pinned}
        onClose={() => setPinned(false)}
        onJump={(from) => jumps.push(from)}
      />
    </>
  );
}
const show = (width: number, text = source) => {
  layOut(width);
  act(() => root.render(<Page text={text} />));
};
const bars = () => host.querySelector<HTMLButtonElement>("[aria-label='Open the table of contents']");
const rows = () => [...host.querySelectorAll<HTMLButtonElement>("button[data-heading]")];
const click = (el: HTMLElement) => act(() => el.click());
const press = (el: Element, key: string, held: KeyboardEventInit = {}) =>
  act(() => void el.dispatchEvent(new KeyboardEvent("keydown", { key, ...held, bubbles: true, cancelable: true })));

describe("the table of contents", () => {
  test("has bars with room beside the page and more than one heading", () => {
    show(200);
    expect(bars()).not.toBeNull();
    show(200, "# Only one\n");
    expect(bars()).toBeNull();
  });

  test("has no bars without room, and the header's button still opens the list", () => {
    show(20);
    expect(bars()).toBeNull();
    click(host.querySelector("#header")!);
    expect(rows().map((row) => row.textContent)).toEqual(["Hills", "Food"]);
  });

  test("pressed open, it takes the keyboard, and Escape gives it back to the bars", () => {
    show(200);
    click(bars()!);
    expect(document.activeElement).toBe(rows()[0]!);
    press(rows()[0]!, "ArrowDown");
    expect(document.activeElement).toBe(rows()[1]!);
    press(rows()[1]!, "Escape");
    expect(rows()).toEqual([]);
    expect(document.activeElement).toBe(bars());
  });

  test("kept open by the header's button, Escape closes it from there, but not from a text box", () => {
    show(200);
    const header = host.querySelector<HTMLElement>("#header")!;
    click(header);
    press(host.querySelector("textarea")!, "Escape");
    expect(rows()).toHaveLength(2);
    press(header, "Escape");
    expect(rows()).toEqual([]);
  });

  test("arrows move through it, but not with Alt, which steps through the review", () => {
    show(200);
    click(bars()!);
    act(() => rows()[0]!.focus());
    press(rows()[0]!, "ArrowDown", { altKey: true });
    expect(document.activeElement).toBe(rows()[0]!);
    press(rows()[0]!, "ArrowDown");
    expect(document.activeElement).toBe(rows()[1]!);
  });

  test("Escape leaves it open under what stands over the page", () => {
    show(200);
    const header = host.querySelector<HTMLElement>("#header")!;
    click(header);
    const sheet = host.appendChild(document.createElement("div"));
    for (const [name, value] of [["aria-modal", "true"], ["data-over-page", ""]] as const) {
      sheet.setAttribute(name, value);
      press(header, "Escape");
      expect(rows()).toHaveLength(2);
      sheet.removeAttribute(name);
    }
    sheet.remove();
    press(header, "Escape");
    expect(rows()).toEqual([]);
  });

  test("with no bars to give the focus back to, Escape gives it to the header's button", () => {
    show(20);
    const header = host.querySelector<HTMLElement>("#header")!;
    click(header);
    act(() => rows()[1]!.focus());
    press(rows()[1]!, "Escape");
    expect(document.activeElement).toBe(header);
  });

  test("open under the pointer, it gives the focus back when the pointer goes", () => {
    show(200);
    const nav = host.querySelector("nav")!;
    const pointer = (type: string) =>
      act(() => void nav.dispatchEvent(new PointerEvent(type, { pointerType: "mouse", bubbles: true })));
    pointer("pointerover");
    act(() => rows()[1]!.focus());
    pointer("pointerout");
    expect(rows()).toEqual([]);
    expect(document.activeElement).toBe(bars());
  });

  test.each([20, 200])("where it covers the text, it closes after a jump (%i wide)", (width) => {
    show(width);
    click(host.querySelector("#header")!);
    act(() => rows()[1]!.focus());
    click(rows()[1]!);
    expect(jumps).toEqual([source.indexOf("## Food")]);
    expect(rows()).toEqual([]);
    expect(document.activeElement).toBe(bars() ?? host.querySelector("#header"));
  });

  test("beside the text, the one the header's button opened stays after a jump", () => {
    const wide = window.matchMedia;
    window.matchMedia = (() => ({ matches: true })) as never; // a page with a pointer
    show(500);
    click(host.querySelector("#header")!);
    click(rows()[1]!);
    window.matchMedia = wide;
    expect(rows()).toHaveLength(2);
  });
});
