import { describe, expect, test } from "bun:test";

import {
  CARD_CONNECTOR_Y,
  CARD_LEFT,
  PAGE_TRACK_WIDTH,
  RAIL_TRACK_WIDTH,
  railTrackWidth,
  cardAnchorRanges,
  commentEdgeVisible,
  commentRailExpanded,
  commentStatusOccluded,
  connectorPath,
  anchorNeedsCentring,
  innerScrollerTakesWheel,
  layoutSidebarCards,
  readingGridColumns,
  reviewAnchorPos,
  stepReviewCard,
  tokenAnchorPos,
  visualLineEndX,
} from "./commentRail";
import { groupCards, scanTokens } from "./criticmarkup";
import type { SidebarCard } from "./types";
import type { WheelBox } from "./commentRail";

describe("comment edge visibility", () => {
  test("automatic mode hides an empty rail and opens for visible review cards", () => {
    expect(commentRailExpanded("auto", false, false)).toBe(false);
    expect(commentRailExpanded("auto", true, false)).toBe(true);
  });

  test("show and hide override the visible comment count", () => {
    expect(commentRailExpanded("show", false, false)).toBe(true);
    expect(commentRailExpanded("hide", true, false)).toBe(false);
  });

  test("an explicit authoring action temporarily opens the rail", () => {
    expect(commentRailExpanded("hide", true, true)).toBe(true);
  });

  test("the comments-edge toggle reflects the narrow mobile review surface", () => {
    expect(commentEdgeVisible("auto", false, false, true)).toBe(true);
    expect(commentEdgeVisible("hide", false, false, true)).toBe(false);
  });

  test("the rail-status pill hides only while a review card occupies its corner", () => {
    expect(commentStatusOccluded([{ top: 8, bottom: 96 }])).toBe(true);
    expect(commentStatusOccluded([{ top: 52, bottom: 140 }])).toBe(false);
    expect(commentStatusOccluded([{ top: -90, bottom: -2 }])).toBe(false);
  });

  test("any visible card can occlude the status corner after scrolling", () => {
    expect(
      commentStatusOccluded([
        { top: -120, bottom: -20 },
        { top: 20, bottom: 110 },
      ]),
    ).toBe(true);
  });
});

describe("innerScrollerTakesWheel (#67)", () => {
  // A popover list inside a card inside the rail: only the list scrolls.
  function tree(list: Partial<WheelBox>) {
    const rail: WheelBox = { scrollTop: 0, scrollHeight: 800, clientHeight: 800, scrollable: false, parent: null };
    const card: WheelBox = { scrollTop: 0, scrollHeight: 300, clientHeight: 300, scrollable: false, parent: rail };
    const scroller: WheelBox = { scrollTop: 0, scrollHeight: 900, clientHeight: 240, scrollable: true, parent: card, ...list };
    const row: WheelBox = { scrollTop: 0, scrollHeight: 20, clientHeight: 20, scrollable: false, parent: scroller };
    return { row };
  }

  test("a scrollable list with room in the wheel's direction keeps the wheel", () => {
    const { row } = tree({ scrollTop: 100 });
    expect([innerScrollerTakesWheel(row, 40), innerScrollerTakesWheel(row, -40)]).toEqual([true, true]);
  });

  test("a list at its end hands the wheel back to the document", () => {
    const top = tree({ scrollTop: 0 });
    const bottom = tree({ scrollTop: 660 });
    expect([
      innerScrollerTakesWheel(top.row, -40),
      innerScrollerTakesWheel(bottom.row, 40),
    ]).toEqual([false, false]);
  });

  test("a card with nothing to scroll forwards the wheel", () => {
    const { row } = tree({ scrollable: false });
    expect(innerScrollerTakesWheel(row, 40)).toBe(false);
  });
});

describe("stepReviewCard (#43)", () => {
  const card = (id: string, from: number, commentIds: string[] = [id]): SidebarCard => ({
    kind: "comment",
    id,
    from,
    to: from + 10,
    comments: commentIds.map((cid) => ({ id: cid, type: "comment", from, to: from + 10, raw: "", author: null, body: "" })),
  });
  // Deliberately out of document order: stepping follows offsets, not array order.
  const cards = [card("c", 300), card("a", 100, ["a", "a-reply"]), card("b", 200)];

  test("steps forward and back in document order and wraps at both ends", () => {
    expect([
      stepReviewCard(cards, "a", 1)?.id,
      stepReviewCard(cards, "b", -1)?.id,
      stepReviewCard(cards, "c", 1)?.id,
      stepReviewCard(cards, "a", -1)?.id,
    ]).toEqual(["b", "a", "a", "c"]);
  });

  test("finds the active card through any of its comments", () => {
    expect(stepReviewCard(cards, "a-reply", 1)?.id).toBe("b");
  });

  test("with no active card, opens the first or the last", () => {
    expect([stepReviewCard(cards, null, 1)?.id, stepReviewCard(cards, null, -1)?.id]).toEqual(["a", "c"]);
  });

  test("returns null when there is nothing to step to", () => {
    expect([stepReviewCard([], null, 1), stepReviewCard([card("a", 1)], "a", 1)]).toEqual([null, null]);
  });
});

