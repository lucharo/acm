import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  deleteCharBackward,
  deleteCharForward,
  defaultKeymap,
  moveLineUp,
  selectAll,
  transposeChars,
} from "@codemirror/commands";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

import { DetailsMarkup } from "../lib/detailsBlocks";
import { currentBlockStyle, setBlockStyle, toggleList } from "./blockFormat";
import { CriticMarkup } from "./criticMarkupParser";
import { toggleEmphasis, toggleStrong, toggleUnderline } from "./formatting";
import { extractMarkdownTable } from "./markdownTable";
import {
  detailsBlocksInState,
  detailsDepthAt,
  detailsFoldField,
  detailsProtectedWrapperSpans,
  foldedDetailsBlockAt,
  isDetailsBlockOpen,
  relocateSelectionOutsideDetailsWrappers,
  setDetailsOpen,
  toggleDetailsFold,
  unfoldDetailsAt,
  unfoldDetailsEffects,
} from "./detailsFold";
import { documentPreviewExtension } from "./previewMode";
import { continueOrExitDetailsMarkup, continueOrExitTask, taskListKeymap } from "./taskList";

let registeredDom = false;
beforeAll(() => {
  if (typeof globalThis.document === "undefined") {
    GlobalRegistrator.register();
    registeredDom = true;
  }
});
afterAll(() => {
  if (registeredDom) {
    GlobalRegistrator.unregister();
    registeredDom = false;
  }
});

function mountEditor(doc: string, richPreview = true) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        keymap.of(defaultKeymap),
        taskListKeymap,
        markdown({ base: markdownLanguage, extensions: [CriticMarkup, DetailsMarkup] }),
        documentPreviewExtension(richPreview),
      ],
    }),
    parent,
  });
  return {
    view,
    cleanup() {
      view.destroy();
      parent.remove();
    },
  };
}

function pressKey(view: EditorView, key: string): boolean {
  for (const bindings of view.state.facet(keymap)) {
    for (const binding of bindings) {
      if (binding.key === key && binding.run?.(view)) return true;
    }
  }
  return false;
}

