import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { history, undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Root } from "react-dom/client";
import { act } from "react";

import { CriticMarkup } from "../editor/criticMarkupParser";
import { documentPreviewExtension } from "../editor/previewMode";
import {
  EDIT_IMAGE_EVENT,
  EDIT_LINK_EVENT,
  EDIT_MATH_EVENT,
} from "../editor/markdownPreview";
import {
  editableImageAtPos,
  editableLinkAtPos,
  editableMathAtPos,
} from "../editor/inlineEditModels";
import InlineEditPopover, { popoverPosition } from "./InlineEditPopover";
import type { ActiveInlinePopover } from "./InlineEditPopover";

let registeredDom = false;
let createRootFn: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof globalThis.document === "undefined") {
    GlobalRegistrator.register();
    registeredDom = true;
  }
  ({ createRoot: createRootFn } = await import("react-dom/client"));
});

let mounted: Array<{ root: Root; host: HTMLElement; view?: EditorView }> = [];

afterEach(() => {
  for (const item of mounted) {
    act(() => item.root.unmount());
    item.view?.destroy();
    item.host.remove();
  }
  mounted = [];
});

afterAll(() => {
  if (registeredDom) GlobalRegistrator.unregister();
});

function createEditor(doc: string): { view: EditorView; host: HTMLElement } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc,
      extensions: [
        history(),
        markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
        documentPreviewExtension(true),
      ],
    }),
  });
  return { view, host };
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function submitForm(host: HTMLElement) {
  const form = host.querySelector("form")!;
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

function mountPopover(
  view: EditorView,
  popover: ActiveInlinePopover,
  onClose: () => void,
  onOpenExternal?: (href: string) => void,
) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRootFn(host);
  act(() => {
    root.render(
      <InlineEditPopover
        view={view}
        popover={popover}
        onClose={onClose}
        onOpenExternal={onOpenExternal}
      />,
    );
  });
  mounted.push({ root, host, view });
  return host;
}

const ANCHOR = { left: 200, right: 320, top: 180, bottom: 204 };

describe("popoverPosition", () => {
  test("places popover below anchor when room exists and flips above near viewport bottom", () => {
    expect(
      popoverPosition(
        { left: 200, right: 300, top: 100, bottom: 124 },
        { width: 320, height: 180 },
        { width: 1280, height: 800 },
      ),
    ).toEqual({ left: 200, top: 132, placement: "below" });

    expect(
      popoverPosition(
        { left: 200, right: 300, top: 700, bottom: 724 },
        { width: 320, height: 180 },
        { width: 1280, height: 800 },
      ),
    ).toEqual({ left: 200, top: 512, placement: "above" });
  });

  test("clamps horizontally within the viewport", () => {
    const pos = popoverPosition(
      { left: 1150, right: 1250, top: 100, bottom: 124 },
      { width: 320, height: 180 },
      { width: 1280, height: 800 },
    );
    expect(pos.left).toBe(1280 - 320 - 12);
  });
});