describe("anchorNeedsCentring (#43)", () => {
  // Viewport from y=100 to y=900: the comfortable band is 124..700.
  test("leaves an anchor that already sits in the upper three quarters alone", () => {
    expect(anchorNeedsCentring(300, 320, 100, 900)).toBe(false);
  });

  test("centres an anchor near the bottom edge, where its card would be cut off", () => {
    expect(anchorNeedsCentring(820, 840, 100, 900)).toBe(true);
  });

  test("centres an anchor above the top or off-screen", () => {
    expect([anchorNeedsCentring(90, 110, 100, 900), anchorNeedsCentring(2000, 2020, 100, 900)]).toEqual([true, true]);
  });
});

describe("centred reading grid layout", () => {
  test("uses a symmetric 3-column grid so opening the rail keeps the page centred on wide viewports", () => {
    expect(PAGE_TRACK_WIDTH).toBe(740);
    expect(RAIL_TRACK_WIDTH).toBe(320);
    expect(CARD_LEFT).toBe(10);
    expect(CARD_CONNECTOR_Y).toBe(20);
    expect(readingGridColumns(false)).toBe("minmax(0, 1fr) minmax(0, 740px) minmax(0px, 1fr)");
    expect(readingGridColumns(true)).toBe("minmax(0, 1fr) minmax(0, 740px) minmax(320px, 1fr)");
  });

  test("keeps the cards beside the page in a narrower window where another program shows it", () => {
    const at = (hosted: boolean) => [800, 799, 560, 559].map((width) => railTrackWidth(width, hosted));
    expect(at(false)).toEqual([320, 0, 0, 0]);
    expect(at(true)).toEqual([320, 284, 284, 0]);
  });
});

describe("visualLineEndX", () => {
  test("picks the rightmost rect on the anchor's visual line and ignores other wrapped lines", () => {
    const rects = [
      // Visual lines 1-3 of a wrapped paragraph fill the full prose width (680)
      { top: 343, bottom: 361, right: 680, width: 640 },
      { top: 370, bottom: 388, right: 676, width: 636 },
      { top: 397, bottom: 415, right: 682, width: 642 },
      // Visual line 4 is a short final line ending at x=420
      { top: 424, bottom: 442, right: 200, width: 160 },
      { top: 424, bottom: 442, right: 420, width: 220 },
    ];
    expect(visualLineEndX(rects, 424, 442, 160, 680, 720)).toBe(430);
  });

  test("starts after intervening text when the highlight is on the left of a full line", () => {
    const rects = [
      { top: 424, bottom: 442, right: 180, width: 140 },
      { top: 424, bottom: 442, right: 665, width: 485 },
    ];
    expect(visualLineEndX(rects, 424, 442, 180, 680, 720)).toBe(675);
  });

  test("ignores zero-width trailing whitespace rects on the visual line", () => {
    const rects = [
      { top: 424, bottom: 442, right: 310, width: 120 },
      { top: 424, bottom: 442, right: 690, width: 0 },
    ];
    expect(visualLineEndX(rects, 424, 442, 310, 680, 720)).toBe(320);
  });

  test("clamps the origin dot to maxRight so wide lines never spill past the page edge", () => {
    const rects = [{ top: 424, bottom: 442, right: 718, width: 678 }];
    expect(visualLineEndX(rects, 424, 442, 718, 680, 720)).toBe(720);
  });

  test("falls back when no rendered line rects overlap the anchor line", () => {
    expect(visualLineEndX([], 424, 442, 180, 680, 720)).toBe(690);
  });
});

describe("connectorPath", () => {
  test("draws a straight horizontal line when the anchor and card entry are level", () => {
    expect(connectorPath(-40, 433, -10, 10, 433)).toBe("M -40 433 L 10 433");
  });

  test("stays strictly horizontal across the page and bends only in the desk gap when vertically offset", () => {
    expect(connectorPath(-200, 14, -10, 10, 28)).toBe(
      "M -200 14 L -10 14 C 0 14, 0 28, 10 28",
    );
  });

  test("curves directly when startX is already at or right of pageEdgeX", () => {
    expect(connectorPath(-4, 14, -10, 10, 28)).toBe(
      "M -4 14 C 3 14, 3 28, 10 28",
    );
  });
});

