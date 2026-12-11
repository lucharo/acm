import { describe, expect, test } from "bun:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { CriticMarkup } from "./criticMarkupParser";
import { standaloneInsertionTokensField } from "./standaloneInsertion";
import {
  buildHide,
  buildStyle,
  headingPreviewClass,
  previewStyleNeedsRebuild,
  shouldHideHeadingMark,
} from "./markdownPreview";

function focusedView(doc: string, cursor: number): EditorView {
  const state = EditorState.create({
    doc,
    selection: { anchor: cursor },
    extensions: [
      markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
      standaloneInsertionTokensField,
    ],
  });
  return {
    state,
    visibleRanges: [{ from: 0, to: doc.length }],
    hasFocus: true,
  } as unknown as EditorView;
}

describe("predictable heading preview", () => {
  test("a Setext heading stays raw while the cursor is on its underline line", () => {
    expect(headingPreviewClass("SetextHeading2", true)).toBeNull();
    expect(shouldHideHeadingMark("SetextHeading2", true)).toBe(false);
  });

  test("a Setext heading renders as a heading while editing its title line (no jump)", () => {
    expect(headingPreviewClass("SetextHeading1", false)).toBe("cm-md-h1");
    expect(shouldHideHeadingMark("SetextHeading1", false)).toBe(true);

    const doc = "Title\n===\nBody";
    const viewOnTitle = focusedView(doc, 2); // inside "Title"
    const classes: string[] = [];
    buildStyle(viewOnTitle).between(0, doc.length, (_f, _t, d) => {
      if (typeof d.spec.class === "string") classes.push(d.spec.class);
    });
    const hidden: string[] = [];
    buildHide(viewOnTitle).between(0, doc.length, (f, t) => {
      hidden.push(doc.slice(f, t));
    });

    expect(classes).toContain("cm-md-h1");
    expect(hidden).toEqual(["==="]);
  });

  test("typing --- directly below a paragraph never swallows the paragraph while the caret is on ---", () => {
    const doc = "Ordinary paragraph\n---";
    const viewOnUnderline = focusedView(doc, doc.length); // end of "---"
    const classes: string[] = [];
    buildStyle(viewOnUnderline).between(0, doc.length, (_f, _t, d) => {
      if (typeof d.spec.class === "string") classes.push(d.spec.class);
    });
    const hidden: string[] = [];
    buildHide(viewOnUnderline).between(0, doc.length, (f, t) => {
      hidden.push(doc.slice(f, t));
    });

    expect(classes).not.toContain("cm-md-h2");
    expect(hidden).toEqual([]);
  });

  test("ATX headings keep their rich preview on the active line", () => {
    expect(headingPreviewClass("ATXHeading2", true)).toBe("cm-md-h2");
    expect(shouldHideHeadingMark("ATXHeading2", true)).toBe(true);
  });

  test("ordinary paragraph nodes never receive heading styling", () => {
    expect(headingPreviewClass("Paragraph", true)).toBeNull();
  });

  test("focus and selection changes rebuild style only when a Setext heading is visible", () => {
    expect(
      previewStyleNeedsRebuild({
        docChanged: false,
        viewportChanged: false,
        selectionSet: false,
        focusChanged: true,
        treeChanged: false,
        hasVisibleSetext: true,
      }),
    ).toBe(true);
    expect(
      previewStyleNeedsRebuild({
        docChanged: false,
        viewportChanged: false,
        selectionSet: true,
        focusChanged: false,
        treeChanged: false,
        hasVisibleSetext: false,
      }),
    ).toBe(false);
    expect(
      previewStyleNeedsRebuild({
        docChanged: false,
        viewportChanged: false,
        selectionSet: false,
        focusChanged: true,
        treeChanged: false,
        hasVisibleSetext: false,
      }),
    ).toBe(false);
  });
});
