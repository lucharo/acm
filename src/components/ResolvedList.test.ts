import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { undecidedRemovals, type DecisionEvent } from "../lib/decision";
import { pastThreadEvents } from "../lib/pastThreads";
import ResolvedList from "./ResolvedList";

const shown = (event: DecisionEvent, content: string) =>
  renderToStaticMarkup(createElement(ResolvedList, { past: pastThreadEvents([event], content), content, author: "Luis", onPutBack: () => {} }))
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

describe("the Resolved list (#108)", () => {
  const before = "The {==old mill==}{>>@claude: SUGGEST: new mill<<}{>>@Luis: Which one?<<} closed.";
  const gone = undecidedRemovals(before, "The old mill closed.", [], "claude", "cli")[0];

  test("says what each was about, what was said and how it ended", () => {
    const text = shown(gone, "The old mill closed.");
    expect(text).toContain("old mill claude suggested “new mill” Removed by claude · Just now");
    expect(text).toContain("Put back 1 more");
  });

  test("says when the text is gone, and offers nothing for an applied suggestion alone", () => {
    expect(shown(gone, "The factory closed.")).toContain("its text is no longer in the document");
    const applied = { ...gone, action: "apply" as const, actor: "Luis", resultingText: "new mill", comments: gone.comments!.slice(0, 1) };
    const text = shown(applied, "The new mill closed.");
    expect(text).toContain("Applied · Just now");
    expect(text).not.toContain("Put back");
  });
});