describe("collapsible <details>/<summary> visual fold layer", () => {
  test("starts folded for <details> and expanded for <details open>, with Details fallback", () => {
    const doc = [
      "<details>",
      "<summary>Voice memo transcript</summary>",
      "",
      "Hidden body paragraph.",
      "",
      "</details>",
      "",
      "<details open>",
      "<summary>Methodology</summary>",
      "",
      "Visible **bold** body.",
      "",
      "</details>",
      "",
      "<details>",
      "",
      "No summary body.",
      "",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      const foldState = view.state.field(detailsFoldField);
      expect(foldState.blocks).toHaveLength(3);
      expect(foldState.blocks.map((b) => isDetailsBlockOpen(foldState, b))).toEqual([
        false,
        true,
        false,
      ]);

      const foldedToggles = [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-md-details-folded .cm-md-details-toggle")];
      expect(foldedToggles).toHaveLength(2);
      expect(foldedToggles[0]!.getAttribute("aria-expanded")).toBe("false");
      expect(foldedToggles[0]!.querySelector(".cm-md-details-chevron")?.getAttribute("data-state")).toBe("folded");
      expect(foldedToggles[0]!.textContent).toContain("Voice memo transcript");
      expect(foldedToggles[1]!.textContent).toContain("Details");

      const openToggles = [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-md-details-header .cm-md-details-toggle")];
      expect(openToggles).toHaveLength(1);
      expect(openToggles[0]!.getAttribute("aria-expanded")).toBe("true");
      expect(openToggles[0]!.querySelector(".cm-md-details-chevron")?.getAttribute("data-state")).toBe("expanded");
      expect(openToggles[0]!.textContent).toContain("Methodology");

      // No raw unsupported HTML block fallback anywhere.
      expect(view.dom.querySelectorAll(".cm-rich-unsupported")).toHaveLength(0);
      expect(view.dom.querySelectorAll(".cm-md-html-block")).toHaveLength(0);
      // Expanded body is real editable CM text with live bold preview.
      const bodyLines = [...view.dom.querySelectorAll(".cm-line.cm-md-details-body-line")];
      expect(bodyLines.map((el) => el.textContent)).toEqual(["Visible bold body."]);
      expect(bodyLines[0]!.querySelector(".cm-md-strong")?.textContent).toBe("bold");
    } finally {
      cleanup();
    }
  });

  test("clicking the disclosure bar toggles open/closed without modifying state.doc", () => {
    const doc = [
      "Above.",
      "",
      "<details>",
      "<summary>Transcript</summary>",
      "",
      "Line inside body.",
      "",
      "</details>",
      "",
      "Below.",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      const foldedBtn = view.dom.querySelector<HTMLButtonElement>(".cm-md-details-folded .cm-md-details-toggle");
      expect(foldedBtn).not.toBeNull();
      foldedBtn!.click();

      expect(view.state.doc.toString()).toBe(doc);
      expect(view.dom.querySelector(".cm-md-details-folded")).toBeNull();
      const openBtn = view.dom.querySelector<HTMLButtonElement>(".cm-md-details-header .cm-md-details-toggle");
      expect(openBtn).not.toBeNull();
      expect(openBtn!.getAttribute("aria-expanded")).toBe("true");
      expect(view.dom.textContent).toContain("Line inside body.");

      openBtn!.click();
      expect(view.state.doc.toString()).toBe(doc);
      expect(view.dom.querySelector(".cm-md-details-header")).toBeNull();
      expect(view.dom.querySelector(".cm-md-details-folded")).not.toBeNull();
    } finally {
      cleanup();
    }
  });

  test("editing inside an open body or above it keeps the block expanded and preserves raw tags", () => {
    const doc = [
      "Intro",
      "",
      "<details>",
      "<summary>Notes</summary>",
      "",
      "First line.",
      "",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      const block = view.state.field(detailsFoldField).blocks[0]!;
      view.dispatch({ effects: toggleDetailsFold.of(block.openTagFrom) });
      expect(isDetailsBlockOpen(view.state.field(detailsFoldField), view.state.field(detailsFoldField).blocks[0]!)).toBe(true);

      // Insert text ABOVE `<details>` — shifts openTagFrom forward.
      view.dispatch({
        changes: { from: 5, to: 5, insert: " expanded header text" },
        userEvent: "input.type",
      });
      let state = view.state.field(detailsFoldField);
      expect(isDetailsBlockOpen(state, state.blocks[0]!)).toBe(true);

      // Type INSIDE the open body.
      const bodyEnd = view.state.doc.toString().indexOf("First line.") + "First line.".length;
      view.dispatch({
        changes: { from: bodyEnd, to: bodyEnd, insert: "\n\nSecond **edited** line." },
        selection: EditorSelection.cursor(bodyEnd + "\n\nSecond **edited** line.".length),
        userEvent: "input.type",
      });
      state = view.state.field(detailsFoldField);
      expect(isDetailsBlockOpen(state, state.blocks[0]!)).toBe(true);

      const saved = view.state.doc.toString();
      expect(saved).toContain("<details>\n<summary>Notes</summary>");
      expect(saved).toContain("First line.\n\nSecond **edited** line.");
      expect(saved).toContain("</details>");
      expect(view.dom.querySelector(".cm-md-details-body-line .cm-md-strong")?.textContent).toBe("edited");
    } finally {
      cleanup();
    }
  });

  test("handles compact multi-line and single-line <details> without HtmlBlockWidget hijacking them", () => {
    const doc = [
      "<details>",
      "<summary>Compact multi</summary>",
      "Compact body line",
      "</details>",
      "",
      "<details><summary>Compact single</summary> Inline editable text </details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      expect(view.dom.querySelectorAll(".cm-md-html-block")).toHaveLength(0);
      expect(view.dom.querySelectorAll(".cm-md-details-folded")).toHaveLength(2);

      // Open both blocks.
      const blocks = view.state.field(detailsFoldField).blocks;
      view.dispatch({
        effects: blocks.map((b) => setDetailsOpen.of({ openTagFrom: b.openTagFrom, open: true })),
      });

      expect(view.dom.querySelector(".cm-md-details-body-line")?.textContent).toBe("Compact body line");
      const singleLine = view.dom.querySelector(".cm-line.cm-md-details-singleline");
      expect(singleLine).not.toBeNull();
      expect(singleLine!.textContent).toContain("Compact single");
      expect(singleLine!.textContent).toContain("Inline editable text");
      expect(singleLine!.textContent).not.toContain("</details>");
    } finally {
      cleanup();
    }
  });

  test("nested <details> keep independent fold state and reveal both levels on unfoldDetailsAt", () => {
    const doc = [
      "<details>",
      "<summary>Outer</summary>",
      "",
      "Outer prose.",
      "",
      "<details>",
      "<summary>Inner</summary>",
      "",
      "Inner {==flagged==}{>>@Alex: check<<} prose.",
      "",
      "</details>",
      "",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      // Initially only Outer folded bar is rendered (Inner is hidden inside folded Outer).
      expect(view.dom.querySelectorAll(".cm-md-details-folded")).toHaveLength(1);
      const commentPos = doc.indexOf("flagged");
      expect(foldedDetailsBlockAt(view.state, commentPos)?.openTagFrom).toBe(0);

      // Unfolding the inner comment position opens BOTH Outer and Inner at once without editing doc.
      expect(unfoldDetailsAt(view, commentPos)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);

      const foldState = view.state.field(detailsFoldField);
      expect(foldState.blocks.every((b) => isDetailsBlockOpen(foldState, b))).toBe(true);
      expect(view.dom.querySelectorAll(".cm-md-details-header")).toHaveLength(2);
      expect(view.dom.querySelector(".cm-md-details-body-nested")?.textContent).toContain("Inner flagged");
      expect(foldedDetailsBlockAt(view.state, commentPos)).toBeNull();

      // Folding Outer hides Inner, then re-expanding Outer restores Inner's open state.
      view.dispatch({ effects: toggleDetailsFold.of(foldState.blocks[0]!.openTagFrom) });
      expect(view.dom.querySelectorAll(".cm-md-details-folded")).toHaveLength(1);
      view.dispatch({ effects: toggleDetailsFold.of(foldState.blocks[0]!.openTagFrom) });
      expect(view.dom.querySelectorAll(".cm-md-details-header")).toHaveLength(2);
    } finally {
      cleanup();
    }
  });

  test("edits summary text inline via the edit button without collapsing or corrupting tags", () => {
    const doc = [
      "<details open>",
      "<summary>Old title</summary>",
      "",
      "Body text.",
      "",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      const editBtn = view.dom.querySelector<HTMLButtonElement>(".cm-md-details-edit");
      expect(editBtn).not.toBeNull();
      editBtn!.click();

      const input = view.dom.querySelector<HTMLInputElement>(".cm-md-details-summary-input");
      expect(input).not.toBeNull();
      expect(input!.value).toBe("Old title");

      input!.value = "Updated title";
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

      expect(view.state.doc.toString()).toBe(doc.replace("Old title", "Updated title"));
      const foldState = view.state.field(detailsFoldField);
      expect(isDetailsBlockOpen(foldState, foldState.blocks[0]!)).toBe(true);
      expect(view.dom.querySelector(".cm-md-details-summary")?.textContent).toBe("Updated title");
    } finally {
      cleanup();
    }
  });

  test("protects hidden <details>, <summary>, and </details> wrappers from Backspace, Delete, and partial cuts", () => {
    const doc = [
      "Before",
      "",
      "<details open>",
      "<summary>Section</summary>",
      "",
      "Body line",
      "",
      "</details>",
      "",
      "After",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      const bodyStart = doc.indexOf("Body line");
      const bodyEnd = bodyStart + "Body line".length;

      // Backspace at start of first body line must NOT eat header or GFM blank line.
      view.dispatch({ selection: EditorSelection.cursor(bodyStart) });
      pressKey(view, "Backspace");
      expect(view.state.doc.toString()).toBe(doc);

      // Direct deleteCharBackward (e.g. if bypassed keymap) is still blocked by detailsEditGuard.
      deleteCharBackward(view);
      expect(view.state.doc.toString()).toBe(doc);

      // Delete at end of last body line must NOT eat </details>.
      view.dispatch({ selection: EditorSelection.cursor(bodyEnd) });
      pressKey(view, "Delete");
      expect(view.state.doc.toString()).toBe(doc);
      deleteCharForward(view);
      expect(view.state.doc.toString()).toBe(doc);

      // Partial selection from outside <details> into the body deletes only visible prose,
      // preserving `<details open>\n<summary>Section</summary>\n\n` AND collapsing selection
      // so a second Backspace deletes the preceding visible character (`f` in `Bef`).
      view.dispatch({ selection: EditorSelection.range(3, bodyStart + 4) });
      deleteCharBackward(view);
      const afterPartial = view.state.doc.toString();
      expect(afterPartial).toContain("<details open>\n<summary>Section</summary>\n\n");
      expect(afterPartial).toContain(" line\n\n</details>");
      expect(afterPartial.startsWith("Bef")).toBe(true);
      expect(view.state.selection.main.empty).toBe(true);
      expect(view.state.selection.main.head).toBe(3);

      // Second Backspace now edits the preceding character instead of hitting the header.
      deleteCharBackward(view);
      expect(view.state.doc.toString().startsWith("Be\n")).toBe(true);
      expect(view.state.doc.toString()).toContain("<details open>\n<summary>Section</summary>\n\n");

      // Typing over a cross-boundary selection inserts at the edit point and collapses cursor.
      const nextBodyStart = view.state.doc.toString().indexOf(" line");
      view.dispatch({ selection: EditorSelection.range(1, nextBodyStart + 5) });
      view.dispatch({
        ...view.state.replaceSelection("X"),
        userEvent: "input.type",
      });
      expect(view.state.doc.toString().startsWith("BX\n")).toBe(true);
      expect(view.state.selection.main.empty).toBe(true);
      expect(view.state.selection.main.head).toBe(2);
      expect(view.state.doc.toString()).toContain("<details open>\n<summary>Section</summary>\n\n");
    } finally {
      cleanup();
    }
  });

  test("protects folded <details> from empty-caret Backspace/Delete while allowing Select-All Delete", () => {
    const doc = [
      "Before",
      "",
      "<details>",
      "<summary>Folded</summary>",
      "",
      "Secret body",
      "",
      "</details>",
      "",
      "After",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      const lineBefore = doc.indexOf("\n<details>");
      const lineAfter = doc.indexOf("</details>") + "</details>".length + 1;

      // Delete just before folded block (empty caret) is blocked.
      view.dispatch({ selection: EditorSelection.cursor(lineBefore) });
      pressKey(view, "Delete");
      expect(view.state.doc.toString()).toBe(doc);

      // Backspace just after folded block (empty caret) is blocked.
      view.dispatch({ selection: EditorSelection.cursor(lineAfter) });
      pressKey(view, "Backspace");
      expect(view.state.doc.toString()).toBe(doc);

      // Explicit full-document selection + Delete removes the whole document cleanly.
      selectAll(view);
      deleteCharBackward(view);
      expect(view.state.doc.toString()).toBe("");
    } finally {
      cleanup();
    }
  });

  test("Backspace on a heading/bullet or bold word at body start preserves details wrapper", () => {
    const doc = [
      "<details open>",
      "<summary>Heading body</summary>",
      "",
      "- **bold** item",
      "",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      const afterBullet = doc.indexOf("**bold**");
      // First Backspace unwraps `- ` bullet cleanly.
      view.dispatch({ selection: EditorSelection.cursor(afterBullet) });
      pressKey(view, "Backspace");
      expect(view.state.doc.toString()).toBe(doc.replace("- **bold** item", "**bold** item"));

      // Caret is now at `|**bold**`; moving inside `**|bold**` and pressing Backspace hops over `**`
      // and must NOT cross into `<details>` header.
      const insideBold = view.state.doc.toString().indexOf("bold");
      view.dispatch({ selection: EditorSelection.cursor(insideBold) });
      pressKey(view, "Backspace");
      expect(view.state.doc.toString()).toContain("<details open>\n<summary>Heading body</summary>\n\n**bold** item");
    } finally {
      cleanup();
    }
  });

  test("Raw mode (richPreview = false) omits detailsFoldField safely and edits raw tags directly", () => {
    const doc = "<details>\n<summary>Raw</summary>\n\nBody\n\n</details>";
    const { view, cleanup } = mountEditor(doc, false);
    try {
      expect(view.state.field(detailsFoldField, false)).toBeUndefined();
      expect(detailsBlocksInState(view.state)).toEqual([]);
      expect(foldedDetailsBlockAt(view.state, 10)).toBeNull();
      expect(detailsDepthAt(view.state, doc.indexOf("Body"))).toBe(0);
      expect(unfoldDetailsEffects(view.state, 10)).toEqual([]);
      expect(unfoldDetailsAt(view, 10)).toBe(false);
      expect(detailsProtectedWrapperSpans(view.state, [{ from: 0, to: 10 }], true)).toEqual([]);
      expect(view.dom.textContent).toContain("<details>");
      expect(view.dom.textContent).toContain("</details>");

      // Character-by-character Backspace works on raw `<details>` in Raw mode.
      view.dispatch({ selection: EditorSelection.cursor(9) });
      deleteCharBackward(view);
      expect(view.state.doc.toString().startsWith("<details\n")).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("inserts a <summary> tag when editing summary on a summary-less <details>, and Escape cancels", () => {
    const doc = "<details open>\n\nBody text.\n\n</details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      const editBtn = view.dom.querySelector<HTMLButtonElement>(".cm-md-details-edit");
      expect(editBtn).not.toBeNull();
      editBtn!.click();

      const input = view.dom.querySelector<HTMLInputElement>(".cm-md-details-summary-input");
      expect(input).not.toBeNull();
      input!.value = "Abandoned title";
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(view.state.doc.toString()).toBe(doc);

      view.dom.querySelector<HTMLButtonElement>(".cm-md-details-edit")!.click();
      const input2 = view.dom.querySelector<HTMLInputElement>(".cm-md-details-summary-input")!;
      input2.value = "Added title";
      input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

      expect(view.state.doc.toString()).toBe("<details open>\n<summary>Added title</summary>\n\nBody text.\n\n</details>");
      expect(view.dom.querySelector(".cm-md-details-summary")?.textContent).toBe("Added title");
    } finally {
      cleanup();
    }
  });

  test("clicking empty-section button on a zero-body <details> creates an editable body line", () => {
    const doc = "<details open>\n<summary>Empty</summary>\n</details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      const addBtn = view.dom.querySelector<HTMLButtonElement>(".cm-md-details-empty-add");
      expect(addBtn).not.toBeNull();
      addBtn!.click();

      expect(view.state.doc.toString()).toBe("<details open>\n<summary>Empty</summary>\n\n\n\n</details>");
      expect(view.dom.querySelector(".cm-md-details-empty-add")).toBeNull();
      expect(view.dom.querySelectorAll(".cm-line.cm-md-details-body-line")).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  test("clipboard filter strips half-<details> wrapper on partial copy and keeps whole block on full copy", () => {
    const doc = "Before\n\n<details open>\n<summary>Title</summary>\n\nInside text\n\n</details>\n\nAfter";
    const { view, cleanup } = mountEditor(doc);
    try {
      const filters = view.state.facet(EditorView.clipboardOutputFilter);
      const runClipboard = (from: number, to: number) => {
        view.dispatch({ selection: EditorSelection.range(from, to) });
        let out = view.state.sliceDoc(from, to);
        for (const fn of filters) out = fn(out, view.state);
        return out;
      };

      const partialEnd = doc.indexOf("Inside text") + "Inside".length;
      const partial = runClipboard(0, partialEnd);
      expect(partial).not.toContain("<details");
      expect(partial).not.toContain("<summary");
      expect(partial).toContain("Before");
      expect(partial).toContain("Inside");

      const full = runClipboard(0, doc.length);
      expect(full).toBe(doc);
    } finally {
      cleanup();
    }
  });

  test("remote attribute flip (<details> to <details open>) updates fold state while body edits preserve overrides", () => {
    const doc = "<details>\n<summary>Log</summary>\n\nEntry one.\n\n</details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      // User expands locally, then closes locally -> explicit false override.
      const openFrom = view.state.field(detailsFoldField).blocks[0]!.openTagFrom;
      view.dispatch({ effects: toggleDetailsFold.of(openFrom) });
      view.dispatch({ effects: toggleDetailsFold.of(openFrom) });
      expect(isDetailsBlockOpen(view.state.field(detailsFoldField), view.state.field(detailsFoldField).blocks[0]!)).toBe(false);

      // Remote edit flips `<details>` to `<details open>` -> drops stale closed override.
      view.dispatch({ changes: { from: 8, to: 8, insert: " open" } });
      expect(isDetailsBlockOpen(view.state.field(detailsFoldField), view.state.field(detailsFoldField).blocks[0]!)).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("tables, fenced code, and display math inside an open <details> render with container depth", () => {
    const doc = [
      "<details open>",
      "<summary>Rich body</summary>",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "$$",
      "E = mc^2",
      "$$",
      "",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      expect(view.dom.querySelector(".cm-md-table-wrap.cm-md-details-inner-block")).not.toBeNull();
      expect(view.dom.querySelector(".cm-md-code-block.cm-md-details-inner-block")).not.toBeNull();
      expect(view.dom.querySelector(".cm-math-widget.cm-md-details-inner-block")).not.toBeNull();
    } finally {
      cleanup();
    }
  });

  test("compact <details> bodies render Markdown emphasis, CriticMarkup, and interactive task checkboxes", () => {
    const doc = [
      "<details open>",
      "<summary>Compact section</summary>",
      "**bold** and *italic* with {==key note==}{>>@Alex: check this<<}",
      "- [ ] unchecked task",
      "- [x] done task",
      "</details>",
      "",
      "<details open><summary>Inline</summary> **inline bold** and {==hl==}{>>@Sam: ok<<} </details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      // Multi-line and single-line compact sections parse Markdown + CriticMarkup + interactive GFM tasks.
      expect(view.dom.querySelector(".cm-rich-unsupported")).toBeNull();
      const bolds = Array.from(view.dom.querySelectorAll(".cm-md-strong")).map((el) => el.textContent);
      expect(bolds).toContain("bold");
      expect(bolds).toContain("inline bold");
      expect(view.dom.querySelector(".cm-md-em")?.textContent).toBe("italic");
      const highlights = Array.from(view.dom.querySelectorAll(".cm-crit-hl")).map((el) => el.textContent);
      expect(highlights).toContain("key note");
      expect(highlights).toContain("hl");
      expect(view.dom.querySelectorAll(".cm-crit-comment-anchor").length).toBeGreaterThanOrEqual(2);
      expect(view.dom.textContent).not.toContain("**bold**");
      expect(view.dom.textContent).not.toContain("{>>@Alex");

      // Interactive checkbox inside compact <details> toggles `[ ]` -> `[x]` cleanly
      // while preserving raw `<details>`/`<summary>` tags verbatim and staying open.
      const checkboxes = Array.from(view.dom.querySelectorAll<HTMLInputElement>("input.cm-md-task-checkbox"));
      expect(checkboxes.length).toBe(2);
      expect(checkboxes[0]!.checked).toBe(false);
      expect(checkboxes[1]!.checked).toBe(true);

      checkboxes[0]!.click();
      const updated = view.state.doc.toString();
      expect(updated).toContain("- [x] unchecked task");
      expect(updated).toContain("<details open>\n<summary>Compact section</summary>\n");
      expect(updated).toContain("\n</details>");
      expect(isDetailsBlockOpen(view.state.field(detailsFoldField), view.state.field(detailsFoldField).blocks[0]!)).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("expanding an empty single-line <details><summary>Empty</summary></details> offers an inline add control", () => {
    const doc = "<details><summary>Empty</summary></details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      // Initially folded.
      const toggle = view.dom.querySelector<HTMLButtonElement>(".cm-md-details-toggle");
      expect(toggle).not.toBeNull();
      toggle!.click();

      // Expanded inline empty block exposes the empty-section button.
      const addBtn = view.dom.querySelector<HTMLButtonElement>(".cm-md-details-empty-add");
      expect(addBtn).not.toBeNull();
      addBtn!.click();

      // Clicking creates an editable body line, keeps the section open, and allows typing.
      expect(view.state.selection.main.empty).toBe(true);
      view.dispatch({
        ...view.state.replaceSelection("Hello"),
        userEvent: "input.type",
      });
      const after = view.state.doc.toString();
      expect(after).toBe("<details><summary>Empty</summary>\n\nHello\n</details>");
      expect(isDetailsBlockOpen(view.state.field(detailsFoldField), view.state.field(detailsFoldField).blocks[0]!)).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("collapsing a section moves an inside caret to a visible boundary and blocks hidden insertions", () => {
    const doc = [
      "Before",
      "",
      "<details open>",
      "<summary>Notes</summary>",
      "",
      "Body text",
      "",
      "</details>",
      "",
      "After",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      const bodyPos = doc.indexOf("Body text") + 4;
      view.dispatch({ selection: EditorSelection.cursor(bodyPos) });

      // Collapse while caret is inside the body: doc unchanged, selection moved outside.
      const toggle = view.dom.querySelector<HTMLButtonElement>(".cm-md-details-toggle");
      expect(toggle).not.toBeNull();
      toggle!.click();

      expect(view.state.doc.toString()).toBe(doc);
      const layout = view.state.field(detailsFoldField).layouts[0]!;
      const headAfterCollapse = view.state.selection.main.head;
      expect(
        headAfterCollapse <= layout.foldedAtomic.from || headAfterCollapse >= layout.foldedAtomic.to,
      ).toBe(true);

      // Pasting now writes outside the folded section without touching the hidden body.
      view.dispatch({
        ...view.state.replaceSelection("Outside"),
        userEvent: "input.paste",
      });
      const afterPaste = view.state.doc.toString();
      expect(afterPaste).toContain("Outside");
      expect(afterPaste).toContain("<details open>\n<summary>Notes</summary>\n\nBody text\n\n</details>");

      // Even if selection is placed strictly inside a folded block programmatically,
      // user insertions (Enter/paste) cannot silently mutate the hidden body.
      const docBeforeHidden = view.state.doc.toString();
      const hiddenBodyPos = docBeforeHidden.indexOf("Body text") + 2;
      view.dispatch({ selection: EditorSelection.cursor(hiddenBodyPos) });
      view.dispatch({
        changes: { from: hiddenBodyPos, to: hiddenBodyPos, insert: "\nInjected" },
        userEvent: "input.paste",
      });
      expect(view.state.doc.toString()).toBe(docBeforeHidden);
    } finally {
      cleanup();
    }
  });

  test("toolbar heading and list commands format single-line <details> body without prefixing wrapper tags", () => {
    const doc = "<details open><summary>T</summary>Body</details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      const bodyStart = doc.indexOf("Body");
      view.dispatch({ selection: EditorSelection.cursor(bodyStart) });
      setBlockStyle(view, 1);

      expect(view.state.doc.toString()).toBe("<details open><summary>T</summary>\n\n# Body\n\n</details>");
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);
      expect(isDetailsBlockOpen(view.state.field(detailsFoldField), view.state.field(detailsFoldField).blocks[0]!)).toBe(true);
      expect(view.state.selection.main.head).toBe(view.state.doc.toString().indexOf("Body"));
    } finally {
      cleanup();
    }

    const { view: listView, cleanup: cleanupList } = mountEditor(doc);
    try {
      const bodyEnd = doc.indexOf("Body") + "Body".length;
      listView.dispatch({ selection: EditorSelection.cursor(bodyEnd) });
      toggleList(listView, "bullet");

      expect(listView.state.doc.toString()).toBe("<details open><summary>T</summary>\n\n- Body\n\n</details>");
      expect(listView.state.field(detailsFoldField).blocks).toHaveLength(1);
      expect(listView.state.selection.main.head).toBe(listView.state.doc.toString().indexOf("Body") + "Body".length);
    } finally {
      cleanupList();
    }
  });

  test("an HTML table ending immediately before </details> without a blank line still renders as a rich HTML block", () => {
    const doc = [
      "<details open>",
      "<summary>T</summary>",
      "<table><tr><td>Hi</td></tr></table>",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      const htmlBlock = view.dom.querySelector(".cm-md-html-block.cm-md-details-inner-block");
      expect(htmlBlock).not.toBeNull();
      expect(htmlBlock!.querySelector("table td")?.textContent).toBe("Hi");
      expect(view.dom.querySelector(".cm-md-details-footer")).not.toBeNull();
      expect(view.dom.querySelector(".cm-rich-unsupported")).toBeNull();
    } finally {
      cleanup();
    }
  });

  test("partial deletion from surrounding prose into an expanded single-line <details> preserves its line boundaries", () => {
    const doc = [
      "Before",
      "",
      "<details open><summary>T</summary>Body</details>",
      "",
      "After",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      const bodyStart = doc.indexOf("Body");
      // Delete from `Before` into `Body`: preserves the newline before `<details>`.
      view.dispatch({ selection: EditorSelection.range(3, bodyStart + 2) });
      deleteCharBackward(view);
      const afterLeading = view.state.doc.toString();
      expect(afterLeading).toContain("Bef\n<details open><summary>T</summary>dy</details>");
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);

      // Delete from `dy` across `</details>` into `After`: preserves the newline after `</details>`.
      const dyStart = afterLeading.indexOf("dy</details>");
      const afterStart = afterLeading.indexOf("After");
      view.dispatch({ selection: EditorSelection.range(dyStart + 1, afterStart + 2) });
      deleteCharBackward(view);
      const afterTrailing = view.state.doc.toString();
      expect(afterTrailing).toContain("<details open><summary>T</summary>d</details>\nter");
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);

      // Whole-document selection still deletes everything cleanly.
      selectAll(view);
      deleteCharBackward(view);
      expect(view.state.doc.toString()).toBe("");
    } finally {
      cleanup();
    }
  });

  test("toolbar formatting on nested single-line <details> targets only the body holding the caret", () => {
    const doc =
      "<details open><summary>Outer</summary><details open><summary>Inner</summary>Inner text</details> Outer tail</details>";

    // 1. Caret in Outer tail -> formats Outer tail, preserves Inner untouched.
    const { view: outerView, cleanup: cleanupOuter } = mountEditor(doc);
    try {
      outerView.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Outer tail") + 3) });
      setBlockStyle(outerView, 1);
      const out = outerView.state.doc.toString();
      expect(out).toContain("# Outer tail");
      expect(out).toContain("<details open><summary>Inner</summary>Inner text</details>");
      expect(out).not.toContain("# Inner text");
      expect(outerView.state.field(detailsFoldField).blocks).toHaveLength(2);
    } finally {
      cleanupOuter();
    }

    // 2. Caret in Inner text -> formats Inner text, preserves Outer tail untouched.
    const { view: innerView, cleanup: cleanupInner } = mountEditor(doc);
    try {
      innerView.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Inner text") + 3) });
      toggleList(innerView, "bullet");
      const out = innerView.state.doc.toString();
      expect(out).toContain("- Inner text");
      expect(out).not.toContain("- Outer tail");
      expect(innerView.state.field(detailsFoldField).blocks).toHaveLength(2);
    } finally {
      cleanupInner();
    }
  });

  test("typing over a selection starting at offset 0 of a <details> lands the caret inside the body", () => {
    const doc = [
      "<details open>",
      "<summary>Top</summary>",
      "",
      "Body text",
      "",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      const bodyStart = doc.indexOf("Body text");
      view.dispatch({ selection: EditorSelection.range(0, bodyStart + 4) });
      view.dispatch({
        ...view.state.replaceSelection("X"),
        userEvent: "input.type",
      });

      const after = view.state.doc.toString();
      expect(after).toBe("<details open>\n<summary>Top</summary>\n\nX text\n\n</details>");
      const expectedCaret = after.indexOf("X text") + 1;
      expect(view.state.selection.main.empty).toBe(true);
      expect(view.state.selection.main.head).toBe(expectedCaret);

      // A subsequent paste lands cleanly inside the body right after `X`, never inside `<details>`.
      view.dispatch({
        ...view.state.replaceSelection("YZ"),
        userEvent: "input.paste",
      });
      expect(view.state.doc.toString()).toBe("<details open>\n<summary>Top</summary>\n\nXYZ text\n\n</details>");
    } finally {
      cleanup();
    }
  });

  test("collapsing a full-document <details> and pasting at offset 0 preserves the opening line boundary", () => {
    const doc = [
      "<details open>",
      "<summary>Only</summary>",
      "",
      "Body line",
      "",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      const bodyPos = doc.indexOf("Body line") + 4;
      view.dispatch({ selection: EditorSelection.cursor(bodyPos) });

      const toggle = view.dom.querySelector<HTMLButtonElement>(".cm-md-details-toggle");
      expect(toggle).not.toBeNull();
      toggle!.click();

      // Collapsing itself never modifies the document and moves caret to offset 0.
      expect(view.state.doc.toString()).toBe(doc);
      expect(view.state.selection.main.head).toBe(0);

      // Pasting plain text at offset 0 inserts a newline before `<details>` so folding stays intact.
      view.dispatch({
        ...view.state.replaceSelection("Intro"),
        userEvent: "input.paste",
      });
      expect(view.state.doc.toString()).toBe(`Intro\n${doc}`);
      expect(view.state.selection.main.head).toBe(5);
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);
      expect(isDetailsBlockOpen(view.state.field(detailsFoldField), view.state.field(detailsFoldField).blocks[0]!)).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("typing over a selection covering only the protected header at offset 0 does not corrupt <details>", () => {
    const doc = [
      "<details open>",
      "<summary>Top</summary>",
      "",
      "Body text",
      "",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      const bodyStart = doc.indexOf("Body text");
      // Simulates Cmd+Shift+Up from bodyStart (selects [0, bodyStart], strictly header + blank line).
      view.dispatch({ selection: EditorSelection.range(0, bodyStart) });
      view.dispatch({
        ...view.state.replaceSelection("X"),
        userEvent: "input.type",
      });

      expect(view.state.doc.toString()).toBe(doc);
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  test("renders adjacent same-line compact siblings and multiline inline emphasis cleanly", () => {
    const doc = [
      "<details open><summary>A</summary>**One**</details><details open><summary>B</summary>*Two*</details>",
      "",
      "<details open><summary>Multi</summary>**Hello",
      "world**",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(3);
      expect(view.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(3);
      expect(view.dom.querySelector(".cm-rich-unsupported")).toBeNull();

      const strongs = Array.from(view.dom.querySelectorAll(".cm-md-strong")).map((el) => el.textContent);
      expect(strongs).toContain("One");
      expect(strongs).toContain("Hello");
      expect(strongs).toContain("world");
      expect(view.dom.querySelector(".cm-md-em")?.textContent).toBe("Two");
      expect(view.dom.textContent).not.toContain("**Hello");
      expect(view.dom.textContent).not.toContain("world**");
    } finally {
      cleanup();
    }
  });

  test("Select All over a single-line <details> formats its body with heading or list commands", () => {
    const doc = "<details open><summary>T</summary>Body</details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      selectAll(view);
      setBlockStyle(view, 1);
      expect(view.state.doc.toString()).toBe("<details open><summary>T</summary>\n\n# Body\n\n</details>");
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);
    } finally {
      cleanup();
    }

    const withProse = "Intro\n\n<details open><summary>T</summary>Body</details>";
    const { view: proseView, cleanup: cleanupProse } = mountEditor(withProse);
    try {
      selectAll(proseView);
      toggleList(proseView, "bullet");
      expect(proseView.state.doc.toString()).toBe("- Intro\n\n<details open><summary>T</summary>\n\n- Body\n\n</details>");
      expect(proseView.state.field(detailsFoldField).blocks).toHaveLength(1);
    } finally {
      cleanupProse();
    }
  });

  test("parses inline Markdown and CriticMarkup on the closing line of a multiline <summary>", () => {
    const doc = [
      "<details open>",
      "<summary>",
      "Title",
      "</summary>**Body** and {==note==}{>>@Alex: check<<}",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      expect(view.dom.querySelector(".cm-rich-unsupported")).toBeNull();
      const strongs = Array.from(view.dom.querySelectorAll(".cm-md-strong")).map((el) => el.textContent);
      expect(strongs).toContain("Body");
      const hls = Array.from(view.dom.querySelectorAll(".cm-crit-hl")).map((el) => el.textContent);
      expect(hls).toContain("note");
      expect(view.dom.querySelectorAll(".cm-crit-comment-anchor").length).toBeGreaterThanOrEqual(1);
      expect(view.dom.textContent).not.toContain("**Body**");
    } finally {
      cleanup();
    }
  });

  test("rejects Ctrl-T transpose and Alt-Up line move across hidden <details> wrappers while preserving body moves", () => {
    const single = "<details open><summary>T</summary>Body</details>";
    const { view: singleView, cleanup: cleanupSingle } = mountEditor(single);
    try {
      const bodyStart = single.indexOf("Body");
      // Ctrl-T right before `Body` must NOT transpose `>` with `B`.
      singleView.dispatch({ selection: EditorSelection.cursor(bodyStart) });
      transposeChars(singleView);
      expect(singleView.state.doc.toString()).toBe(single);

      // Ctrl-T inside the body (`Bo|dy`) still transposes `o` and `d` normally.
      singleView.dispatch({ selection: EditorSelection.cursor(bodyStart + 2) });
      transposeChars(singleView);
      expect(singleView.state.doc.toString()).toBe("<details open><summary>T</summary>Bdoy</details>");
    } finally {
      cleanupSingle();
    }

    const compact = [
      "<details open>",
      "<summary>T</summary>",
      "First line",
      "Second line",
      "</details>",
    ].join("\n");
    const { view: multiView, cleanup: cleanupMulti } = mountEditor(compact);
    try {
      // Alt-ArrowUp on first body line must NOT swap `<summary>T</summary>` below `First line`.
      multiView.dispatch({ selection: EditorSelection.cursor(compact.indexOf("First line")) });
      moveLineUp(multiView);
      expect(multiView.state.doc.toString()).toBe(compact);

      // Alt-ArrowUp on second body line still swaps the two body lines cleanly.
      multiView.dispatch({ selection: EditorSelection.cursor(compact.indexOf("Second line")) });
      moveLineUp(multiView);
      expect(multiView.state.doc.toString()).toBe([
        "<details open>",
        "<summary>T</summary>",
        "Second line",
        "First line",
        "</details>",
      ].join("\n"));
    } finally {
      cleanupMulti();
    }
  });

  test("parses compact <details> body when inline code or escaped <details> appears on the opening line", () => {
    const doc = [
      "<details open><summary>T</summary>See `<details>`",
      "**More**",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      expect(view.dom.querySelector(".cm-rich-unsupported")).toBeNull();
      const strongs = Array.from(view.dom.querySelectorAll(".cm-md-strong")).map((el) => el.textContent);
      expect(strongs).toContain("More");
      expect(view.dom.querySelector(".cm-md-code")?.textContent).toBe("<details>");
      expect(view.dom.textContent).not.toContain("**More**");
    } finally {
      cleanup();
    }
  });

  test("pasting between adjacent same-line <details> siblings after collapsing the second preserves both blocks", () => {
    const doc =
      "<details><summary>A</summary>One</details><details open><summary>B</summary>Two</details>";

    const { view, cleanup } = mountEditor(doc);
    try {
      const bBody = doc.indexOf("Two") + 1;
      view.dispatch({ selection: EditorSelection.cursor(bBody) });

      // Collapse B: caret moves to B's opener (which is also A's closeTagTo), doc unchanged.
      const toggles = view.dom.querySelectorAll<HTMLButtonElement>(".cm-md-details-toggle");
      expect(toggles.length).toBe(2);
      toggles[1]!.click();
      expect(view.state.doc.toString()).toBe(doc);

      // Pasting `X` preserves BOTH A's closing boundary and B's opening boundary.
      view.dispatch({
        ...view.state.replaceSelection("X"),
        userEvent: "input.paste",
      });
      const after = view.state.doc.toString();
      expect(after).toBe(
        "<details><summary>A</summary>One</details>\nX\n<details open><summary>B</summary>Two</details>",
      );
      expect(view.state.selection.main.head).toBe(after.indexOf("\nX\n") + 2);
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(2);
    } finally {
      cleanup();
    }
  });

  test("renders compact <details> Setext headings via native Lezer leaf parsers in visual mode", () => {
    const doc = [
      "<details open><summary>T</summary>Heading",
      "---",
      "</details>",
    ].join("\n");

    const { view, cleanup } = mountEditor(doc);
    try {
      expect(view.dom.querySelector(".cm-rich-unsupported")).toBeNull();
      const h2 = view.dom.querySelector(".cm-md-h2");
      expect(h2).not.toBeNull();
      expect(h2?.textContent).toContain("Heading");
      // The `---` Setext underline must NOT render as a separate horizontal rule.
      expect(view.dom.querySelector(".cm-md-hr")).toBeNull();
      expect(view.dom.textContent).not.toContain("---");
    } finally {
      cleanup();
    }
  });

  test("renders single-line <details> task lists with interactive checkboxes and ATX headings", () => {
    const taskDoc = "<details open><summary>Tasks</summary>- [ ] Check</details>";
    const { view: taskView, cleanup: cleanupTask } = mountEditor(taskDoc);
    try {
      const checkbox = taskView.dom.querySelector<HTMLInputElement>("input.cm-md-task-checkbox");
      expect(checkbox).not.toBeNull();
      expect(checkbox?.checked).toBe(false);
      checkbox!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      checkbox!.click();
      expect(taskView.state.doc.toString()).toBe(
        "<details open><summary>Tasks</summary>- [x] Check</details>",
      );
    } finally {
      cleanupTask();
    }

    const headingDoc = "<details open><summary>Note</summary>## Subheading</details>";
    const { view: headingView, cleanup: cleanupHeading } = mountEditor(headingDoc);
    try {
      const h2 = headingView.dom.querySelector(".cm-md-h2");
      expect(h2).not.toBeNull();
      expect(h2?.textContent).toContain("Subheading");
      expect(headingView.dom.textContent).not.toContain("## ");
      // Paragraph-style dropdown reports level 2 and can reset back to normal text.
      headingView.dispatch({ selection: EditorSelection.cursor(headingDoc.indexOf("Subheading") + 2) });
      expect(currentBlockStyle(headingView.state)).toBe(2);
      setBlockStyle(headingView, 0);
      expect(headingView.state.doc.toString()).not.toContain("## ");
      expect(currentBlockStyle(headingView.state)).toBe(0);
    } finally {
      cleanupHeading();
    }
  });

  test("formatting parent prose beside a folded inline child <details> leaves the folded child untouched", () => {
    const doc =
      "<details open><summary>Outer</summary><details><summary>Inner</summary>Secret</details> After</details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("After") + 2) });
      toggleList(view, "bullet");
      const out = view.state.doc.toString();
      expect(out).toContain("<details><summary>Inner</summary>Secret</details>");
      expect(out).toContain("\n\n- After\n\n</details>");
      // Both Outer and Inner remain recognized blocks, with Inner still folded.
      const state = view.state.field(detailsFoldField);
      expect(state.blocks).toHaveLength(2);
      expect(isDetailsBlockOpen(state, state.blocks[1]!)).toBe(false);
      expect(view.dom.textContent).not.toContain("Secret");
    } finally {
      cleanup();
    }
  });

  test("Enter on a single-line <details> task inserts a sibling task without duplicating wrapper tags", () => {
    const doc = "<details open><summary>T</summary>- [ ] Check</details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      const afterCheck = doc.indexOf("</details>");
      view.dispatch({ selection: EditorSelection.cursor(afterCheck) });
      expect(continueOrExitTask(view)).toBe(true);
      const out = view.state.doc.toString();
      expect(out).toBe("<details open><summary>T</summary>- [ ] Check\n- [ ] \n</details>");
      // Caret sits right after `- [ ] ` on line 2, and exactly one valid <details> remains.
      expect(view.state.selection.main.head).toBe(out.indexOf("\n</details>"));
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  test("clicking checkboxes in adjacent same-line <details> toggles only the clicked task", () => {
    const doc =
      "<details open><summary>A</summary>- [ ] First</details><details open><summary>B</summary>- [ ] Second</details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      const checkboxes = view.dom.querySelectorAll<HTMLInputElement>("input.cm-md-task-checkbox");
      expect(checkboxes.length).toBe(2);
      checkboxes[0]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      checkboxes[0]!.click();
      expect(view.state.doc.toString()).toBe(
        "<details open><summary>A</summary>- [x] First</details><details open><summary>B</summary>- [ ] Second</details>",
      );

      const updatedBoxes = view.dom.querySelectorAll<HTMLInputElement>("input.cm-md-task-checkbox");
      updatedBoxes[1]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      updatedBoxes[1]!.click();
      expect(view.state.doc.toString()).toBe(
        "<details open><summary>A</summary>- [x] First</details><details open><summary>B</summary>- [x] Second</details>",
      );
    } finally {
      cleanup();
    }
  });

  test("ignores quoted <details> and </details> inside non-details HTML tag attributes", () => {
    const doc =
      '<details open><summary>T</summary>Text <img alt="<details>" title="</details>"> rest</details>';
    const { view, cleanup } = mountEditor(doc);
    try {
      const state = view.state.field(detailsFoldField);
      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]!.openTagFrom).toBe(0);
      expect(state.blocks[0]!.closeTagTo).toBe(doc.length);
      expect(view.dom.querySelectorAll(".cm-md-details-toggle")).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  test("Enter on a single-line <details> task in Raw mode does not duplicate wrapper tags", () => {
    const doc = "<details open><summary>T</summary>- [ ] Check</details>";
    const { view, cleanup } = mountEditor(doc, false);
    try {
      expect(view.state.field(detailsFoldField, false)).toBeUndefined();
      // Caret after `</details>` is outside the task body: continueOrExitTask declines.
      view.dispatch({ selection: EditorSelection.cursor(doc.length) });
      expect(continueOrExitTask(view)).toBe(false);
      expect(view.state.doc.toString()).toBe(doc);

      // Caret immediately before `</details>` is inside the task body: inserts sibling task.
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("</details>")) });
      expect(continueOrExitTask(view)).toBe(true);
      const out = view.state.doc.toString();
      expect(out).toBe("<details open><summary>T</summary>- [ ] Check\n- [ ] \n</details>");
      expect(view.state.selection.main.head).toBe(out.indexOf("\n</details>"));
    } finally {
      cleanup();
    }
  });

  test("parses nested compact <details> directly after parent header with interactive tasks and headings, while leaving mid-prose <details> inline", () => {
    const doc =
      "<details open><summary>Outer</summary><details open><summary>Inner</summary>- [ ] Check</details></details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      const checkbox = view.dom.querySelector<HTMLInputElement>("input.cm-md-task-checkbox");
      expect(checkbox).not.toBeNull();
      expect(checkbox?.checked).toBe(false);
      checkbox!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      checkbox!.click();
      expect(view.state.doc.toString()).toBe(
        "<details open><summary>Outer</summary><details open><summary>Inner</summary>- [x] Check</details></details>",
      );
    } finally {
      cleanup();
    }

    const headingDoc =
      "<details open><summary>Outer</summary><details open><summary>Inner</summary>## Nested</details> After</details>";
    const { view: hView, cleanup: hCleanup } = mountEditor(headingDoc);
    try {
      const h2 = hView.dom.querySelector(".cm-md-h2");
      expect(h2).not.toBeNull();
      expect(h2?.textContent).toContain("Nested");
      expect(hView.dom.textContent).not.toContain("## ");
      expect(hView.state.field(detailsFoldField).blocks).toHaveLength(2);
    } finally {
      hCleanup();
    }

    // Mid-prose `<details>` inside a body stays literal inline HTML and does not
    // prematurely close or split its enclosing outer `<details>` section.
    const midProseDoc = [
      "<details open>",
      "<summary>Outer</summary>",
      "Text <details open><summary>Inline</summary>inside</details> tail",
      "</details>",
    ].join("\n");
    const { view: mView, cleanup: mCleanup } = mountEditor(midProseDoc);
    try {
      const state = mView.state.field(detailsFoldField);
      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]!.openTagFrom).toBe(0);
      expect(state.blocks[0]!.closeTagTo).toBe(midProseDoc.length);
    } finally {
      mCleanup();
    }
  });

  test("preserves CriticMarkup comments containing literal <details> inside compact sections", () => {
    const doc =
      "<details open><summary>T</summary>Text {>>@Alex: try <details>example</details><<} tail</details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      const state = view.state.field(detailsFoldField);
      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]!.openTagFrom).toBe(0);
      expect(state.blocks[0]!.closeTagTo).toBe(doc.length);
      expect(view.dom.querySelectorAll(".cm-md-details-toggle")).toHaveLength(1);
      expect(view.dom.querySelectorAll(".cm-crit-comment-anchor").length).toBeGreaterThanOrEqual(1);
      expect(view.dom.textContent).not.toContain("{>>");
    } finally {
      cleanup();
    }
  });

  test("collapsing a nested <details> and typing at its opener preserves its fold and parent prose", () => {
    const doc =
      "<details open><summary>Outer</summary><details open><summary>Inner</summary>Secret</details></details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Secret") + 2) });
      const toggles = view.dom.querySelectorAll<HTMLButtonElement>(".cm-md-details-toggle");
      expect(toggles).toHaveLength(2);
      toggles[1]!.click();
      expect(view.state.doc.toString()).toBe(doc);

      view.dispatch({
        ...view.state.replaceSelection("X"),
        userEvent: "input.paste",
      });
      const out = view.state.doc.toString();
      expect(out).toBe(
        "<details open><summary>Outer</summary>X\n<details open><summary>Inner</summary>Secret</details></details>",
      );
      const state = view.state.field(detailsFoldField);
      expect(state.blocks).toHaveLength(2);
      expect(isDetailsBlockOpen(state, state.blocks[0]!)).toBe(true);
      expect(isDetailsBlockOpen(state, state.blocks[1]!)).toBe(false);
      expect(view.dom.textContent).not.toContain("Secret");
    } finally {
      cleanup();
    }
  });

  test("partial deletion from outer prose into a nested inline <details> preserves the nested opener line boundary", () => {
    const doc = [
      "<details open>",
      "<summary>Outer</summary>",
      "",
      "Before",
      "",
      "<details open><summary>Inner</summary>Body</details>",
      "",
      "</details>",
    ].join("\n");
    const { view, cleanup } = mountEditor(doc);
    try {
      const from = doc.indexOf("Before") + 3; // after `Bef`
      const to = doc.indexOf("Body") + 2; // after `Bo`
      view.dispatch({ selection: EditorSelection.range(from, to) });
      deleteCharBackward(view);
      const out = view.state.doc.toString();
      expect(out).toContain("Bef\n<details open><summary>Inner</summary>dy</details>");
      const state = view.state.field(detailsFoldField);
      expect(state.blocks).toHaveLength(2);
      expect(isDetailsBlockOpen(state, state.blocks[1]!)).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("an HTML table closing directly before </details> followed by an adjacent <details> still recognizes both sections", () => {
    const doc = [
      "<details open>",
      "<summary>A</summary>",
      "",
      "<table>",
      "<tr><td>Cell</td></tr>",
      "</table>",
      "</details>",
      "<details>",
      "<summary>B</summary>",
      "",
      "Body B",
      "",
      "</details>",
    ].join("\n");
    const { view, cleanup } = mountEditor(doc);
    try {
      const state = view.state.field(detailsFoldField);
      expect(state.blocks).toHaveLength(2);
      expect(state.blocks[0]!.summary?.text).toBe("A");
      expect(state.blocks[1]!.summary?.text).toBe("B");
      expect(isDetailsBlockOpen(state, state.blocks[0]!)).toBe(true);
      expect(isDetailsBlockOpen(state, state.blocks[1]!)).toBe(false);
      // Table inside A renders as rich HTML while B starts cleanly folded (no raw header).
      expect(view.dom.querySelector("table")).not.toBeNull();
      expect(view.dom.textContent).not.toContain("<summary>B</summary>");
      expect(view.dom.textContent).not.toContain("Body B");
    } finally {
      cleanup();
    }
  });

  test("inline summary editing encodes literal <details>/</summary> tags so the section stays balanced and foldable", () => {
    const doc = "<details open>\n<summary>Original</summary>\n\nBody paragraph.\n\n</details>";
    const { view, cleanup } = mountEditor(doc, true);
    try {
      const editBtn = view.dom.querySelector<HTMLButtonElement>(".cm-md-details-edit");
      expect(editBtn).not.toBeNull();
      editBtn!.click();

      const input = view.dom.querySelector<HTMLInputElement>(".cm-md-details-summary-input");
      expect(input).not.toBeNull();
      input!.value = "Using **bold** and <details> and </summary> tags";
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

      expect(view.state.doc.toString()).toContain(
        "<summary>Using **bold** and \\<details> and \\</summary> tags</summary>",
      );
      expect(detailsBlocksInState(view.state)).toHaveLength(1);
      const toggle = view.dom.querySelector<HTMLButtonElement>(".cm-md-details-toggle");
      expect(toggle).not.toBeNull();
      expect(toggle!.textContent).toContain("Using bold and <details> and </summary> tags");
      expect(toggle!.querySelector("strong")?.textContent).toBe("bold");

      // Section must still collapse and re-expand cleanly after the edit.
      toggle!.click();
      expect(view.dom.textContent).not.toContain("Body paragraph.");
      view.dom.querySelector<HTMLButtonElement>(".cm-md-details-toggle")!.click();
      expect(view.dom.textContent).toContain("Body paragraph.");
    } finally {
      cleanup();
    }
  });

  test("splits </details> and adjacent sibling <details> after a multiline compact-body continuation", () => {
    const doc = [
      "<details open><summary>A</summary>First",
      "continued</details><details open><summary>B</summary>- [ ] Check</details>",
    ].join("\n");
    const { view, cleanup } = mountEditor(doc, true);
    try {
      const cb = view.dom.querySelector<HTMLInputElement>(".cm-md-task-checkbox");
      expect(cb).not.toBeNull();
      expect(cb!.checked).toBe(false);
      cb!.click();
      expect(view.state.doc.toString()).toContain("<summary>B</summary>- [x] Check</details>");

      const endOfCheck = view.state.doc.toString().lastIndexOf("</details>");
      view.dispatch({ selection: EditorSelection.cursor(endOfCheck) });
      expect(pressKey(view, "Enter")).toBe(true);
      expect(view.state.doc.toString()).toContain("- [x] Check\n- [ ] \n</details>");
    } finally {
      cleanup();
    }

    // Multiline emphasis ending right before `</details>` stays styled across both lines.
    const emphDoc = [
      "<details open><summary>A</summary>**First",
      "continued**</details><details open><summary>B</summary>- [ ] Check</details>",
    ].join("\n");
    const { view: emphView, cleanup: emphCleanup } = mountEditor(emphDoc, true);
    try {
      expect(emphView.dom.querySelectorAll(".cm-md-strong").length).toBeGreaterThanOrEqual(2);
      expect(emphView.dom.querySelector(".cm-md-task-checkbox")).not.toBeNull();
      expect(emphView.dom.textContent).not.toContain("**");
    } finally {
      emphCleanup();
    }

    // Multiline task continuation ending in `</details><details ...>` keeps both
    // the first task's checkbox and the adjacent sibling section's disclosure + checkbox.
    const taskContDoc = [
      "<details open><summary>A</summary>- [ ] First",
      "continued</details><details open><summary>B</summary>- [ ] Check</details>",
    ].join("\n");
    const { view: taskView, cleanup: taskCleanup } = mountEditor(taskContDoc, true);
    try {
      const checkboxes = Array.from(
        taskView.dom.querySelectorAll<HTMLInputElement>(".cm-md-task-checkbox"),
      );
      expect(checkboxes).toHaveLength(2);
      expect(taskView.dom.querySelectorAll(".cm-md-details-toggle")).toHaveLength(2);
      checkboxes[1]!.click();
      expect(taskView.state.doc.toString()).toContain("<summary>B</summary>- [x] Check</details>");
    } finally {
      taskCleanup();
    }

    // A fenced code block opening directly after an inline `<details><summary>`
    // header containing literal `</details>` must not break subsequent closures.
    const inlineFenceDoc = [
      "<details open><summary>A</summary>~~~html",
      "</details>",
      "~~~",
      "text</details><details open><summary>B</summary>- [ ] Check</details>",
    ].join("\n");
    const { view: fenceView, cleanup: fenceCleanup } = mountEditor(inlineFenceDoc, true);
    try {
      const cb = fenceView.dom.querySelector<HTMLInputElement>(".cm-md-task-checkbox");
      expect(cb).not.toBeNull();
      expect(fenceView.dom.querySelectorAll(".cm-md-details-toggle")).toHaveLength(2);
      cb!.click();
      expect(fenceView.state.doc.toString()).toContain("<summary>B</summary>- [x] Check</details>");
    } finally {
      fenceCleanup();
    }

    // A `<details>` genuinely nested inside a Markdown list item stays owned by that list.
    const nestedInList = "- <details><summary>Inside list</summary>First\ncontinued</details>";
    const { view: listView, cleanup: listCleanup } = mountEditor(nestedInList, true);
    try {
      expect(listView.dom.querySelectorAll(".cm-md-details-toggle")).toHaveLength(0);
    } finally {
      listCleanup();
    }
  });

  test("keeps caret inside nested <details> when toolbar list formatting triggers an outer footer newline split", () => {
    const doc =
      "<details open><summary>Outer</summary><details open><summary>Inner</summary>Inner text</details> Outer tail</details>";
    const { view, cleanup } = mountEditor(doc, true);
    try {
      const caretInInner = doc.indexOf("Inner text") + "Inner".length;
      view.dispatch({ selection: EditorSelection.cursor(caretInInner) });

      toggleList(view, "bullet");
      const afterToggle = view.state.doc.toString();
      expect(afterToggle).toContain("<summary>Inner</summary>\n\n- Inner text\n\n</details>");

      // Typing immediately after formatting must land inside Inner, not in Outer before Inner.
      const head = view.state.selection.main.head;
      view.dispatch({
        changes: { from: head, to: head, insert: "!" },
        selection: EditorSelection.cursor(head + 1),
        userEvent: "input.type",
      });
      const finalDoc = view.state.doc.toString();
      expect(finalDoc).toContain("<summary>Inner</summary>\n\n- Inner! text\n\n</details>");
      expect(finalDoc).not.toContain("<summary>Outer</summary>\n\n!<details");
    } finally {
      cleanup();
    }
  });

  test("parses tasks after a multiline <summary> containing blank lines while keeping unclosed <summary> bounded", () => {
    const blankLineSummary = [
      "<details open>",
      "<summary>",
      "Title",
      "",
      "</summary>- [ ] Check",
      "</details>",
    ].join("\n");
    const { view, cleanup } = mountEditor(blankLineSummary, true);
    try {
      const cb = view.dom.querySelector<HTMLInputElement>(".cm-md-task-checkbox");
      expect(cb).not.toBeNull();
      expect(cb!.checked).toBe(false);
      cb!.click();
      expect(view.state.doc.toString()).toContain("</summary>- [x] Check\n</details>");

      const endOfCheck = view.state.doc.toString().lastIndexOf("\n</details>");
      view.dispatch({ selection: EditorSelection.cursor(endOfCheck) });
      expect(pressKey(view, "Enter")).toBe(true);
      expect(view.state.doc.toString()).toContain("</summary>- [x] Check\n- [ ] \n</details>");
    } finally {
      cleanup();
    }

    const withTextAfterBlank = [
      "<details open>",
      "<summary>",
      "Title 1",
      "",
      "Title 2</summary>- [ ] Check",
      "</details>",
    ].join("\n");
    const { view: textView, cleanup: textCleanup } = mountEditor(withTextAfterBlank, true);
    try {
      expect(textView.dom.querySelector(".cm-md-task-checkbox")).not.toBeNull();
      expect(textView.dom.textContent).not.toContain("</summary>");
    } finally {
      textCleanup();
    }

    const unclosedSummary = [
      "<details open>",
      "<summary>",
      "Unclosed title",
      "",
      "Still **bold** outside.",
      "</details>",
    ].join("\n");
    const { view: unclosedView, cleanup: unclosedCleanup } = mountEditor(unclosedSummary, true);
    try {
      expect(unclosedView.dom.querySelector(".cm-md-strong")?.textContent).toBe("bold");
      expect(unclosedView.dom.textContent).not.toContain("**bold**");
    } finally {
      unclosedCleanup();
    }
  });

  test("keeps folding intact when <summary> contains backslash-escaped <details> or </summary> tags", () => {
    const doc = "<details><summary>Use \\<details> tags</summary>Body</details>";
    const { view, cleanup } = mountEditor(doc, true);
    try {
      const btn = view.dom.querySelector<HTMLButtonElement>(".cm-md-details-toggle");
      expect(btn).not.toBeNull();
      expect(btn!.getAttribute("aria-expanded")).toBe("false");
      expect(btn!.textContent).toContain("Use <details> tags");
      expect(view.dom.textContent).not.toContain("Body");

      btn!.click();
      expect(view.dom.textContent).toContain("Body");
      expect(view.dom.textContent).not.toContain("</details>");
    } finally {
      cleanup();
    }
  });

  test("ordinary list and blockquote Enter after a same-line nested <details> preserve the nested section in visual and Raw modes", () => {
    const cases = [
      {
        doc: "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>- \n</details>",
        pos: "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>- ".length,
        expected:
          "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>\n</details>",
      },
      {
        doc: "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>- </details>",
        pos: "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>- ".length,
        expected:
          "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details></details>",
      },
      {
        doc: "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>- Item\n</details>",
        pos: "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>- Item".length,
        expected:
          "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>- Item\n- \n</details>",
      },
      {
        doc: "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>1. \n</details>",
        pos: "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>1. ".length,
        expected:
          "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>\n</details>",
      },
      {
        doc: "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>1. First\n</details>",
        pos: "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>1. First".length,
        expected:
          "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>1. First\n2. \n</details>",
      },
      {
        doc: "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>> \n</details>",
        pos: "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>> ".length,
        expected:
          "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>\n</details>",
      },
    ];

    for (const richPreview of [true, false]) {
      for (const tc of cases) {
        const { view, cleanup } = mountEditor(tc.doc, richPreview);
        try {
          view.dispatch({ selection: EditorSelection.cursor(tc.pos) });
          expect(pressKey(view, "Enter")).toBe(true);
          expect(view.state.doc.toString()).toBe(tc.expected);
        } finally {
          cleanup();
        }
      }
    }
  });

  test("parses tasks, emphasis, and CriticMarkup following a multiline nested </details> closing tag", () => {
    const taskDoc = [
      "<details open>",
      "<summary>Outer</summary>",
      "<details open>",
      "<summary>Inner</summary>",
      "Body",
      "</details>- [ ] Check",
      "</details>",
    ].join("\n");
    const { view, cleanup } = mountEditor(taskDoc, true);
    try {
      const cb = view.dom.querySelector<HTMLInputElement>(".cm-md-task-checkbox");
      expect(cb).not.toBeNull();
      expect(cb!.checked).toBe(false);
      cb!.click();
      expect(view.state.doc.toString()).toContain("</details>- [x] Check\n</details>");

      // Enter at end of the task continues cleanly without losing Inner.
      const endOfCheck = view.state.doc.toString().lastIndexOf("\n</details>");
      view.dispatch({ selection: EditorSelection.cursor(endOfCheck) });
      expect(pressKey(view, "Enter")).toBe(true);
      expect(view.state.doc.toString()).toContain("Body\n</details>- [x] Check\n- [ ] \n</details>");
    } finally {
      cleanup();
    }

    const richDoc = [
      "<details open>",
      "<summary>Outer</summary>",
      "<details open>",
      "<summary>Inner</summary>",
      "Body",
      "</details>**Bold** {>>@Alex: note<<}",
      "</details>",
    ].join("\n");
    const { view: richView, cleanup: richCleanup } = mountEditor(richDoc, true);
    try {
      expect(richView.dom.querySelector(".cm-md-strong")?.textContent).toBe("Bold");
      expect(richView.dom.querySelector(".cm-crit-comment-anchor")).not.toBeNull();
      expect(richView.dom.textContent).not.toContain("**Bold**");
      expect(richView.dom.textContent).not.toContain("{>>");
    } finally {
      richCleanup();
    }
  });

  test("task exit and continuation after a same-line nested <details> preserve the nested section in visual and Raw modes", () => {
    const emptyTaskDoc =
      "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>- [ ] </details>";
    const expectedAfterExit =
      "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details></details>";

    const nonEmptyTaskDoc =
      "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>- [ ] Check</details>";
    const expectedAfterContinue =
      "<details open><summary>Outer</summary><details open><summary>Inner</summary>Keep</details>- [ ] Check\n- [ ] \n</details>";

    const multiChildEmptyTaskDoc =
      "<details open><summary>Outer</summary><details open><summary>A</summary>One</details><details open><summary>B</summary>Two</details>- [ ] </details>";
    const expectedMultiAfterExit =
      "<details open><summary>Outer</summary><details open><summary>A</summary>One</details><details open><summary>B</summary>Two</details></details>";

    for (const richPreview of [true, false]) {
      const { view: exitView, cleanup: exitCleanup } = mountEditor(emptyTaskDoc, richPreview);
      try {
        exitView.dispatch({ selection: EditorSelection.cursor(emptyTaskDoc.lastIndexOf("</details>")) });
        expect(continueOrExitTask(exitView)).toBe(true);
        expect(exitView.state.doc.toString()).toBe(expectedAfterExit);
      } finally {
        exitCleanup();
      }

      const { view: contView, cleanup: contCleanup } = mountEditor(nonEmptyTaskDoc, richPreview);
      try {
        contView.dispatch({ selection: EditorSelection.cursor(nonEmptyTaskDoc.lastIndexOf("</details>")) });
        expect(continueOrExitTask(contView)).toBe(true);
        expect(contView.state.doc.toString()).toBe(expectedAfterContinue);
      } finally {
        contCleanup();
      }

      const { view: multiView, cleanup: multiCleanup } = mountEditor(multiChildEmptyTaskDoc, richPreview);
      try {
        multiView.dispatch({
          selection: EditorSelection.cursor(multiChildEmptyTaskDoc.lastIndexOf("</details>")),
        });
        expect(continueOrExitTask(multiView)).toBe(true);
        expect(multiView.state.doc.toString()).toBe(expectedMultiAfterExit);
      } finally {
        multiCleanup();
      }
    }
  });

  test("parses a sibling <details> starting directly after a multiline section's </details>", () => {
    const doc = [
      "<details open><summary>A</summary>",
      "",
      "- First",
      "",
      "</details><details open><summary>B</summary>**Second**</details>",
    ].join("\n");
    const { view, cleanup } = mountEditor(doc);
    try {
      expect(view.dom.querySelector(".cm-rich-unsupported")).toBeNull();
      const strongs = Array.from(view.dom.querySelectorAll(".cm-md-strong")).map((el) => el.textContent);
      expect(strongs).toContain("Second");
      expect(view.dom.textContent).not.toContain("**Second**");
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(2);
    } finally {
      cleanup();
    }
  });

  test("bounds unclosed <summary> at enclosing </details> or structural openers while preserving closed multiline summaries", () => {
    // Unclosed multiline <summary> bounded by enclosing </details> — outside task stays interactive.
    const unclosedDoc = "<details open>\n<summary>\nTitle\n</details>\n- [ ] Outside";
    const { view, cleanup } = mountEditor(unclosedDoc);
    try {
      const checkboxes = view.dom.querySelectorAll<HTMLInputElement>("input.cm-md-task-checkbox");
      expect(checkboxes.length).toBe(1);
      view.dispatch({ selection: EditorSelection.cursor(unclosedDoc.length) });
      expect(continueOrExitTask(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(`${unclosedDoc}\n- [ ] `);
    } finally {
      cleanup();
    }

    // Same-line unclosed <summary> terminated by </details> and followed by a sibling section.
    const inlineUnclosedDoc =
      "<details open><summary>Title</details><details open><summary>Next</summary>- [ ] Task</details>";
    const { view: inlineView, cleanup: inlineCleanup } = mountEditor(inlineUnclosedDoc);
    try {
      expect(inlineView.state.field(detailsFoldField).blocks).toHaveLength(2);
      expect(inlineView.dom.querySelectorAll("input.cm-md-task-checkbox").length).toBe(1);
    } finally {
      inlineCleanup();
    }

    // Unclosed <summary> bounded by a subsequent nested <details> opener.
    const openerBoundedDoc =
      "<details open>\n<summary>\nTitle\n<details open><summary>Inner</summary>\n- [ ] Inner task\n</details>\n</details>";
    const { view: openerView, cleanup: openerCleanup } = mountEditor(openerBoundedDoc);
    try {
      expect(openerView.state.field(detailsFoldField).blocks).toHaveLength(2);
      expect(openerView.dom.querySelectorAll("input.cm-md-task-checkbox").length).toBe(1);
    } finally {
      openerCleanup();
    }

    // Genuinely closed multiline summary (with blank line and code-quoted </details>) stays intact.
    const closedDoc = [
      "<details open>",
      "<summary>",
      "Title mentioning `</details>`",
      "",
      "Second paragraph",
      "</summary>",
      "- [ ] Inside",
      "</details>",
    ].join("\n");
    const { view: closedView, cleanup: closedCleanup } = mountEditor(closedDoc);
    try {
      expect(closedView.state.field(detailsFoldField).blocks).toHaveLength(1);
      expect(closedView.state.field(detailsFoldField).blocks[0]!.summary).not.toBeNull();
      expect(closedView.dom.querySelectorAll("input.cm-md-task-checkbox").length).toBe(1);
    } finally {
      closedCleanup();
    }
  });

  test("renders editable GFM tables, Setext headings, and link references whose final line ends with </details>", () => {
    const tableDoc = "<details open><summary>T</summary>\n\n| H |\n| --- |\n| V |</details>";
    const { view, cleanup } = mountEditor(tableDoc);
    try {
      const tree = ensureSyntaxTree(view.state, tableDoc.length, 1000)!;
      let tableFrom = -1;
      let tableTo = -1;
      let extracted: ReturnType<typeof extractMarkdownTable> = null;
      tree.iterate({
        enter(n) {
          if (n.name === "Table") {
            tableFrom = n.from;
            tableTo = n.to;
            extracted = extractMarkdownTable(view.state.doc, n.node);
          }
        },
      });
      expect(tableFrom).toBe(tableDoc.indexOf("| H |"));
      expect(tableTo).toBe(tableDoc.indexOf("</details>"));
      expect(extracted).not.toBeNull();
      expect(extracted!.header).toEqual(["H"]);
      expect(extracted!.rows).toEqual([["V"]]);

      // Visual editor renders the editable table with both header and body row and hides </details>.
      expect(view.dom.querySelectorAll(".cm-md-table").length).toBe(1);
      const headerText = view.dom.querySelector(".cm-md-table th")?.textContent ?? "";
      const cellText = view.dom.querySelector(".cm-md-table td")?.textContent ?? "";
      expect(headerText).toContain("H");
      expect(cellText).toContain("V");
      expect(view.dom.textContent).not.toContain("</details>");
    } finally {
      cleanup();
    }

    // Header-only 2-line table and compact table starting directly after </summary>.
    const twoLineTableDoc = "<details open><summary>T</summary>\n\n| H |\n| --- |</details>";
    const { view: twoLineView, cleanup: twoLineCleanup } = mountEditor(twoLineTableDoc);
    try {
      expect(twoLineView.dom.querySelectorAll(".cm-md-table").length).toBe(1);
      expect(twoLineView.dom.textContent).not.toContain("</details>");
    } finally {
      twoLineCleanup();
    }

    const compactTableDoc = "<details open><summary>T</summary>| H |\n| --- |\n| V |</details>";
    const { view: compactView, cleanup: compactCleanup } = mountEditor(compactTableDoc);
    try {
      expect(compactView.dom.querySelectorAll(".cm-md-table").length).toBe(1);
      expect(compactView.dom.querySelector(".cm-md-table td")?.textContent ?? "").toContain("V");
    } finally {
      compactCleanup();
    }

    // Setext heading and multiline LinkReference ending directly before </details>.
    const setextDoc = "<details open><summary>T</summary>\n\nHeading\n---</details>";
    const { view: setextView, cleanup: setextCleanup } = mountEditor(setextDoc);
    try {
      const tree = ensureSyntaxTree(setextView.state, setextDoc.length, 1000)!;
      const names: string[] = [];
      tree.iterate({
        enter(n) {
          if (n.name === "SetextHeading2") names.push(`${n.name}:${n.from}-${n.to}`);
        },
      });
      expect(names).toEqual([`SetextHeading2:${setextDoc.indexOf("Heading")}-${setextDoc.indexOf("</details>")}`]);
    } finally {
      setextCleanup();
    }

    const linkRefDoc = "<details open><summary>T</summary>\n\n[a]:\nhttps://example.com</details>";
    const { view: refView, cleanup: refCleanup } = mountEditor(linkRefDoc);
    try {
      const tree = ensureSyntaxTree(refView.state, linkRefDoc.length, 1000)!;
      const names: string[] = [];
      tree.iterate({
        enter(n) {
          if (n.name === "LinkReference") names.push(`${n.name}:${n.from}-${n.to}`);
        },
      });
      expect(names).toEqual([`LinkReference:${linkRefDoc.indexOf("[a]:")}-${linkRefDoc.indexOf("</details>")}`]);
    } finally {
      refCleanup();
    }
  });

  test("Setext block formatting preserves trailing </details> and adjacent sibling sections", () => {
    const doc =
      "<details open><summary>A</summary>Heading\n---</details><details open><summary>B</summary>Keep</details>";

    // Clearing Setext Heading in A to Normal text keeps B and its body intact.
    const { view: clearView, cleanup: clearCleanup } = mountEditor(doc);
    try {
      const headingFrom = doc.indexOf("Heading");
      clearView.dispatch({
        selection: EditorSelection.range(headingFrom, headingFrom + "Heading".length),
      });
      expect(currentBlockStyle(clearView.state)).toBe(2);
      setBlockStyle(clearView, 0);
      expect(clearView.state.doc.toString()).toBe(
        "<details open><summary>A</summary>Heading\n</details><details open><summary>B</summary>Keep</details>",
      );
      expect(clearView.state.field(detailsFoldField).blocks).toHaveLength(2);
    } finally {
      clearCleanup();
    }

    // Switching Setext Heading in A to Heading 1 preserves </details> and section B.
    const { view: h1View, cleanup: h1Cleanup } = mountEditor(doc);
    try {
      const headingFrom = doc.indexOf("Heading");
      h1View.dispatch({
        selection: EditorSelection.cursor(headingFrom),
      });
      setBlockStyle(h1View, 1);
      expect(h1View.state.doc.toString()).toBe(
        "<details open><summary>A</summary># Heading\n</details><details open><summary>B</summary>Keep</details>",
      );
      expect(h1View.state.field(detailsFoldField).blocks).toHaveLength(2);
    } finally {
      h1Cleanup();
    }

    // Caret in sibling section B on the underline's physical line is Normal text,
    // never misread as section A's Setext heading.
    const { view: bView, cleanup: bCleanup } = mountEditor(doc);
    try {
      const keepFrom = doc.indexOf("Keep");
      bView.dispatch({ selection: EditorSelection.cursor(keepFrom) });
      expect(currentBlockStyle(bView.state)).toBe(0);
      setBlockStyle(bView, 1);
      expect(bView.state.doc.toString()).toContain("<details open><summary>A</summary>Heading\n---</details>");
      expect(bView.state.doc.toString()).toContain("# Keep");
    } finally {
      bCleanup();
    }
  });

  test("escaped or code-quoted <!-- and {>> inside <summary> never swallow sections before later real comments", () => {
    const doc = "<details open>\n<summary>Old</summary>\n\nBody\n</details>\n\n<!-- later -->\n{>>note<<}";
    const { view, cleanup } = mountEditor(doc);
    try {
      const editBtn = view.dom.querySelector<HTMLButtonElement>(".cm-md-details-edit")!;
      editBtn.click();
      const input = view.dom.querySelector<HTMLInputElement>(".cm-md-details-summary-input")!;
      input.value = "Use <!-- and {>>";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

      expect(view.state.doc.toString()).toBe(
        "<details open>\n<summary>Use \\<!-- and \\{>></summary>\n\nBody\n</details>\n\n<!-- later -->\n{>>note<<}",
      );
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);
      expect(view.dom.querySelector(".cm-md-details-summary")?.textContent).toBe("Use <!-- and {>>");
      expect(view.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(1);
    } finally {
      cleanup();
    }

    // Inline code backticks quoting `<!--` inside <summary> are also ignored by the comment collector.
    const codeDoc = "<details open>\n<summary>Use `<!--`</summary>\n\nBody\n</details>\n\n<!-- real -->";
    const { view: codeView, cleanup: codeCleanup } = mountEditor(codeDoc);
    try {
      expect(codeView.state.field(detailsFoldField).blocks).toHaveLength(1);
      expect(codeView.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(1);
    } finally {
      codeCleanup();
    }
  });

  test("closed HTML containers ending directly before </details><details> preserve both sections while keeping nested <details> inside open containers", () => {
    const multiLineDivDoc =
      "<details open>\n<summary>A</summary>\n\n<div>\nNote\n</div></details><details open><summary>B</summary>**Body**</details>";
    const { view, cleanup } = mountEditor(multiLineDivDoc);
    try {
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(2);
      expect(view.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(2);
      const strongs = Array.from(view.dom.querySelectorAll(".cm-md-strong")).map((el) => el.textContent);
      expect(strongs).toContain("Body");
      expect(view.dom.textContent).not.toContain("**Body**");
    } finally {
      cleanup();
    }

    // Same-line closed container and void element ending before </details><details>.
    for (const inlineHtmlDoc of [
      "<details open>\n<summary>A</summary>\n\n<div>Note</div></details><details open><summary>B</summary>**Body**</details>",
      "<details open>\n<summary>A</summary>\n\n<hr></details><details open><summary>B</summary>**Body**</details>",
    ]) {
      const { view: inlineView, cleanup: inlineCleanup } = mountEditor(inlineHtmlDoc);
      try {
        expect(inlineView.state.field(detailsFoldField).blocks).toHaveLength(2);
        const strongs = Array.from(inlineView.dom.querySelectorAll(".cm-md-strong")).map((el) => el.textContent);
        expect(strongs).toContain("Body");
      } finally {
        inlineCleanup();
      }
    }

    // A <details> genuinely nested inside an open HTML container stays owned by the container.
    const nestedInDivDoc = "<div>\n<details open><summary>Inside</summary>Keep inside</details>\n</div>";
    const { view: nestedView, cleanup: nestedCleanup } = mountEditor(nestedInDivDoc);
    try {
      expect(nestedView.state.field(detailsFoldField).blocks).toHaveLength(0);
    } finally {
      nestedCleanup();
    }
  });

  test("ignores literal </details> inside <pre> when tracking open depth for list continuations and sibling sections", () => {
    const doc = [
      "<details open>",
      "<summary>A</summary>",
      "",
      "<pre>",
      "</details>",
      "</pre>",
      "",
      "- First",
      "continued</details><details open><summary>B</summary>- [ ] Check</details>",
    ].join("\n");
    const { view, cleanup } = mountEditor(doc);
    try {
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(2);
      expect(view.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(2);
      expect(view.dom.querySelectorAll("input.cm-md-task-checkbox").length).toBe(1);
    } finally {
      cleanup();
    }
  });

  test("parses compact Markdown and interactive tasks inside multiline <details>, <summary>, and </details> tags", () => {
    const doc = "<details\n open>\n<summary>T</summary>\n**bold**\n- [ ] Task\n</details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);
      const strongs = Array.from(view.dom.querySelectorAll(".cm-md-strong")).map((el) => el.textContent);
      expect(strongs).toEqual(["bold"]);
      expect(view.dom.textContent).not.toContain("**bold**");
      const checkbox = view.dom.querySelector<HTMLInputElement>("input.cm-md-task-checkbox");
      expect(checkbox).not.toBeNull();
      checkbox!.click();
      expect(view.state.doc.toString()).toBe(
        "<details\n open>\n<summary>T</summary>\n**bold**\n- [x] Task\n</details>",
      );
    } finally {
      cleanup();
    }

    // Multiline opening tag with quoted `>`, multiline <summary>, and trailing inline body.
    const quotedAndInlineDocs = [
      '<details\n data-label="a > b"\n open>\n<summary\n class="s">T</summary>\n**bold**\n- [ ] Task\n</details>',
      "<details\n open><summary>T</summary>**bold**</details>",
      "<details open>\n<summary>T</summary>\n**bold**\n</details\n><details open><summary>B</summary>- [ ] Second</details>",
    ];
    for (const d of quotedAndInlineDocs) {
      const { view: v, cleanup: c } = mountEditor(d);
      try {
        const strongs = Array.from(v.dom.querySelectorAll(".cm-md-strong")).map((el) => el.textContent);
        expect(strongs).toContain("bold");
        expect(v.dom.textContent).not.toContain("**bold**");
      } finally {
        c();
      }
    }
  });

  test("hides and protects complete multiline </details\\n> closing tags in expanded and folded views", () => {
    const doc = "<details open>\n<summary>T</summary>\nBody\n</details\n>";
    const { view, cleanup } = mountEditor(doc);
    try {
      const layout = view.state.field(detailsFoldField).layouts[0]!;
      expect(layout.footerRange).toEqual({ from: doc.indexOf("</details"), to: doc.length });
      expect(layout.foldedRange).toEqual({ from: 0, to: doc.length });
      expect(view.dom.textContent).not.toContain(">");

      // Attempting Backspace right after the multiline closing `>` must not corrupt the tag.
      view.dispatch({ selection: EditorSelection.cursor(doc.length) });
      deleteCharBackward(view);
      expect(view.state.doc.toString()).toBe(doc);

      // Folding hides the entire multiline closing tag as well.
      view.dispatch({ effects: toggleDetailsFold.of(0) });
      expect(view.dom.textContent).not.toContain(">");
      expect(view.dom.textContent).not.toContain("Body");
    } finally {
      cleanup();
    }
  });

  test("preserves multiline inline code spans containing literal </details> while still splitting real section footers", () => {
    const doc = "<details open>\n<summary>A</summary>\n\nText `foo\nbar </details>\nbaz`\n\nAfter\n</details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      const tree = ensureSyntaxTree(view.state, doc.length, 1000)!;
      const codeSpans: string[] = [];
      tree.iterate({
        enter(n) {
          if (n.name === "InlineCode") codeSpans.push(doc.slice(n.from, n.to));
        },
      });
      expect(codeSpans).toEqual(["`foo\nbar </details>\nbaz`"]);
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);
      const renderedCode = Array.from(view.dom.querySelectorAll(".cm-md-code")).map((el) => el.textContent);
      expect(renderedCode).toEqual(["foo", "bar </details>", "baz"]);
    } finally {
      cleanup();
    }

    // Initial body line, inline-header remainder, and post-sibling remainder opening
    // a multiline code span across literal `</details>` must preserve the code span too.
    for (const [docCase, expectedBlocks] of [
      ["<details open>\n<summary>A</summary>\n\nText `foo </details>\nbar`\n\nAfter\n</details>", 1],
      ["<details open><summary>A</summary>Text `foo </details>\nbar`\n</details>", 1],
      [
        "<details open><summary>Outer</summary><details open><summary>Inner</summary>X</details>Text `foo </details>\nbar`\n</details>",
        2,
      ],
    ] as const) {
      const { view: initView, cleanup: initCleanup } = mountEditor(docCase);
      try {
        const tree = ensureSyntaxTree(initView.state, docCase.length, 1000)!;
        const codeSpans: string[] = [];
        tree.iterate({
          enter(n) {
            if (n.name === "InlineCode") codeSpans.push(docCase.slice(n.from, n.to));
          },
        });
        expect(codeSpans).toEqual(["`foo </details>\nbar`"]);
        expect(initView.state.field(detailsFoldField).blocks).toHaveLength(expectedBlocks);
      } finally {
        initCleanup();
      }
    }

    // A multiline code span closing BEFORE a genuine mid-line `</details>` still splits the footer cleanly.
    const closedBeforeFooter =
      "<details open>\n<summary>A</summary>\n\nText `foo\nbar`</details><details open><summary>B</summary>**Ok**</details>";
    const { view: splitView, cleanup: splitCleanup } = mountEditor(closedBeforeFooter);
    try {
      expect(splitView.state.field(detailsFoldField).blocks).toHaveLength(2);
      const strongs = Array.from(splitView.dom.querySelectorAll(".cm-md-strong")).map((el) => el.textContent);
      expect(strongs).toContain("Ok");
    } finally {
      splitCleanup();
    }
  });

  test("blocks pure insertions inside expanded hidden header/footer wrappers and relocates Raw-mode carets on Visual mode entry", () => {
    const doc = "<details open>\n<summary>Title</summary>\n\nBody\n</details>";
    const { view, cleanup } = mountEditor(doc);
    try {
      // Simulate caret left right after `<` in `<details open>` (e.g. switched from Raw mode).
      view.dispatch({ selection: EditorSelection.cursor(1) });
      view.dispatch({
        changes: { from: 1, to: 1, insert: "X" },
        userEvent: "input.paste",
      });
      expect(view.state.doc.toString()).toBe(doc);
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);

      // Pure insertion inside hidden `</details>` footer is also blocked.
      const insideClose = doc.lastIndexOf("</details>") + 2;
      view.dispatch({ selection: EditorSelection.cursor(insideClose) });
      view.dispatch({
        changes: { from: insideClose, to: insideClose, insert: "Y" },
        userEvent: "input.type",
      });
      expect(view.state.doc.toString()).toBe(doc);

      // Relocating a caret inside `<details open>` moves it to the visible body start.
      view.dispatch({ selection: EditorSelection.cursor(1) });
      const relocatedHeader = relocateSelectionOutsideDetailsWrappers(view.state);
      expect(relocatedHeader).not.toBeNull();
      expect(relocatedHeader!.main.head).toBe(doc.indexOf("Body"));

      // Relocating a caret inside `</details>` moves it to the visible body end.
      view.dispatch({ selection: EditorSelection.cursor(insideClose) });
      const relocatedFooter = relocateSelectionOutsideDetailsWrappers(view.state);
      expect(relocatedFooter).not.toBeNull();
      expect(relocatedFooter!.main.head).toBe(doc.indexOf("Body") + "Body".length);

      // Ordinary body edits and valid boundary pastes at offset 0 and EOF remain allowed.
      const bodyEnd = doc.indexOf("Body") + "Body".length;
      view.dispatch({
        changes: { from: bodyEnd, to: bodyEnd, insert: "!" },
        userEvent: "input.type",
      });
      expect(view.state.doc.toString()).toBe(doc.replace("Body", "Body!"));
    } finally {
      cleanup();
    }

    // Document ending with `</details>  ` (trailing whitespace at EOF): typing or
    // pasting at EOF after switching from Raw to Visual inserts a separating newline
    // so the section remains recognized and protected in both expanded and folded states.
    for (const trailingDoc of [
      "<details open>\n<summary>Title</summary>\n\nBody\n</details>  ",
      "<details>\n<summary>Title</summary>\n\nBody\n</details>  ",
    ]) {
      const { view: eofView, cleanup: eofCleanup } = mountEditor(trailingDoc);
      try {
        eofView.dispatch({ selection: EditorSelection.cursor(trailingDoc.length) });
        expect(relocateSelectionOutsideDetailsWrappers(eofView.state)).toBeNull();
        eofView.dispatch({
          changes: { from: trailingDoc.length, to: trailingDoc.length, insert: "X" },
          userEvent: "input.paste",
        });
        expect(eofView.state.doc.toString()).toBe(`${trailingDoc}\nX`);
        expect(eofView.state.field(detailsFoldField).blocks).toHaveLength(1);
      } finally {
        eofCleanup();
      }
    }
  });

  test("Enter on nested list+blockquote inside inline <details> continues the innermost context in Visual and Raw modes", () => {
    // `- > Quote` inside inline `<details>` continues with `  > ` inside the existing list item.
    for (const richPreview of [true, false]) {
      const doc = "<details open><summary>T</summary>- > Quote</details>";
      const { view, cleanup } = mountEditor(doc, richPreview);
      try {
        const afterQuote = doc.indexOf("Quote") + "Quote".length;
        view.dispatch({ selection: EditorSelection.cursor(afterQuote) });
        expect(continueOrExitDetailsMarkup(view)).toBe(true);
        expect(view.state.doc.toString()).toBe(
          "<details open><summary>T</summary>- > Quote\n  > \n</details>",
        );
        expect(view.state.selection.main.head).toBe(
          "<details open><summary>T</summary>- > Quote\n  > ".length,
        );
      } finally {
        cleanup();
      }
    }

    // Ordered list + blockquote (`1. > Quote`) continues with `   > `, and empty `- > ` exits only the inner quote.
    {
      const doc = "<details open><summary>T</summary>1. > Quote</details>";
      const { view, cleanup } = mountEditor(doc);
      try {
        const afterQuote = doc.indexOf("Quote") + "Quote".length;
        view.dispatch({ selection: EditorSelection.cursor(afterQuote) });
        expect(continueOrExitDetailsMarkup(view)).toBe(true);
        expect(view.state.doc.toString()).toBe(
          "<details open><summary>T</summary>1. > Quote\n   > \n</details>",
        );
      } finally {
        cleanup();
      }
    }
    {
      const doc = "<details open><summary>T</summary>- > </details>";
      const { view, cleanup } = mountEditor(doc);
      try {
        const endOfQuote = doc.indexOf("</details>");
        view.dispatch({ selection: EditorSelection.cursor(endOfQuote) });
        expect(continueOrExitDetailsMarkup(view)).toBe(true);
        expect(view.state.doc.toString()).toBe("<details open><summary>T</summary>- </details>");
      } finally {
        cleanup();
      }
    }
    // Blockquote containing a list item (`> - Item`) continues the inner list inside the blockquote.
    {
      const doc = "<details open><summary>T</summary>> - Item</details>";
      const { view, cleanup } = mountEditor(doc, false);
      try {
        const afterItem = doc.indexOf("Item") + "Item".length;
        view.dispatch({ selection: EditorSelection.cursor(afterItem) });
        expect(continueOrExitDetailsMarkup(view)).toBe(true);
        expect(view.state.doc.toString()).toBe(
          "<details open><summary>T</summary>> - Item\n> - \n</details>",
        );
      } finally {
        cleanup();
      }
    }
  });

  test("Raw-mode Enter on tasks following a multiline <details\\n open> tag preserves the opening tag", () => {
    const emptyDoc = "<details\n open>- [ ] \n</details>";
    {
      const { view, cleanup } = mountEditor(emptyDoc, false);
      try {
        const endOfTask = emptyDoc.indexOf("\n</details>");
        view.dispatch({ selection: EditorSelection.cursor(endOfTask) });
        expect(continueOrExitTask(view)).toBe(true);
        expect(view.state.doc.toString()).toBe("<details\n open>\n</details>");
      } finally {
        cleanup();
      }
    }

    const nonEmptyDoc = "<details\n open>- [ ] Task\n</details>";
    {
      const { view, cleanup } = mountEditor(nonEmptyDoc, false);
      try {
        const afterTask = nonEmptyDoc.indexOf("Task") + "Task".length;
        view.dispatch({ selection: EditorSelection.cursor(afterTask) });
        expect(continueOrExitTask(view)).toBe(true);
        expect(view.state.doc.toString()).toBe("<details\n open>- [ ] Task\n- [ ] \n</details>");
      } finally {
        cleanup();
      }
    }
  });

  test("recognizes multiline </summary\\n> closing tags and renders following bold and interactive tasks", () => {
    for (const doc of [
      "<details open>\n<summary>T</summary\n>**Body**\n- [ ] Check\n</details>",
      "<details open><summary>T</summary\n>**Body**\n- [ ] Check\n</details>",
      "<details open><summary\n>T</summary\n>**Body**\n- [ ] Check\n</details>",
    ]) {
      const { view, cleanup } = mountEditor(doc);
      try {
        expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);
        const strongs = Array.from(view.dom.querySelectorAll(".cm-md-strong")).map(
          (el) => el.textContent,
        );
        expect(strongs).toEqual(["Body"]);
        expect(view.dom.textContent).not.toContain("**Body**");
        const checkbox = view.dom.querySelector<HTMLInputElement>("input.cm-md-task-checkbox");
        expect(checkbox).not.toBeNull();
        checkbox!.click();
        expect(view.state.doc.toString()).toBe(doc.replace("- [ ] Check", "- [x] Check"));
      } finally {
        cleanup();
      }
    }
  });

  test("keeps <details> inside consecutive HTML containers owned by their container while splitting after all containers close", () => {
    const nestedInTableDoc = [
      "<div>Intro</div>",
      "<table>",
      "<tr><td>",
      "<details><summary>Cell</summary>Body</details>",
      "</td></tr>",
      "</table>",
    ].join("\n");
    {
      const { view, cleanup } = mountEditor(nestedInTableDoc);
      try {
        expect(view.state.field(detailsFoldField).blocks).toHaveLength(0);
        expect(view.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(0);
        expect(view.dom.querySelectorAll(".cm-md-html-block table").length).toBe(1);
      } finally {
        cleanup();
      }
    }

    const closedContainersBeforeSibling = [
      "<details open><summary>A</summary>",
      "<div>Intro</div>",
      "<table><tr><td>Cell</td></tr></table>",
      "</details><details open><summary>B</summary>- [ ] Check</details>",
    ].join("\n");
    {
      const { view, cleanup } = mountEditor(closedContainersBeforeSibling);
      try {
        expect(view.state.field(detailsFoldField).blocks).toHaveLength(2);
        expect(view.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(2);
        expect(view.dom.querySelectorAll("input.cm-md-task-checkbox").length).toBe(1);
      } finally {
        cleanup();
      }
    }
  });

  test("inline formatting (Cmd+B / Cmd+I / Cmd+U) crossing <details> wrappers formats editable body segments only", () => {
    // Select All + Cmd+B on single-line expanded <details> wraps Body, not the wrapper tags.
    {
      const doc = "<details open><summary>T</summary>Body</details>";
      const { view, cleanup } = mountEditor(doc);
      try {
        selectAll(view);
        expect(toggleStrong(view)).toBe(true);
        expect(view.state.doc.toString()).toBe("<details open><summary>T</summary>**Body**</details>");
        expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);
        expect(Array.from(view.dom.querySelectorAll(".cm-md-strong")).map((el) => el.textContent)).toEqual(["Body"]);

        // Select All + Cmd+B again unwraps cleanly.
        selectAll(view);
        expect(toggleStrong(view)).toBe(true);
        expect(view.state.doc.toString()).toBe(doc);

        // Cmd+I and Cmd+U also wrap Body inside the wrapper.
        selectAll(view);
        expect(toggleEmphasis(view)).toBe(true);
        expect(view.state.doc.toString()).toBe("<details open><summary>T</summary>*Body*</details>");
        selectAll(view);
        expect(toggleEmphasis(view)).toBe(true);
        selectAll(view);
        expect(toggleUnderline(view)).toBe(true);
        expect(view.state.doc.toString()).toBe("<details open><summary>T</summary><u>Body</u></details>");
      } finally {
        cleanup();
      }
    }

    // Cross-wrapper selection formats surrounding prose and open body while skipping folded sections.
    {
      const doc = [
        "Intro",
        "<details open><summary>Open</summary>Inside</details>",
        "<details><summary>Folded</summary>Hidden</details>",
      ].join("\n");
      const { view, cleanup } = mountEditor(doc);
      try {
        selectAll(view);
        expect(toggleStrong(view)).toBe(true);
        expect(view.state.doc.toString()).toBe(
          [
            "**Intro**",
            "<details open><summary>Open</summary>**Inside**</details>",
            "<details><summary>Folded</summary>Hidden</details>",
          ].join("\n"),
        );
      } finally {
        cleanup();
      }
    }

    // Select All + Cmd+B on a sole folded <details> leaves it untouched.
    {
      const doc = "<details><summary>Folded</summary>Hidden</details>";
      const { view, cleanup } = mountEditor(doc);
      try {
        selectAll(view);
        expect(toggleStrong(view)).toBe(true);
        expect(view.state.doc.toString()).toBe(doc);
      } finally {
        cleanup();
      }
    }
  });

  test("multiline HTML closing tags (</div\\n>) close their container so following </details> and sibling <details> parse", () => {
    for (const doc of [
      [
        "<details open><summary>A</summary>",
        "<div>Text</div",
        ">",
        "</details><details open><summary>B</summary>- [ ] Check</details>",
      ].join("\n"),
      [
        "<details open><summary>A</summary>",
        "<div>Text</div",
        "></details><details open><summary>B</summary>- [ ] Check</details>",
      ].join("\n"),
    ]) {
      const { view, cleanup } = mountEditor(doc);
      try {
        expect(view.state.field(detailsFoldField).blocks).toHaveLength(2);
        expect(view.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(2);
        const checkbox = view.dom.querySelector<HTMLInputElement>("input.cm-md-task-checkbox");
        expect(checkbox).not.toBeNull();
        checkbox!.click();
        expect(view.state.doc.toString()).toBe(doc.replace("- [ ] Check", "- [x] Check"));
      } finally {
        cleanup();
      }
    }

    // A genuinely open multiline HTML container still owns a nested <details>.
    const openMultilineContainer = [
      '<div title="a > b',
      'still attr">',
      "<details><summary>Inner</summary>Body</details>",
      "</div>",
    ].join("\n");
    {
      const { view, cleanup } = mountEditor(openMultilineContainer);
      try {
        expect(view.state.field(detailsFoldField).blocks).toHaveLength(0);
      } finally {
        cleanup();
      }
    }
  });

  test("ignores comment openers quoted inside HTML tag attributes while still skipping real comments", () => {
    const htmlCommentAttr = [
      '<details open data-note="<!--">',
      "<summary>T</summary>",
      "Body",
      "</details>",
      "<!-- <details><summary>Commented</summary>Hidden</details> -->",
    ].join("\n");
    {
      const { view, cleanup } = mountEditor(htmlCommentAttr);
      try {
        const blocks = view.state.field(detailsFoldField).blocks;
        expect(blocks).toHaveLength(1);
        expect(blocks[0]!.summary?.text).toBe("T");
        expect(view.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(1);
      } finally {
        cleanup();
      }
    }

    const criticAttr = [
      '<details open data-note="{>>">',
      "<summary>T</summary>",
      "Body",
      "</details>",
      "{>> <details><summary>Commented</summary>Hidden</details> <<}",
    ].join("\n");
    {
      const { view, cleanup } = mountEditor(criticAttr);
      try {
        const blocks = view.state.field(detailsFoldField).blocks;
        expect(blocks).toHaveLength(1);
        expect(blocks[0]!.summary?.text).toBe("T");
      } finally {
        cleanup();
      }
    }
  });

  test("keeps literal </details> inside raw HTML text elements (<textarea>) intact in parser and fold layout", () => {
    const cases = [
      "<details open><summary>T</summary><textarea>one </details> two</textarea></details>",
      [
        "<details open><summary>T</summary><textarea>one",
        "</details> two</textarea>",
        "</details>",
      ].join("\n"),
      [
        "<details open><summary>T</summary><textarea>one",
        "</details> two</textarea></details>",
      ].join("\n"),
    ];
    for (const doc of cases) {
      const { view, cleanup } = mountEditor(doc);
      try {
        const foldState = view.state.field(detailsFoldField);
        expect(foldState.blocks).toHaveLength(1);
        const block = foldState.blocks[0]!;
        expect(block.closeTagFrom).toBe(doc.lastIndexOf("</details>"));
        expect(view.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(1);
        // Verify Lezer never splits the <textarea> body into a spurious </details> HTMLBlock.
        const tree = ensureSyntaxTree(view.state, doc.length, 1000)!;
        const htmlBlocks: Array<{ from: number; to: number }> = [];
        tree.iterate({
          enter: (node) => {
            if (node.name === "HTMLBlock") htmlBlocks.push({ from: node.from, to: node.to });
          },
        });
        expect(htmlBlocks).toEqual([
          { from: 0, to: block.headerTo },
          { from: block.bodyFrom, to: doc.indexOf("</textarea>") + "</textarea>".length },
          { from: block.closeTagFrom, to: doc.length },
        ]);
      } finally {
        cleanup();
      }
    }
  });

  test("splits multiline </details\\n> after inline body text and after multiline leaf continuations", () => {
    for (const doc of [
      "<details open><summary>A</summary>Body</details\n><details open><summary>B</summary>- [ ] Check</details>",
      [
        "<details open><summary>A</summary>",
        "Line 1",
        "Line 2</details",
        "><details open><summary>B</summary>- [ ] Check</details>",
      ].join("\n"),
    ]) {
      const { view, cleanup } = mountEditor(doc);
      try {
        expect(view.state.field(detailsFoldField).blocks).toHaveLength(2);
        expect(view.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(2);
        const checkbox = view.dom.querySelector<HTMLInputElement>("input.cm-md-task-checkbox");
        expect(checkbox).not.toBeNull();
        checkbox!.click();
        expect(view.state.doc.toString()).toBe(doc.replace("- [ ] Check", "- [x] Check"));
      } finally {
        cleanup();
      }
    }
  });

  test("hands trailing </details><details> boundaries back after <pre>, <script>, and <style> close", () => {
    for (const tag of ["pre", "script", "style"]) {
      const doc = [
        "<details open><summary>A</summary>",
        `<${tag}>`,
        "Text",
        `</${tag}></details><details open><summary>B</summary>- [ ] Check</details>`,
      ].join("\n");
      const { view, cleanup } = mountEditor(doc);
      try {
        expect(view.state.field(detailsFoldField).blocks).toHaveLength(2);
        expect(view.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(2);
        const checkbox = view.dom.querySelector<HTMLInputElement>("input.cm-md-task-checkbox");
        expect(checkbox).not.toBeNull();
        checkbox!.click();
        expect(view.state.doc.toString()).toBe(doc.replace("- [ ] Check", "- [x] Check"));
      } finally {
        cleanup();
      }
    }
  });

  test("delegates fenced code openers with </details> in their info string before scanning for closing tags", () => {
    for (const fence of ["~~~", "```"]) {
      const doc = [
        `<details open><summary>T</summary>${fence}html </details>`,
        "code",
        fence,
        "</details>",
      ].join("\n");
      const { view, cleanup } = mountEditor(doc);
      try {
        const blocks = view.state.field(detailsFoldField).blocks;
        expect(blocks).toHaveLength(1);
        expect(blocks[0]!.closeTagFrom).toBe(doc.lastIndexOf("</details>"));
        expect(view.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(1);
        const tree = ensureSyntaxTree(view.state, doc.length, 1000)!;
        const fenced: Array<{ from: number; to: number }> = [];
        tree.iterate({
          enter: (node) => {
            if (node.name === "FencedCode") fenced.push({ from: node.from, to: node.to });
          },
        });
        expect(fenced).toEqual([
          { from: doc.indexOf(fence), to: doc.lastIndexOf(fence) + fence.length },
        ]);
      } finally {
        cleanup();
      }
    }

    // Inline 3-backtick code (contains closing backticks on the same line) is NOT a fence opener.
    const inlineThreeBackticks = "<details open><summary>T</summary>```code```</details>";
    {
      const { view, cleanup } = mountEditor(inlineThreeBackticks);
      try {
        const blocks = view.state.field(detailsFoldField).blocks;
        expect(blocks).toHaveLength(1);
        expect(blocks[0]!.closeTagFrom).toBe(inlineThreeBackticks.lastIndexOf("</details>"));
      } finally {
        cleanup();
      }
    }
  });

  test("recognizes adjacent sibling starting with a multiline <details\\n open> tag while excluding trailing prose", () => {
    const doc = "<details open><summary>A</summary>One</details><details\n open><summary>B</summary>Two</details>";
    {
      const { view, cleanup } = mountEditor(doc);
      try {
        const blocks = view.state.field(detailsFoldField).blocks;
        expect(blocks).toHaveLength(2);
        expect(blocks[0]!.summary?.text).toBe("A");
        expect(blocks[1]!.summary?.text).toBe("B");
        expect(view.dom.querySelectorAll(".cm-md-details-toggle").length).toBe(2);
      } finally {
        cleanup();
      }
    }

    // Arbitrary trailing prose or an unclosed multiline tag after </details> stays excluded.
    for (const invalid of [
      "<details open><summary>A</summary>One</details> trailing prose",
      "<details open><summary>A</summary>One</details><details\n unclosed",
    ]) {
      const { view, cleanup } = mountEditor(invalid);
      try {
        expect(view.state.field(detailsFoldField).blocks).toHaveLength(0);
      } finally {
        cleanup();
      }
    }
  });

  test("ignores literal </summary> inside multiline comments, code spans, and HTML attributes within <summary>", () => {
    const cases = [
      [
        "<details open>",
        "<summary>Title <!--",
        "</summary>",
        "--></summary>- [ ] Task",
        "</details>",
      ].join("\n"),
      [
        "<details open><summary>Title <!-- </summary>",
        "--></summary>- [ ] Task",
        "</details>",
      ].join("\n"),
      [
        "<details open>",
        "<summary>Title `",
        "</summary>",
        "`</summary>- [ ] Task",
        "</details>",
      ].join("\n"),
      [
        "<details open>",
        "<summary>Title {>>",
        "</summary>",
        "<<}</summary>- [ ] Task",
        "</details>",
      ].join("\n"),
      [
        "<details open>",
        '<summary>Title <span title="',
        "</summary>",
        '">x</span></summary>- [ ] Task',
        "</details>",
      ].join("\n"),
    ];
    for (const doc of cases) {
      const { view, cleanup } = mountEditor(doc);
      try {
        const blocks = view.state.field(detailsFoldField).blocks;
        expect(blocks).toHaveLength(1);
        expect(blocks[0]!.summary?.closeTo).toBe(doc.lastIndexOf("</summary>") + "</summary>".length);
        const checkbox = view.dom.querySelector<HTMLInputElement>("input.cm-md-task-checkbox");
        expect(checkbox).not.toBeNull();
        checkbox!.click();
        expect(view.state.doc.toString()).toBe(doc.replace("- [ ] Task", "- [x] Task"));
      } finally {
        cleanup();
      }
    }
  });

  test("rejects move.drop onto a folded section atomically without deleting source prose, while allowing valid drops", () => {
    const doc = [
      "Drag me.",
      "",
      "<details>",
      "<summary>Hidden</summary>",
      "",
      "Inside.",
      "</details>",
      "",
      "After.",
    ].join("\n");
    const { view, cleanup } = mountEditor(doc);
    try {
      const foldState = view.state.field(detailsFoldField);
      const layout = foldState.layouts[0]!;
      expect(layout.block.defaultOpen).toBe(false);
      expect(foldState.overrides.get(layout.block.openTagFrom)).toBeUndefined();
      // Dropping at the folded widget's opening or closing boundary (inside
      // foldedAtomic's ±1 span) must cancel the entire move.drop so "Drag me."
      // is never deleted without being reinserted.
      for (const dropPos of [layout.foldedRange.from, layout.foldedRange.to]) {
        view.dispatch({
          changes: [
            { from: 0, to: 8, insert: "" },
            { from: dropPos, to: dropPos, insert: "Drag me." },
          ],
          userEvent: "move.drop",
        });
        expect(view.state.doc.toString()).toBe(doc);
      }

      // Ordinary valid drop into visible prose after the folded section works.
      const afterEnd = doc.length;
      view.dispatch({
        changes: [
          { from: 0, to: 8, insert: "" },
          { from: afterEnd, to: afterEnd, insert: " Drag me." },
        ],
        userEvent: "move.drop",
      });
      expect(view.state.doc.toString()).toBe(doc.slice(8) + " Drag me.");
    } finally {
      cleanup();
    }
  });

  test("stops backtick matching at whitespace-only blank lines (LF and CRLF) so balanced <details> stays recognized", () => {
    for (const eol of ["\n", "\r\n"]) {
      const doc = [
        "<details open>",
        "<summary>T</summary>",
        "Text `unfinished",
        "  \t",
        "</details>",
        "Outside `tail",
      ].join(eol);
      const { view, cleanup } = mountEditor(doc);
      try {
        const blocks = view.state.field(detailsFoldField).blocks;
        expect(blocks).toHaveLength(1);
        expect(blocks[0]!.summary?.text).toBe("T");
      } finally {
        cleanup();
      }
    }
  });

  test("parses and renders consecutive 4-space indented lines after a compact <details><summary> header as one literal CodeBlock", () => {
    const doc = [
      "<details open><summary>T</summary>    **first**",
      "    **second**",
      "</details>",
      "",
      "```ts",
      "const ok = 1;",
      "```",
    ].join("\n");
    const { view, cleanup } = mountEditor(doc);
    try {
      const codeBlocks: Array<{ from: number; to: number; text: string }> = [];
      syntaxTree(view.state).iterate({
        enter: (node) => {
          if (node.name === "CodeBlock") {
            codeBlocks.push({
              from: node.from,
              to: node.to,
              text: view.state.doc.sliceString(node.from, node.to),
            });
          }
        },
      });
      expect(codeBlocks).toHaveLength(1);
      expect(codeBlocks[0]!.text).toBe("**first**\n    **second**");
      expect(view.state.field(detailsFoldField).blocks).toHaveLength(1);

      const widgets = Array.from(view.dom.querySelectorAll<HTMLElement>(".cm-md-code-block"));
      expect(widgets).toHaveLength(2);
      const indentedCode = widgets[0]!.querySelector("pre > code");
      expect(indentedCode).not.toBeNull();
      expect(indentedCode!.textContent).toBe("**first**\n**second**");
      expect(widgets[0]!.querySelector("strong")).toBeNull();

      const fencedCode = widgets[1]!.querySelector("pre > code");
      expect(fencedCode).not.toBeNull();
      expect(fencedCode!.getAttribute("data-language")).toBe("ts");
      expect(fencedCode!.textContent).toBe("const ok = 1;");
    } finally {
      cleanup();
    }
  });
});
