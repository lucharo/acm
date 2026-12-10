import { describe, expect, test } from "bun:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

import { CriticMarkup } from "./criticMarkupParser";
import { standaloneInsertionTokensField } from "./standaloneInsertion";
import {
  collectLinkDefinitions,
  linkHoverTitle,
  normalizeLinkLabel,
  proseLinkEventHandlers,
  resolveLinkAtPos,
} from "./markdownLinks";

function stateOf(doc: string) {
  return EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
      standaloneInsertionTokensField,
    ],
  });
}

describe("normalizeLinkLabel and collectLinkDefinitions", () => {
  test("normalizes case, surrounding whitespace, and internal whitespace runs", () => {
    expect(normalizeLinkLabel("  My   Ref\nLabel  ")).toBe("my ref label");
    expect(normalizeLinkLabel("   ")).toBe("");
  });

  test("collects definitions across the whole document with first-definition precedence", () => {
    const filler = "Paragraph of ordinary prose without definitions.\n\n".repeat(1200);
    const doc = [
      "See [My Ref] and [dup] at the top.",
      "",
      filler,
      "[  my   ref ]: https://example.com/spaced",
      "[dup]: https://first.example/one",
      "[dup]: https://second.example/two",
      "[angle]: <https://example.com/a b>",
      "[^1]: Footnote with multiple words.",
      "[^2]: singleword",
    ].join("\n");

    const defs = collectLinkDefinitions(stateOf(doc));
    expect([...defs.entries()]).toEqual([
      ["my ref", "https://example.com/spaced"],
      ["dup", "https://first.example/one"],
      ["angle", "<https://example.com/a b>"],
    ]);
  });
});

describe("linkHoverTitle", () => {
  test("formats platform-specific modifier instructions with the destination", () => {
    expect(linkHoverTitle("https://example.com/docs", true)).toBe(
      "⌘-click to open https://example.com/docs",
    );
    expect(linkHoverTitle("https://example.com/docs", false)).toBe(
      "Ctrl-click to open https://example.com/docs",
    );
  });
});

