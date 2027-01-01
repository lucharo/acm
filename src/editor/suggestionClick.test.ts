// Clicking a suggestion in the text, and deciding an "Added" card on the card (#115).
// Drawn in happy-dom with the app's own preview extensions; layout, real selection and
// the margin card itself are checked in a browser.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";

import { addedCardBlock } from "../lib/commentRail";
import { scanTokens } from "../lib/criticmarkup";
import { CriticMarkup } from "./criticMarkupParser";
import { critCallbacksFacet } from "./criticMarkupView";
import type { CritCallbacks } from "./criticMarkupView";
import { documentPreviewExtension } from "./previewMode";

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) {
    view.destroy();
    view.dom.remove();
  }
});

type Call = [name: keyof CritCallbacks, text: string];

/** Draw `doc`, recording each callback with the markup its range covers. */
function draw(doc: string, extra: Extension = []): { view: EditorView; calls: Call[] } {
  const calls: Call[] = [];
  const record = (name: keyof CritCallbacks) => (from: number, to: number) => {
    calls.push([name, doc.slice(from, to)]);
  };
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
        documentPreviewExtension(true),
        extra,
        critCallbacksFacet.of({
          onAccept: record("onAccept"),
          onReject: record("onReject"),
          onCommentClick: record("onCommentClick"),
          onSuggestionClick: record("onSuggestionClick"),
          onAcceptSuggestion: record("onAcceptSuggestion"),
          onRejectSuggestion: record("onRejectSuggestion"),
        }),
      ],
    }),
    parent,
  });
  views.push(view);
  return { view, calls };
}

function part(view: EditorView, selector: string): HTMLElement {
  const found = view.contentDOM.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`nothing drawn for ${selector}`);
  return found;
}

const HEADING = "{++## Teams of 10 or more++}";
const LINKED = "{++Use `bun` and see [the docs](https://example.com).++}";
const DOC = `Before\n\n${HEADING}\n\nBetween\n\n${LINKED}\n\nAfter\n`;

describe('the "Added" card in the text (#115)', () => {
  test("has an accept and a reject button with the inline suggestion's look and words", () => {
    const { view } = draw(DOC);
    const buttons = [...part(view, ".cm-crit-block-toolbar").querySelectorAll("button")];

    expect(
      buttons.map((button) => ({
        shown: button.textContent,
        title: button.title,
        name: button.getAttribute("aria-label"),
        look: button.classList.contains("cm-crit-accept") ? "accept" : button.classList.contains("cm-crit-reject") ? "reject" : null,
        type: button.type,
        focusable: button.tabIndex >= 0,
      })),
    ).toEqual([
      { shown: "✓", title: "Accept", name: "Accept suggestion", look: "accept", type: "button", focusable: true },
      { shown: "✗", title: "Reject", name: "Reject suggestion", look: "reject", type: "button", focusable: true },
    ]);
  });

  test("each button decides its own card once, and does not also open the margin card", () => {
    const { view, calls } = draw(DOC);
    const outer: Event[] = [];
    view.dom.addEventListener("click", (event) => outer.push(event));
    const cards = [...view.contentDOM.querySelectorAll(".cm-crit-block")];

    cards[0].querySelector<HTMLElement>(".cm-crit-accept")!.click();
    cards[1].querySelector<HTMLElement>(".cm-crit-reject")!.click();

    expect(calls).toEqual([
      ["onAccept", HEADING],
      ["onReject", LINKED],
    ]);
    // The text has moved up under the pointer by now: nothing behind may read the click.
    expect(outer).toEqual([]);
  });

  test("a click on its label or its text opens its margin card", () => {
    const { view, calls } = draw(DOC);

    part(view, ".cm-crit-block-label").click();
    part(view, ".cm-crit-block-content h2").click();

    expect(calls).toEqual([
      ["onSuggestionClick", HEADING],
      ["onSuggestionClick", HEADING],
    ]);
  });

  test("a click on a link in it only follows the link", () => {
    const { view, calls } = draw(DOC);
    const link = part(view, ".cm-crit-block-content a");
    let prevented: boolean | null = null;
    link.addEventListener("click", (event) => {
      prevented = event.defaultPrevented;
    });

    link.click();

    expect(link.getAttribute("href")).toBe("https://example.com");
    expect(prevented as boolean | null).toBe(false);
    expect(calls).toEqual([]);
  });

  test("the click that ends a text selection in it opens nothing", () => {
    const { view, calls } = draw(DOC);
    const heading = part(view, ".cm-crit-block-content h2");
    document.getSelection()!.selectAllChildren(heading);

    heading.click();

    expect(calls).toEqual([]);
    expect(document.getSelection()!.toString()).toBe("Teams of 10 or more");
  });
});