describe("layoutSidebarCards", () => {
  test("aligns the active card header level with its anchor line midpoint", () => {
    const out = layoutSidebarCards(
      [{ id: "c1", anchorY: 433, startX: -35, height: 120 }],
      "c1",
    );
    expect(out.get("c1")).toEqual({ anchorY: 433, cardY: 413, startX: -35 });
  });

  test("the active card stays below its groups' cards, and they go to their place together", () => {
    const cards = [
      { id: "above", anchorY: 190, startX: -30, height: 100 },
      { id: "group", anchorY: 220, startX: -30, height: 90 },
      { id: "other", anchorY: 220, startX: -30, height: 50 },
      { id: "first", anchorY: 220, startX: -30, height: 120 },
    ];
    const at = (...headerIds: string[]) => {
      const out = layoutSidebarCards(cards, "first", { headerIds });
      return ["group", "other", "first"].map((id) => out.get(id)!.cardY);
    };
    expect(at("group", "other")).toEqual([200, 306, 372]);
    expect(at("group")[2]).toBe(306);
    expect(at()).toEqual([286, 392, 200]); // any other active card floats over the rest
  });

  test("clamps cards near the top of the document to minTop", () => {
    const out = layoutSidebarCards(
      [{ id: "top", anchorY: 14, startX: -40, height: 100 }],
      "top",
    );
    expect(out.get("top")).toEqual({ anchorY: 14, cardY: 8, startX: -40 });
  });

  test("stacks resting neighbours downward while lifting the active card magnetically to its anchor line", () => {
    const out = layoutSidebarCards(
      [
        { id: "c1", anchorY: 200, startX: -30, height: 100 },
        { id: "c2", anchorY: 230, startX: -45, height: 90 },
      ],
      "c2",
    );
    expect(out.get("c1")).toEqual({ anchorY: 200, cardY: 180, startX: -30 });
    expect(out.get("c2")).toEqual({ anchorY: 230, cardY: 210, startX: -45 });

    const resting = layoutSidebarCards(
      [
        { id: "c1", anchorY: 200, startX: -30, height: 100 },
        { id: "c2", anchorY: 230, startX: -45, height: 90 },
      ],
      null,
    );
    // c1 occupies 180..280, + 16px gap => c2 rests at 296
    expect(resting.get("c2")).toEqual({ anchorY: 230, cardY: 296, startX: -45 });
  });
});

describe("cardAnchorRanges", () => {
  test("resolves highlight inner spans and inline suggestion spans while skipping point comments and standalone blocks", () => {
    const doc = [
      "First {==highlighted phrase==}{>>@alice: note<<} end.",
      "Second {>>@bob: point note<<} here.",
      "Empty {====}{>>@carol: empty<<} here.",
      "Inline {++added words++} edit.",
      "",
      "{++## Standalone section\n\nParagraph text++}",
    ].join("\n");
    const tokens = scanTokens(doc);
    const cards = groupCards(tokens, doc);
    const ranges = cardAnchorRanges(doc, cards, tokens);

    const bySnippet = (snippet: string) => {
      const card = cards.find((c) => doc.slice(c.from, c.to).includes(snippet));
      expect(card).toBeDefined();
      return ranges.get(card!.id);
    };

    const hlRange = bySnippet("@alice");
    expect(hlRange).toBeDefined();
    expect(doc.slice(hlRange!.from, hlRange!.to)).toBe("highlighted phrase");

    expect(bySnippet("@bob")).toBeUndefined();
    expect(bySnippet("@carol")).toBeUndefined();

    const inlineIns = bySnippet("added words");
    expect(inlineIns).toBeDefined();
    expect(doc.slice(inlineIns!.from, inlineIns!.to)).toBe("added words");

    expect(bySnippet("Standalone section")).toBeUndefined();
  });

  test("reviewAnchorPos and tokenAnchorPos resolve root comments, replies, and suggestions to the card's anchor start", () => {
    const doc = [
      "Lead {==first line\nsecond line\nthird line==}{>>@alice: root<<}{>>@bob: reply<<} tail",
      "Point {>>@carol: solo<<}{>>@dave: solo reply<<} end",
      "Edit {++added span++}{>>@eve: suggestion reply<<} done",
      "Bare {==plain highlight==}.",
    ].join("\n");
    const tokens = scanTokens(doc);
    const cards = groupCards(tokens, doc);
    const ranges = cardAnchorRanges(doc, cards, tokens);

    const tokenContaining = (snippet: string) => {
      const t = tokens.find((tok) => tok.raw.includes(snippet));
      expect(t).toBeDefined();
      return t!;
    };
    const hlCard = cards.find((c) => doc.slice(c.from, c.to).includes("@alice"))!;
    const rootComment = tokenContaining("@alice: root");
    const replyComment = tokenContaining("@bob: reply");
    const pointRoot = tokenContaining("@carol: solo");
    const pointReply = tokenContaining("@dave: solo reply");
    const suggestionReply = tokenContaining("@eve: suggestion reply");
    const bareHighlight = tokenContaining("plain highlight");

    expect(reviewAnchorPos(hlCard, ranges)).toBe(doc.indexOf("first line"));
    expect(tokenAnchorPos(rootComment, cards, ranges)).toBe(doc.indexOf("first line"));
    expect(tokenAnchorPos(replyComment, cards, ranges)).toBe(doc.indexOf("first line"));
    expect(tokenAnchorPos(pointRoot, cards, ranges)).toBe(pointRoot.from);
    expect(tokenAnchorPos(pointReply, cards, ranges)).toBe(pointRoot.from);
    expect(tokenAnchorPos(suggestionReply, cards, ranges)).toBe(doc.indexOf("added span"));
    expect(tokenAnchorPos(bareHighlight, cards, ranges)).toBe(bareHighlight.from);
  });
});