describe("resolveLinkAtPos", () => {
  test("resolves inline, reference, autolink, bare URL, and reference-definition URLs", () => {
    const doc = [
      "Inline [CommonMark](https://spec.commonmark.org/) and [**bold**](https://example.com/bold) and [`code`](https://example.com/code).",
      "Escaped [paren](https://example.com/a\\)b) and [angle](<https://example.com/a b>).",
      "Ref full [Guide][guide], collapsed [spec][], shortcut [guide].",
      "Auto <https://example.com/auto> and <hi@example.com>.",
      "Bare https://example.com/bare; www.example.com/path and hi@example.com.",
      "Image link [![alt](img.png)](https://example.com/img-target).",
      "",
      "[guide]: https://commonmark.org/help/",
      "[spec]: https://spec.commonmark.org/",
    ].join("\n");
    const state = stateOf(doc);

    const hrefAt = (needle: string, offset = 1) => {
      const pos = doc.indexOf(needle) + offset;
      return resolveLinkAtPos(state, pos)?.href ?? null;
    };

    expect(hrefAt("CommonMark")).toBe("https://spec.commonmark.org/");
    expect(hrefAt("bold")).toBe("https://example.com/bold");
    expect(hrefAt("code")).toBe("https://example.com/code");
    expect(hrefAt("paren")).toBe("https://example.com/a)b");
    expect(hrefAt("angle")).toBe("https://example.com/a%20b");
    expect(hrefAt("Guide")).toBe("https://commonmark.org/help/");
    expect(hrefAt("[spec][]")).toBe("https://spec.commonmark.org/");
    expect(hrefAt("shortcut [guide]", 11)).toBe("https://commonmark.org/help/");
    expect(hrefAt("example.com/auto")).toBe("https://example.com/auto");
    expect(hrefAt("<hi@example.com>", 2)).toBe("mailto:hi@example.com");
    expect(hrefAt("example.com/bare")).toBe("https://example.com/bare");
    expect(hrefAt("www.example.com/path")).toBe("https://www.example.com/path");
    expect(hrefAt("and hi@example.com", 6)).toBe("mailto:hi@example.com");
    expect(hrefAt("img.png")).toBe("https://example.com/img-target");
    expect(hrefAt("https://commonmark.org/help/")).toBe("https://commonmark.org/help/");

    // Clicking the exact right edge of a bare URL still resolves it.
    const bareStart = doc.indexOf("https://example.com/bare");
    const bareEnd = bareStart + "https://example.com/bare".length;
    expect(resolveLinkAtPos(state, bareEnd)?.href).toBe("https://example.com/bare");
    // Clicking past the trailing semicolon does not resolve it.
    expect(resolveLinkAtPos(state, bareEnd + 1)).toBeNull();
  });

  test("clips bare URLs before CriticMarkup delimiters", () => {
    const doc = "Check {==https://example.com/cm==}{>>@You: verify<<} now.";
    const state = stateOf(doc);
    const urlStart = doc.indexOf("https://example.com/cm");
    const urlEnd = urlStart + "https://example.com/cm".length;

    expect(resolveLinkAtPos(state, urlStart + 5)).toEqual({
      from: urlStart,
      to: urlEnd,
      href: "https://example.com/cm",
      displayUrl: "https://example.com/cm",
    });
    expect(resolveLinkAtPos(state, urlEnd + 2)).toBeNull();
  });

  test("resolves the destination (not the label URL) when link text contains a URL, and keeps bare URLs inside unresolved brackets clickable", () => {
    const doc = [
      "Wrapped [https://label.example](https://target.example) here.",
      "Note [see https://note.example/doc for details] here.",
    ].join("\n");
    const state = stateOf(doc);

    expect(resolveLinkAtPos(state, doc.indexOf("label.example") + 2)?.href).toBe(
      "https://target.example/",
    );
    expect(resolveLinkAtPos(state, doc.indexOf("see ") + 1)).toBeNull();
    expect(resolveLinkAtPos(state, doc.indexOf("note.example") + 2)?.href).toBe(
      "https://note.example/doc",
    );
  });

  test("returns null for unresolved brackets, unsafe schemes, relative links, code, comments, images, and tables", () => {
    const doc = [
      "Fake **[run C]**, [MISSING][nope], [defined][missing], [empty]().",
      "Unsafe [js](javascript:alert(1)), [bad-ref], <javascript:alert(1)>, <ftp://files.example.com>.",
      "Relative [sec](#methods) and [doc](./other.md).",
      "Code `https://example.com/code` and comment{>>@You: https://example.com/c<<}.",
      "Image ![alt](https://example.com/pic.png).",
      "",
      "| Col |",
      "| --- |",
      "| [cell](https://example.com/cell) |",
      "",
      "[defined]: https://example.com/defined",
      "[empty]: https://example.com/empty",
      "[bad-ref]: javascript:alert(1)",
    ].join("\n");
    const state = stateOf(doc);

    for (const needle of [
      "run C",
      "MISSING",
      "defined][missing",
      "[empty]()",
      "[js]",
      "[bad-ref]",
      "javascript:alert(1)>",
      "ftp://files.example.com",
      "sec",
      "doc",
      "example.com/code",
      "example.com/c",
      "example.com/pic.png",
      "example.com/cell",
    ]) {
      const pos = doc.indexOf(needle) + 1;
      expect(resolveLinkAtPos(state, pos)).toBeNull();
    }
  });
});