describe("where the margin card points (#115)", () => {
  test("at the Added card itself, not at the empty line CodeMirror measures above it", () => {
    const { view } = draw(DOC);
    const line = view.lineBlockAt(DOC.indexOf(HEADING));
    const card = addedCardBlock(line);

    expect(card.widget).toBeTruthy();
    expect(card.top).toBeGreaterThan(line.top);
  });

  test("at the Added card, not at a page break above it", () => {
    class PageBreak extends WidgetType {
      toDOM() {
        return document.createElement("div");
      }
    }
    const at = DOC.indexOf(HEADING);
    const pageBreak = Decoration.widget({ widget: new PageBreak(), side: -1, block: true }).range(at);
    const { view } = draw(DOC, EditorView.decorations.of(Decoration.set([pageBreak])));
    const line = view.lineBlockAt(at);

    expect(addedCardBlock(line)).toMatchObject({ from: at, to: at + HEADING.length });
    expect(addedCardBlock(line).widget).not.toBeInstanceOf(PageBreak);
  });

  test("at the line where no card is drawn", () => {
    const { view } = draw("Plain text\n");
    const line = view.lineBlockAt(0);

    expect(addedCardBlock(line)).toBe(line);
  });
});

describe("a suggestion's own text in a line (#115)", () => {
  const line = "It is {++reviewed monthly++}, {--never--} {~~checked~>audited~~} by the owner.\n";

  test("a click on added, removed or replaced text opens its margin card", () => {
    const { view, calls } = draw(line);

    for (const selector of [".cm-crit-ins", ".cm-crit-del", ".cm-crit-sub-old", ".cm-crit-sub-new"]) {
      part(view, selector).click();
    }

    expect(calls).toEqual([
      ["onSuggestionClick", "{++reviewed monthly++}"],
      ["onSuggestionClick", "{--never--}"],
      ["onSuggestionClick", "{~~checked~>audited~~}"],
      ["onSuggestionClick", "{~~checked~>audited~~}"],
    ]);
  });

  test("a click on a suggestion inside commented text is not also a click on the comment", () => {
    const { view, calls } = draw(
      "{==Please {++quickly++} read this.\n{++## Heading++}\nThen stop.==}{>>@Sam: check tone<<}\n",
    );
    // App reads the clicks that leave the editor as clicks on commented text.
    const left: Event[] = [];
    view.dom.parentElement!.addEventListener("click", (event) => left.push(event));

    part(view, ".cm-crit-ins").click();
    part(view, ".cm-crit-block-content").click();
    expect(calls).toEqual([
      ["onSuggestionClick", "{++quickly++}"],
      ["onSuggestionClick", "{++## Heading++}"],
    ]);
    expect(left).toHaveLength(0);

    part(view, ".cm-line").click();
    expect(left).toHaveLength(1);
  });

  test("a click on the wording a SUGGEST comment proposes opens that comment's card", () => {
    const comment = "{>>@claude: SUGGEST: implies a cost<<}";
    const { view, calls } = draw(`Pay {==implies a sacrifice==}${comment} in the end.\n`);

    part(view, ".cm-crit-suggest-new").click();

    expect(calls).toEqual([["onSuggestionClick", comment]]);
  });

  test("a click on plain text, or one that ends a selection, opens nothing", () => {
    const { view, calls } = draw(line);

    part(view, ".cm-line").click();
    view.dispatch({ selection: { anchor: line.indexOf("reviewed"), head: line.indexOf("monthly") } });
    part(view, ".cm-crit-ins").click();

    expect(calls).toEqual([]);
  });
});

describe("a deletion touching an insertion in the text (#120)", () => {
  test.each([
    ["{--old--}{++new++}", "→"],
    ["{++new++}{--old--}", "←"],
  ])("%s is drawn as one replacement, with one pair of buttons for both halves", (pair, arrow) => {
    const { view, calls } = draw(`Say ${pair} here.\n`);

    expect(part(view, ".cm-crit-sub-old").textContent).toContain("old");
    expect(part(view, ".cm-crit-sub-new").textContent).toContain("new");
    expect(view.contentDOM.querySelectorAll(".cm-crit-ins, .cm-crit-del")).toHaveLength(0);
    expect(part(view, ".cm-md-sub-arrow").textContent).toBe(arrow);
    expect(view.contentDOM.querySelectorAll(".cm-crit-controls")).toHaveLength(1);

    part(view, ".cm-crit-sub-old").click();
    part(view, ".cm-crit-sub-new").click();
    part(view, ".cm-crit-accept").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(calls).toEqual([
      ["onSuggestionClick", pair],
      ["onSuggestionClick", pair],
      ["onAccept", pair],
    ]);
  });

  test.each([
    ["an escaped one", "Say \\{--old--}{++new++} here.\n"],
    ["one that starts in code", "Say `{--old`--}{++new++} here.\n"],
    ["one that runs into a heading", "Say {--old\n# heading--}{++new++} here.\n"],
  ])("a change after %s is decided alone", (_what, doc) => {
    const { view, calls } = draw(doc);

    expect(view.contentDOM.querySelectorAll(".cm-crit-sub-new, .cm-md-sub-arrow")).toHaveLength(0);
    part(view, ".cm-crit-ins").click();
    part(view, ".cm-crit-accept").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(calls).toEqual([
      ["onSuggestionClick", "{++new++}"],
      ["onAccept", "{++new++}"],
    ]);
    // App decides a change by looking up exactly this range.
    expect(scanTokens(doc).map((token) => token.raw)).toContain("{++new++}");
  });
});
