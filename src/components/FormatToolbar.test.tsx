import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MOD } from "../lib/platform";
import FormatToolbar from "./FormatToolbar";

const noop = () => {};

describe("FormatToolbar", () => {
  test("offers Bold, Italic, Underline in that order, each naming its shortcut (#38)", () => {
    const html = renderToStaticMarkup(
      <FormatToolbar view={null} selectionTick={0} hasSelection={false} onInsertFootnote={noop} onAddComment={noop} onMakeSuggestion={noop} />,
    );

    const labels = [...html.matchAll(/title="([^"]+)" aria-label="(Bold|Italic|Underline|Insert link)"/g)].map(
      (m) => [m[2], m[1]],
    );
    expect(labels).toEqual([
      ["Bold", `Bold (${MOD}B)`],
      ["Italic", `Italic (${MOD}I)`],
      ["Underline", `Underline (${MOD}U)`],
      ["Insert link", "Insert link"],
    ]);
  });

  test("offers Bulleted list, Numbered list, and Checklist in order", () => {
    const html = renderToStaticMarkup(
      <FormatToolbar view={null} selectionTick={0} hasSelection={false} onInsertFootnote={noop} onAddComment={noop} onMakeSuggestion={noop} />,
    );

    const labels = [...html.matchAll(/title="([^"]+)" aria-label="(Bulleted list|Numbered list|Checklist)"/g)].map(
      (m) => [m[2], m[1]],
    );
    expect(labels).toEqual([
      ["Bulleted list", "Bulleted list"],
      ["Numbered list", "Numbered list"],
      ["Checklist", "Checklist"],
    ]);
  });
});