describe("proseLinkHandler pointer interactions", () => {
  function runPointerEvent(
    doc: string,
    eventType: "mousedown" | "click",
    opts: {
      pos: number | null;
      inLinkSpan?: boolean;
      inIgnoredHost?: boolean;
      button?: number;
      metaKey?: boolean;
      ctrlKey?: boolean;
      altKey?: boolean;
      shiftKey?: boolean;
    },
  ) {
    const opened: string[] = [];
    const state = stateOf(doc);
    const handlers = proseLinkEventHandlers((href) => opened.push(href));

    let prevented = false;
    const target = {
      closest(selector: string) {
        if (opts.inIgnoredHost && selector.includes("cm-md-table-wrap")) return {};
        if (opts.inLinkSpan !== false && selector === ".cm-md-link") return {};
        return null;
      },
    };
    const event = {
      button: opts.button ?? 0,
      metaKey: opts.metaKey ?? false,
      ctrlKey: opts.ctrlKey ?? false,
      altKey: opts.altKey ?? false,
      shiftKey: opts.shiftKey ?? false,
      clientX: 100,
      clientY: 20,
      target,
      preventDefault() {
        prevented = true;
      },
    } as unknown as MouseEvent;

    const view = {
      state,
      posAtCoords: () => opts.pos,
    } as unknown as EditorView;

    const handled = handlers[eventType](event, view);
    return { handled, prevented, opened };
  }

  test("plain click on a real link leaves cursor placement alone and does not open", () => {
    const doc = "Visit [ACM](https://acm.example) today.";
    const pos = doc.indexOf("ACM") + 1;

    expect(runPointerEvent(doc, "mousedown", { pos })).toEqual({
      handled: false,
      prevented: false,
      opened: [],
    });
    expect(runPointerEvent(doc, "click", { pos })).toEqual({
      handled: false,
      prevented: false,
      opened: [],
    });
  });

  test("Cmd-click prevents cursor jump on mousedown and opens the URL on click", () => {
    const doc = "Visit [ACM](https://acm.example) and [guide] and https://bare.example.\n\n[guide]: https://guide.example";

    for (const [needle, expected] of [
      ["ACM", "https://acm.example/"],
      ["guide]", "https://guide.example/"],
      ["bare.example", "https://bare.example/"],
    ] as const) {
      const pos = doc.indexOf(needle) + 1;
      expect(runPointerEvent(doc, "mousedown", { pos, metaKey: true })).toEqual({
        handled: true,
        prevented: true,
        opened: [],
      });
      expect(runPointerEvent(doc, "click", { pos, metaKey: true })).toEqual({
        handled: true,
        prevented: true,
        opened: [expected],
      });
    }
  });

  test("Ctrl-click also opens links", () => {
    const doc = "Visit https://ctrl.example/page today.";
    const pos = doc.indexOf("ctrl.example") + 2;

    expect(runPointerEvent(doc, "click", { pos, ctrlKey: true })).toEqual({
      handled: true,
      prevented: true,
      opened: ["https://ctrl.example/page"],
    });
  });

  test("ignores non-primary clicks, extra modifiers, clicks outside .cm-md-link, and widget clicks", () => {
    const doc = "Visit https://example.com/end";
    const pos = doc.indexOf("example.com") + 2;

    expect(runPointerEvent(doc, "click", { pos, metaKey: true, button: 2 }).opened).toEqual([]);
    expect(runPointerEvent(doc, "click", { pos, metaKey: true, shiftKey: true }).opened).toEqual([]);
    expect(runPointerEvent(doc, "click", { pos, metaKey: true, altKey: true }).opened).toEqual([]);
    expect(runPointerEvent(doc, "click", { pos: doc.length, metaKey: true, inLinkSpan: false }).opened).toEqual([]);
    expect(runPointerEvent(doc, "click", { pos, metaKey: true, inIgnoredHost: true }).opened).toEqual([]);
  });

  test("Cmd-click on unresolved bracketed text or relative links does nothing", () => {
    const doc = "Note **[run C]** and [section](#methods).";

    expect(runPointerEvent(doc, "click", { pos: doc.indexOf("run C") + 1, metaKey: true })).toEqual({
      handled: false,
      prevented: false,
      opened: [],
    });
    expect(runPointerEvent(doc, "click", { pos: doc.indexOf("section") + 1, metaKey: true })).toEqual({
      handled: false,
      prevented: false,
      opened: [],
    });
  });
});
