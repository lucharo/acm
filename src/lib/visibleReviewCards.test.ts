import { describe, expect, test } from "bun:test";
import {
  activeVisibleReviewCard,
  mobileReviewScrollOptions,
  nextUnseenCard,
  nextVisibleReviewCard,
  keptOpenedCards,
  visibleReviewCards,
} from "./visibleReviewCards";
import { groupCards, scanTokens } from "./criticmarkup";
import { withCardSeen } from "./seenState";
import type { SidebarCard } from "./types";

const comment = (id: string): SidebarCard => ({
  kind: "comment",
  id,
  from: 0,
  to: 1,
  comments: [],
});

const suggestion = (id: string): SidebarCard => ({
  kind: "suggestion",
  id,
  from: 0,
  to: 1,
  standalone: false,
  suggestion: {
    id,
    type: "insert",
    from: 0,
    to: 1,
    raw: "{++x++}",
    inner: "x",
  },
  comments: [],
});

describe("visibleReviewCards", () => {
  test("returns no rail content for an empty document", () => {
    expect(visibleReviewCards([], new Set(), false)).toEqual([]);
  });

  test("hides seen comments while keeping unseen comments and suggestions", () => {
    const cards = [comment("seen"), comment("open"), suggestion("suggest")];

    expect(visibleReviewCards(cards, new Set(["seen"]), false).map((card) => card.id)).toEqual([
      "open",
      "suggest",
    ]);
  });

  test("show-seen restores every card", () => {
    const cards = [comment("seen"), suggestion("suggest")];

    expect(visibleReviewCards(cards, new Set(["seen"]), true)).toEqual(cards);
  });

  test("keeps a newly hidden card mounted during its exit transition", () => {
    const cards = [comment("seen")];

    expect(visibleReviewCards(cards, new Set(["seen"]), false, new Set(["seen"]))).toEqual(cards);
  });
});

describe("keptOpenedCards", () => {
  const text = "{==a==}{>>@claude: one<<}{>>@Sam: ok<<} {==b==}{>>@claude: two<<} {++c++}{>>@Sam: three<<}";
  const cards = groupCards(scanTokens(text), text);
  const [first, second, suggested] = cards;
  const allSeen = new Set(cards.map((card) => card.id));
  const kept = (opened: SidebarCard[], active: string | null, drafts: SidebarCard[] = []) =>
    keptOpenedCards(opened.map((c) => c.id), cards, active, (id) => drafts.some((c) => c.id === id));

  test("a seen card opened from its text shows alone, on the rail and on a phone", () => {
    for (const card of [first, second, suggested]) {
      const active = card.comments.at(-1)!.id;
      const open = new Set(kept([card], active));
      expect(visibleReviewCards(cards, allSeen, false, open)).toEqual([card]);
      expect(activeVisibleReviewCard(cards, allSeen, false, active, open)).toBe(card);
    }
  });

  test("it hides once another card, or none, is active, unless it holds a typed reply", () => {
    expect(kept([first, second], second.comments[0].id)).toEqual([second.id]);
    expect(kept([first], null)).toEqual([]);
    expect(kept([first, second], second.comments[0].id, [first])).toEqual([first.id, second.id]);
    expect(kept([first], null, [first])).toEqual([first.id]);
  });

  test("being active alone never opens one", () => {
    expect(kept([], first.comments[0].id)).toEqual([]);
  });
});

describe("nextVisibleReviewCard", () => {
  const cards = [comment("first"), comment("second")];

  test("opens the first visible card when none is active", () => {
    expect(nextVisibleReviewCard(cards, null)?.id).toBe("first");
  });

  test("advances then wraps without offering the active card as its own next item", () => {
    expect(nextVisibleReviewCard(cards, cards[0])?.id).toBe("second");
    expect(nextVisibleReviewCard(cards, cards[1])?.id).toBe("first");
    expect(nextVisibleReviewCard([cards[0]], cards[0])).toBeNull();
  });
});

test("mobile review navigation keeps the anchor above the bottom sheet", () => {
  expect(mobileReviewScrollOptions()).toEqual({ y: "start", yMargin: 72 });
});

describe("activeVisibleReviewCard", () => {
  test("hiding seen comments also closes a now-filtered active mobile card", () => {
    const cards = [comment("seen"), comment("open")];

    expect(activeVisibleReviewCard(cards, new Set(["seen"]), false, "seen")).toBeNull();
    expect(activeVisibleReviewCard(cards, new Set(["seen"]), false, "open")?.id).toBe(
      "open",
    );
  });
});

describe("nextUnseenCard", () => {
  test("goes on to the next unseen conversation, wraps to the first, and ends when all are seen", () => {
    const text =
      "{==a==}{>>@claude: one<<} {++b++}{>>@Sam: two<<}{++untouched++} {==c==}{>>@claude: three<<}";
    const cards = groupCards(scanTokens(text), text);
    const [first, replied, , last] = cards;
    const names = (seen: Set<string>, from: SidebarCard) =>
      nextUnseenCard(cards, from.from, seen, "Sam")?.comments[0].body ?? null;

    let seen = withCardSeen(new Set(), first, true);
    expect(names(seen, first)).toBe("two");
    seen = withCardSeen(seen, replied, true);
    expect(names(seen, replied)).toBe("three");
    expect(names(withCardSeen(new Set(), last, true), last)).toBe("one");
    expect(names(withCardSeen(seen, last, true), last)).toBeNull();
  });
});