describe("InlineEditPopover DOM interactions", () => {
  test("link popover edits text + URL in one undoable transaction, supports Open, Unlink, and Escape", () => {
    const doc = "Read [CommonMark](https://spec.commonmark.org/) now.";
    const { view } = createEditor(doc);
    const target = editableLinkAtPos(view.state, doc.indexOf("CommonMark") + 1)!;
    let closed = 0;
    const opened: string[] = [];

    const host = mountPopover(
      view,
      { kind: "link", mode: "edit", target, anchor: ANCHOR, autoFocus: false },
      () => {
        closed += 1;
      },
      (href) => opened.push(href),
    );

    const openBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Open link"]')!;
    expect(openBtn).not.toBeNull();
    act(() => openBtn.click());
    expect(opened).toEqual(["https://spec.commonmark.org/"]);

    const textInput = host.querySelector<HTMLInputElement>('input[aria-label="Link text"]')!;
    const urlInput = host.querySelector<HTMLInputElement>('input[aria-label="Link URL"]')!;

    act(() => {
      setInputValue(textInput, "Spec");
      setInputValue(urlInput, "https://example.org/spec");
    });
    act(() => submitForm(host));

    expect(view.state.doc.toString()).toBe("Read [Spec](https://example.org/spec) now.");
    expect(closed).toBe(1);

    // Single undo restores the original Markdown verbatim.
    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  test("link popover create mode inserts a Markdown link over the selection", () => {
    const doc = "Check guide here.";
    const { view } = createEditor(doc);
    const from = doc.indexOf("guide");
    const to = from + "guide".length;
    let closed = 0;

    const host = mountPopover(
      view,
      {
        kind: "link",
        mode: "create",
        from,
        to,
        initialText: "guide",
        anchor: ANCHOR,
        autoFocus: "url",
      },
      () => {
        closed += 1;
      },
    );

    const urlInput = host.querySelector<HTMLInputElement>('input[aria-label="Link URL"]')!;
    act(() => setInputValue(urlInput, "https://example.org/guide"));
    act(() => submitForm(host));

    expect(view.state.doc.toString()).toBe("Check [guide](https://example.org/guide) here.");
    expect(closed).toBe(1);

    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  test("link popover Unlink replaces the link with plain text in one undoable transaction", () => {
    const doc = "Read [CommonMark](https://spec.commonmark.org/) now.";
    const { view } = createEditor(doc);
    const target = editableLinkAtPos(view.state, doc.indexOf("CommonMark") + 1)!;
    let closed = 0;

    const host = mountPopover(
      view,
      { kind: "link", mode: "edit", target, anchor: ANCHOR, autoFocus: false },
      () => {
        closed += 1;
      },
    );

    const unlinkBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Unlink"]')!;
    act(() => unlinkBtn.click());

    expect(view.state.doc.toString()).toBe("Read CommonMark now.");
    expect(closed).toBe(1);

    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  test("math popover renders live KaTeX preview, applies on submit, cancels on Escape, and undoes cleanly", () => {
    const doc = "Value $x^2$ here.";
    const { view } = createEditor(doc);
    const target = editableMathAtPos(view.state, doc.indexOf("x^2"))!;
    let closed = 0;

    const host = mountPopover(
      view,
      { kind: "math", target, anchor: ANCHOR },
      () => {
        closed += 1;
      },
    );

    expect(host.querySelector(".katex")).not.toBeNull();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="LaTeX expression"]')!;
    expect(input.value).toBe("x^2");

    act(() => setInputValue(input, "\\alpha + 1"));
    expect(host.querySelector(".katex")).not.toBeNull();

    // Escape closes without mutating the document.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(closed).toBe(1);
    expect(view.state.doc.toString()).toBe(doc);

    // Submitting applies in one undoable transaction.
    act(() => submitForm(host));
    expect(view.state.doc.toString()).toBe("Value $\\alpha + 1$ here.");
    expect(closed).toBe(2);

    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  test("image popover edits alt + path and can remove the image in one undoable step", () => {
    const doc = "Look ![Old alt](old.png) here.";
    const { view } = createEditor(doc);
    const target = editableImageAtPos(view.state, doc.indexOf("Old alt"))!;
    let closed = 0;

    const host = mountPopover(
      view,
      { kind: "image", target, anchor: ANCHOR },
      () => {
        closed += 1;
      },
    );

    const altInput = host.querySelector<HTMLInputElement>('input[aria-label="Image alt text"]')!;
    const urlInput = host.querySelector<HTMLInputElement>('input[aria-label="Image path or URL"]')!;

    act(() => {
      setInputValue(altInput, "New alt");
      setInputValue(urlInput, "assets/new.png");
    });
    act(() => submitForm(host));

    expect(view.state.doc.toString()).toBe("Look ![New alt](assets/new.png) here.");
    expect(closed).toBe(1);

    undo(view);
    expect(view.state.doc.toString()).toBe(doc);

    // Remove deletes the image in one undoable transaction.
    const removeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Remove image"]')!;
    act(() => removeBtn.click());
    expect(view.state.doc.toString()).toBe("Look  here.");
    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  test("clicking rendered math widgets and image edit chips dispatches live popover events", () => {
    const doc = "Compute $x^2$ and view ![Diagram](diagram.png) here.";
    const { view, host } = createEditor(doc);
    mounted.push({
      root: { unmount() {} } as unknown as Root,
      host,
      view,
    });

    const mathEvents: unknown[] = [];
    const imageEvents: unknown[] = [];
    view.dom.addEventListener(EDIT_MATH_EVENT, (e) => {
      mathEvents.push((e as CustomEvent).detail);
    });
    view.dom.addEventListener(EDIT_IMAGE_EVENT, (e) => {
      imageEvents.push((e as CustomEvent).detail);
    });

    const mathEl = view.dom.querySelector<HTMLElement>(".cm-math-widget")!;
    expect(mathEl).not.toBeNull();
    mathEl.click();
    expect(mathEvents).toHaveLength(1);
    expect((mathEvents[0] as { target: { latex: string } }).target.latex).toBe("x^2");

    const imgEditBtn = view.dom.querySelector<HTMLButtonElement>(".cm-md-image-edit")!;
    expect(imgEditBtn).not.toBeNull();
    imgEditBtn.click();
    expect(imageEvents).toHaveLength(1);
    expect((imageEvents[0] as { target: { alt: string; url: string } }).target).toMatchObject({
      alt: "Diagram",
      url: "diagram.png",
    });

    // Plain click vs Cmd-click on a link span: Cmd-click must NOT dispatch EDIT_LINK_EVENT.
    const linkEvents: unknown[] = [];
    view.dom.addEventListener(EDIT_LINK_EVENT, (e) => {
      linkEvents.push((e as CustomEvent).detail);
    });
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "See [Docs](https://example.com) now." },
    });
    const linkSpan = view.dom.querySelector<HTMLElement>(".cm-md-link")!;
    expect(linkSpan).not.toBeNull();
    // Cmd-click should not open the edit popover
    linkSpan.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
    expect(linkEvents).toHaveLength(0);
    // Plain click dispatches EDIT_LINK_EVENT with caret in link
    view.dispatch({ selection: { anchor: "See [Do".length } });
    linkSpan.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(linkEvents).toHaveLength(1);
    expect((linkEvents[0] as { target: { text: string; url: string } }).target).toMatchObject({
      text: "Docs",
      url: "https://example.com",
    });
  });

  test("Cmd/Ctrl-clicking an image or math widget inside a link opens the enclosing link", () => {
    const doc = "See [![alt](pic.png)](https://example.com/img) and [$x^2$](https://example.com/math).";
    const { view, host } = createEditor(doc);
    mounted.push({
      root: { unmount() {} } as unknown as Root,
      host,
      view,
    });

    const opened: string[] = [];
    const originalOpen = window.open;
    window.open = ((url?: string | URL) => {
      if (url) opened.push(String(url));
      return null;
    }) as typeof window.open;

    try {
      const mathEvents: unknown[] = [];
      view.dom.addEventListener(EDIT_MATH_EVENT, (e) => mathEvents.push(e));

      const mediaEl = view.dom.querySelector<HTMLElement>(".cm-md-image-media")!;
      expect(mediaEl).not.toBeNull();
      mediaEl.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
      expect(opened).toEqual(["https://example.com/img"]);

      const mathEl = view.dom.querySelector<HTMLElement>(".cm-math-widget")!;
      expect(mathEl).not.toBeNull();
      mathEl.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
      expect(opened).toEqual(["https://example.com/img", "https://example.com/math"]);
      expect(mathEvents).toHaveLength(0);
    } finally {
      window.open = originalOpen;
    }
  });

  test("keeps popover input fields >=16px on touch devices regardless of viewport width", () => {
    const linkDoc = "Read [docs](https://example.com) now.";
    const { view: linkView } = createEditor(linkDoc);
    const linkTarget = editableLinkAtPos(linkView.state, linkDoc.indexOf("docs") + 1)!;
    const linkHost = mountPopover(
      linkView,
      { kind: "link", mode: "edit", target: linkTarget, anchor: ANCHOR, autoFocus: false },
      () => {},
    );
    for (const input of linkHost.querySelectorAll("input")) {
      expect(input.className).toContain("text-base");
      expect(input.className).not.toMatch(/\bsm:text-/);
    }

    const mathDoc = "Inline $x^2$ and\n\n$$\ny = x^2\n$$";
    const { view: mathView } = createEditor(mathDoc);
    const inlineTarget = editableMathAtPos(mathView.state, mathDoc.indexOf("x^2"))!;
    const inlineHost = mountPopover(
      mathView,
      { kind: "math", target: inlineTarget, anchor: ANCHOR },
      () => {},
    );
    const inlineInput = inlineHost.querySelector("input")!;
    expect(inlineInput.className).toContain("text-base");
    expect(inlineInput.className).not.toMatch(/\bsm:text-/);

    const displayTarget = editableMathAtPos(mathView.state, mathDoc.indexOf("y = x^2"))!;
    const displayHost = mountPopover(
      mathView,
      { kind: "math", target: displayTarget, anchor: ANCHOR },
      () => {},
    );
    const textarea = displayHost.querySelector("textarea")!;
    expect(textarea.className).toContain("text-base");
    expect(textarea.className).not.toMatch(/\bsm:text-/);
  });

  test("re-measures popover placement when content grows and constrains height with internal scroll", () => {
    const originalRO = globalThis.ResizeObserver;
    let roCallback: (() => void) | null = null;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        roCallback = () => cb([], this as unknown as ResizeObserver);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

    try {
      const mathDoc = "Eq $x^2$ end.";
      const { view } = createEditor(mathDoc);
      const target = editableMathAtPos(view.state, mathDoc.indexOf("x^2"))!;
      const nearBottom = { left: 200, right: 240, top: 520, bottom: 540 };
      const host = mountPopover(
        view,
        { kind: "math", target, anchor: nearBottom },
        () => {},
      );
      const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(dialog.className).toContain("overflow-y-auto");
      expect(dialog.style.maxHeight).toBe("calc(100vh - 24px)");

      // Simulate the math popover growing taller (e.g. a multiline matrix preview)
      // near the bottom of an 800px viewport so it must flip above the anchor.
      Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
      dialog.getBoundingClientRect = () =>
        ({ left: 0, top: 0, right: 384, bottom: 420, width: 384, height: 420 } as DOMRect);
      act(() => {
        roCallback?.();
      });

      const topPx = parseFloat(dialog.style.top);
      expect(topPx).toBeLessThan(nearBottom.top);
      expect(topPx + 420).toBeLessThanOrEqual(800 - 12);
    } finally {
      globalThis.ResizeObserver = originalRO;
    }
  });
});
