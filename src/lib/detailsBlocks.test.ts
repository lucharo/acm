import { describe, expect, test } from "bun:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";

import { CriticMarkup } from "../editor/criticMarkupParser";
import {
  detailsNestingDepthAt,
  detailsSummaryLabel,
  findDetailsBlocks,
  htmlBlockOwnedByDetails,
  trimDetailsFromHtmlBlock,
} from "./detailsBlocks";

describe("findDetailsBlocks", () => {
  test("parses multi-block GFM details with summary, bold body, and list", () => {
    const doc = [
      "Intro paragraph.",
      "",
      "<details>",
      "<summary>Voice memo transcript (14 Dec)</summary>",
      "",
      "First paragraph with **bold** and a [link](https://example.com).",
      "",
      "- Item one",
      "- Item two",
      "",
      "</details>",
      "",
      "Outro.",
    ].join("\n");

    const blocks = findDetailsBlocks(doc);
    expect(blocks).toHaveLength(1);
    const [block] = blocks;
    expect(block!.defaultOpen).toBe(false);
    expect(block!.singleLine).toBe(false);
    expect(block!.depth).toBe(0);
    expect(block!.parentIndex).toBeNull();
    expect(block!.summary?.text).toBe("Voice memo transcript (14 Dec)");
    expect(detailsSummaryLabel(block!)).toBe("Voice memo transcript (14 Dec)");
    expect(doc.slice(block!.from, block!.to)).toBe(
      doc.slice(doc.indexOf("<details>"), doc.indexOf("</details>") + "</details>".length),
    );
    expect(doc.slice(block!.bodyFrom, block!.bodyTo)).toContain("First paragraph with **bold**");
  });

  test("parses inline-open multi-block, compact multi-line, and compact single-line forms", () => {
    const inlineOpen = "<details><summary>Title</summary>\n\nBody\n\n</details>";
    const [b1] = findDetailsBlocks(inlineOpen);
    expect(b1).toBeDefined();
    expect(b1!.singleLine).toBe(false);
    expect(detailsSummaryLabel(b1!)).toBe("Title");
    expect(inlineOpen.slice(b1!.bodyFrom, b1!.bodyTo).trim()).toBe("Body");

    const compactMulti = "<details>\n<summary>Compact</summary>\nBody line\n</details>";
    const [b2] = findDetailsBlocks(compactMulti);
    expect(b2).toBeDefined();
    expect(b2!.singleLine).toBe(false);
    expect(detailsSummaryLabel(b2!)).toBe("Compact");
    expect(compactMulti.slice(b2!.bodyFrom, b2!.bodyTo).trim()).toBe("Body line");

    const compactSingle = "<details><summary>Quick</summary> Inline body </details>";
    const [b3] = findDetailsBlocks(compactSingle);
    expect(b3).toBeDefined();
    expect(b3!.singleLine).toBe(true);
    expect(detailsSummaryLabel(b3!)).toBe("Quick");
    expect(compactSingle.slice(b3!.bodyFrom, b3!.bodyTo)).toBe(" Inline body ");
  });

  test("detects the boolean open attribute accurately without false positives", () => {
    const doc = [
      "<details open>\n<summary>A</summary>\n\nBody\n\n</details>",
      "<details open=\"\">\n<summary>B</summary>\n\nBody\n\n</details>",
      "<DETAILS class=\"note\" OPEN=\"open\">\n<summary>C</summary>\n\nBody\n\n</DETAILS>",
      "<details data-open=\"true\" class=\"open\">\n<summary>D</summary>\n\nBody\n\n</details>",
    ].join("\n\n");

    const blocks = findDetailsBlocks(doc);
    expect(blocks.map((b) => [detailsSummaryLabel(b), b.defaultOpen])).toEqual([
      ["A", true],
      ["B", true],
      ["C", true],
      ["D", false],
    ]);
  });

  test("falls back to Details when summary is missing, empty, or appears after body text", () => {
    const noSummary = "<details>\n\nBody without summary.\n\n</details>";
    const [b1] = findDetailsBlocks(noSummary);
    expect(b1!.summary).toBeNull();
    expect(detailsSummaryLabel(b1!)).toBe("Details");

    const emptySummary = "<details>\n<summary>   </summary>\n\nBody.\n\n</details>";
    const [b2] = findDetailsBlocks(emptySummary);
    expect(b2!.summary).not.toBeNull();
    expect(detailsSummaryLabel(b2!)).toBe("Details");

    const lateSummary = "<details>\n\nLead paragraph.\n\n<summary>Not header</summary>\n\n</details>";
    const [b3] = findDetailsBlocks(lateSummary);
    expect(b3!.summary).toBeNull();
    expect(detailsSummaryLabel(b3!)).toBe("Details");
  });

  test("matches adjacent siblings and nested details with exact depth and parent links", () => {
    const doc = [
      "<details>",
      "<summary>Outer</summary>",
      "",
      "Outer body",
      "",
      "<details>",
      "<summary>Inner</summary>",
      "",
      "Inner body",
      "",
      "</details>",
      "",
      "</details>",
      "<details>",
      "<summary>Adjacent sibling</summary>",
      "",
      "Sibling body",
      "",
      "</details>",
    ].join("\n");

    const blocks = findDetailsBlocks(doc);
    expect(blocks.map((b) => ({
      label: detailsSummaryLabel(b),
      depth: b.depth,
      parentIndex: b.parentIndex,
    }))).toEqual([
      { label: "Outer", depth: 0, parentIndex: null },
      { label: "Inner", depth: 1, parentIndex: 0 },
      { label: "Adjacent sibling", depth: 0, parentIndex: null },
    ]);

    expect(detailsNestingDepthAt(doc.indexOf("Outer body"), blocks)).toBe(1);
    expect(detailsNestingDepthAt(doc.indexOf("Inner body"), blocks)).toBe(2);
    expect(detailsNestingDepthAt(doc.indexOf("Sibling body"), blocks)).toBe(1);
  });

  test("nested inner summary does not attach to an outer details that lacks its own summary", () => {
    const doc = [
      "<details>",
      "",
      "<details>",
      "<summary>Inner only</summary>",
      "",
      "Inner body",
      "",
      "</details>",
      "",
      "</details>",
    ].join("\n");

    const blocks = findDetailsBlocks(doc);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.summary).toBeNull();
    expect(detailsSummaryLabel(blocks[0]!)).toBe("Details");
    expect(detailsSummaryLabel(blocks[1]!)).toBe("Inner only");
  });

  test("discards unclosed outer details and stray closers while preserving matched blocks at depth 0", () => {
    const doc = [
      "</details>",
      "",
      "<details>",
      "<summary>Unclosed</summary>",
      "",
      "<details>",
      "<summary>Matched</summary>",
      "",
      "Body",
      "",
      "</details>",
    ].join("\n");

    const blocks = findDetailsBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(detailsSummaryLabel(blocks[0]!)).toBe("Matched");
    expect(blocks[0]!.depth).toBe(0);
    expect(blocks[0]!.parentIndex).toBeNull();
  });

  test("skips code blocks, inline code, HTML comments, CriticMarkup comments, and inline prose", () => {
    const doc = [
      "```html",
      "<!-- unclosed html comment in code",
      "<details><summary>Fenced</summary>Body</details>",
      "```",
      "",
      "    <details><summary>Indented</summary>Body</details>",
      "",
      "Inline `<details><summary>Code</summary>Body</details>` here.",
      "",
      "<!--",
      "<details><summary>HTML comment</summary>Body</details>",
      "-->",
      "",
      "Prose {>>@Alex: <details><summary>Review comment</summary>Body</details><<} text.",
      "",
      "Inline <details><summary>Inline prose</summary>Body</details> sentence.",
      "",
      "> <details><summary>Quoted</summary>Body</details>",
      "",
      "<details>",
      "<summary>Real with `</details>` in backticks</summary>",
      "",
      "Mentions `</details>` inside inline code.",
      "",
      "</details>",
    ].join("\n");

    const state = EditorState.create({
      doc,
      extensions: [markdown({ base: markdownLanguage, extensions: [CriticMarkup] })],
    });
    const withTree = findDetailsBlocks(doc, { tree: syntaxTree(state) });
    const withoutTree = findDetailsBlocks(doc);

    for (const blocks of [withTree, withoutTree]) {
      expect(blocks).toHaveLength(1);
      expect(detailsSummaryLabel(blocks[0]!)).toBe("Real with `</details>` in backticks");
      expect(doc.slice(blocks[0]!.bodyFrom, blocks[0]!.bodyTo)).toContain("Mentions `</details>`");
    }
  });

  test("htmlBlockOwnedByDetails claims details markup but leaves inner HTML tables untouched", () => {
    const doc = [
      "<details>",
      "<summary>With table</summary>",
      "",
      "<table><tr><td>Cell</td></tr></table>",
      "",
      "</details>",
    ].join("\n");

    const blocks = findDetailsBlocks(doc);
    const openEnd = doc.indexOf("</summary>") + "</summary>".length;
    const tableFrom = doc.indexOf("<table>");
    const tableTo = doc.indexOf("</table>") + "</table>".length;
    const closeFrom = doc.indexOf("</details>");

    expect(htmlBlockOwnedByDetails(0, openEnd, blocks)).toBe(true);
    expect(htmlBlockOwnedByDetails(tableFrom, tableTo, blocks)).toBe(false);
    expect(htmlBlockOwnedByDetails(closeFrom, doc.length, blocks)).toBe(true);
  });

  test("preserves literal </details> inside a fenced code block with blank lines in a compact section", () => {
    const doc = [
      "<details>",
      "<summary>Fence with blank line</summary>",
      "```html",
      "line 1",
      "",
      "</details>",
      "```",
      "After fence.",
      "</details>",
    ].join("\n");

    const blocks = findDetailsBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.to).toBe(doc.length);
    const body = doc.slice(blocks[0]!.bodyFrom, blocks[0]!.bodyTo);
    expect(body).toContain("```html\nline 1\n\n</details>\n```");
    expect(body).toContain("After fence.");
  });

  test("does not split <details> nested inside enclosing HTML tables or Markdown list items", () => {
    const inTable = [
      "<table>",
      "<tr><td>",
      "<details>",
      "<summary>Cell</summary>",
      "Hi",
      "</details>",
      "</td></tr>",
      "</table>",
    ].join("\n");
    expect(findDetailsBlocks(inTable)).toHaveLength(0);

    const tableInOuter = [
      "<details>",
      "<summary>Outer</summary>",
      "",
      inTable,
      "",
      "After table.",
      "",
      "</details>",
    ].join("\n");
    const outerBlocks = findDetailsBlocks(tableInOuter);
    expect(outerBlocks).toHaveLength(1);
    expect(outerBlocks[0]!.to).toBe(tableInOuter.length);
    expect(tableInOuter.slice(outerBlocks[0]!.bodyFrom, outerBlocks[0]!.bodyTo)).toContain("After table.");

    const inList = [
      "- First item",
      "",
      "  <details>",
      "  <summary>Nested in list</summary>",
      "",
      "  Inside list",
      "",
      "  </details>",
      "",
      "- Second item",
    ].join("\n");
    expect(findDetailsBlocks(inList)).toHaveLength(0);
  });

  test("handles CRLF line endings without discarding balanced <details> sections", () => {
    const doc = [
      "Intro",
      "",
      "<details>",
      "<summary>CRLF section</summary>",
      "",
      "**bold** body",
      "",
      "</details>",
      "",
      "Outro",
    ].join("\r\n");

    const blocks = findDetailsBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(detailsSummaryLabel(blocks[0]!)).toBe("CRLF section");
    expect(doc.slice(blocks[0]!.openTagFrom, blocks[0]!.closeTagTo)).toStartWith("<details>");
    expect(doc.slice(blocks[0]!.openTagFrom, blocks[0]!.closeTagTo)).toEndWith("</details>");
    expect(doc.slice(blocks[0]!.bodyFrom, blocks[0]!.bodyTo)).toContain("**bold** body");
  });

  test("ignores backslash-escaped \\</details> while honouring even-backslash \\\\</details>", () => {
    const doc = [
      "<details>",
      "<summary>Escaped</summary>",
      "",
      "Literal \\</details>",
      "",
      "Still inside.",
      "",
      "</details>",
    ].join("\n");
    const blocks = findDetailsBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.to).toBe(doc.length);
    const body = doc.slice(blocks[0]!.bodyFrom, blocks[0]!.bodyTo);
    expect(body).toContain("Literal \\</details>");
    expect(body).toContain("Still inside.");

    const singleLine = "<details><summary>Esc</summary> Literal \\</details> </details>";
    const singleBlocks = findDetailsBlocks(singleLine);
    expect(singleBlocks).toHaveLength(1);
    expect(singleBlocks[0]!.to).toBe(singleLine.length);
    expect(singleLine.slice(singleBlocks[0]!.bodyFrom, singleBlocks[0]!.bodyTo)).toContain("Literal \\</details>");

    const evenBackslash = "<details><summary>Even</summary> Backslash \\\\</details>";
    const evenBlocks = findDetailsBlocks(evenBackslash);
    expect(evenBlocks).toHaveLength(1);
    expect(evenBlocks[0]!.to).toBe(evenBackslash.length);

    const escapedInSummary = "<details><summary>Use \\<details> and \\</summary> tags</summary>Body</details>";
    const summaryBlocks = findDetailsBlocks(escapedInSummary);
    expect(summaryBlocks).toHaveLength(1);
    expect(detailsSummaryLabel(summaryBlocks[0]!)).toBe("Use \\<details> and \\</summary> tags");
    expect(escapedInSummary.slice(summaryBlocks[0]!.bodyFrom, summaryBlocks[0]!.bodyTo)).toBe("Body");

    const evenInSummary = "<details><summary>Slash \\\\</summary>Body</details>";
    const evenSummaryBlocks = findDetailsBlocks(evenInSummary);
    expect(evenSummaryBlocks).toHaveLength(1);
    expect(detailsSummaryLabel(evenSummaryBlocks[0]!)).toBe("Slash \\\\");
    expect(evenInSummary.slice(evenSummaryBlocks[0]!.bodyFrom, evenSummaryBlocks[0]!.bodyTo)).toBe("Body");

    const commentInSummary = "<details><summary>Note <!-- <details> --></summary>Body</details>";
    const commentSummaryBlocks = findDetailsBlocks(commentInSummary);
    expect(commentSummaryBlocks).toHaveLength(1);
    expect(commentInSummary.slice(commentSummaryBlocks[0]!.bodyFrom, commentSummaryBlocks[0]!.bodyTo)).toBe("Body");
  });

  test("trimDetailsFromHtmlBlock separates an inner HTML table ending right before </details>", () => {
    const doc = [
      "<details open>",
      "<summary>T</summary>",
      "<table><tr><td>Hi</td></tr></table>",
      "</details>",
    ].join("\n");
    const blocks = findDetailsBlocks(doc);
    const tableFrom = doc.indexOf("<table>");
    const tableTo = doc.indexOf("</table>") + "</table>".length;
    // Simulate Lezer absorbing `\n</details>` into the table's HTMLBlock.
    const trimmed = trimDetailsFromHtmlBlock(doc, tableFrom, doc.length, blocks);
    expect(trimmed).toEqual({ from: tableFrom, to: tableTo });
    expect(trimDetailsFromHtmlBlock(doc, 0, doc.indexOf("<summary>") - 1, blocks)).toBeNull();
    expect(trimDetailsFromHtmlBlock(doc, doc.indexOf("</details>"), doc.length, blocks)).toBeNull();
  });

  test("recognizes adjacent compact siblings on the same line while still rejecting inline prose", () => {
    const siblings = "<details><summary>A</summary>One</details><details><summary>B</summary>Two</details>";
    const blocks = findDetailsBlocks(siblings);
    expect(blocks).toHaveLength(2);
    expect(detailsSummaryLabel(blocks[0]!)).toBe("A");
    expect(detailsSummaryLabel(blocks[1]!)).toBe("B");
    expect(blocks[0]!.depth).toBe(0);
    expect(blocks[1]!.depth).toBe(0);
    expect(siblings.slice(blocks[1]!.bodyFrom, blocks[1]!.bodyTo)).toBe("Two");

    const prose = "Hello <details><summary>A</summary>One</details><details><summary>B</summary>Two</details>";
    expect(findDetailsBlocks(prose)).toHaveLength(0);
  });
});
