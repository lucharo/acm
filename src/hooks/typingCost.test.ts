import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import type { ReactTestRenderer } from "react-test-renderer";
import { MarkdownParser } from "@lezer/markdown";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";

import { CriticMarkup } from "../editor/criticMarkupParser";
import { commentStacksField, suggestCardsField } from "../editor/criticMarkupView";
import { useDocDerived } from "./useDocDerived";

// Counts the Markdown characters parsed from scratch, so the cost of a key press is
// held as an amount of work, not a time that varies with the machine.
const createParse = MarkdownParser.prototype.createParse;
let parsed = 0;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  parsed = 0;
  MarkdownParser.prototype.createParse = function (input, fragments, ranges) {
    if (fragments.length === 0) parsed += input.length;
    return createParse.call(this, input, fragments, ranges);
  };
});

afterEach(() => {
  MarkdownParser.prototype.createParse = createParse;
});

function document(suggestions: number, marker: string): string {
  const paragraphs = Array.from({ length: suggestions }, (_, i) => {
    const group = i % 3 === 0 ? `[g:set${i % 4}]` : "";
    return `Paragraph ${i} says {==some words==}{>>@ana: ${marker}${group}: other words ${i}<<} and goes on for a while after them.`;
  });
  return `The line being typed.\n\n${paragraphs.join("\n\n")}\n`;
}

/** Characters parsed by the editor's comment layers and the review panel for one
 *  letter typed at the top of the document, after it has already been drawn once. */
function parsedForOneKey(doc: string): number {
  let state = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
      suggestCardsField,
      commentStacksField,
    ],
  });
  let cards = 0;
  const Panel = ({ text }: { text: string }) => {
    cards = useDocDerived(text).suggestCardList.length;
    return null;
  };
  let panel!: ReactTestRenderer;
  act(() => {
    panel = create(createElement(Panel, { text: doc }));
  });
  expect(cards).toBe(doc.split("SUGGEST").length - 1);

  parsed = 0;
  state = state.update({ changes: { from: 3, insert: "x" } }).state;
  act(() => panel.update(createElement(Panel, { text: state.doc.toString() })));
  const cost = parsed;
  act(() => panel.unmount());
  return cost;
}

describe("the work one key press costs", () => {
  test("does not grow with the number of suggested edits", () => {
    const plain = parsedForOneKey(document(30, "REMARK!")); // same length, no suggestion
    const suggested = parsedForOneKey(document(30, "SUGGEST"));

    expect(plain).toBeGreaterThan(0); // the counter sees the parses
    expect(suggested).toBe(plain);
  });

  test("is one parse of the document and one with its comments blanked", () => {
    const doc = document(20, "SUGGEST"); // a text no other test has parsed

    expect(parsedForOneKey(doc) / (doc.length + 1)).toBeCloseTo(2, 5);
  });
});
