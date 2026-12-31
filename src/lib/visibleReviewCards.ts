import { isCardSeen } from "./seenState";
import type { SidebarCard } from "./types";

/** Keep a mobile review target in the uncovered strip above the bottom sheet.
 * `nearest` is insufficient because it runs before the fixed sheet appears and
 * can leave an anchor that was technically visible underneath the new sheet. */
export function mobileReviewScrollOptions() {
  return { y: "start", yMargin: 72 } as const;
}

/** The cards that genuinely occupy the review rail for the current seen filter.
 * A suggestion can be seen only once the person has commented on it (see
 * canMarkSeen); any other stays visible until decided. */
export function visibleReviewCards(
  cards: readonly SidebarCard[],
  seenIds: ReadonlySet<string>,
  showSeen: boolean,
  kept: ReadonlySet<string> = new Set(),
): SidebarCard[] {
  if (showSeen) return [...cards];
  return cards.filter((card) => !seenIds.has(card.id) || kept.has(card.id));
}

/** Which seen cards opened from their text stay in view: the active one, and one with a
 * reply typed in it, so moving on never hides or drops a draft. */
export function keptOpenedCards(
  openedIds: readonly string[],
  cards: readonly SidebarCard[],
  activeId: string | null,
  hasDraft: (cardId: string) => boolean,
): string[] {
  const active = cards.find((card) => hasReviewId(card, activeId));
  return openedIds.filter((id) => id === active?.id || hasDraft(id));
}

function hasReviewId(card: SidebarCard, id: string | null): boolean {
  return card.id === id || card.comments.some((comment) => comment.id === id);
}

/** Where the review goes once the card at `from` is marked seen: the next card with
 * an unseen conversation in document order, else the first one, else none. */
export function nextUnseenCard(
  cards: readonly SidebarCard[],
  from: number,
  seen: ReadonlySet<string>,
  author: string,
): SidebarCard | null {
  const unseen = cards
    .filter((card) => card.comments.length > 0 && !isCardSeen(card, seen, author))
    .sort((a, b) => a.from - b.from);
  return unseen.find((card) => card.from > from) ?? unseen[0] ?? null;
}

/** Next card for the compact/mobile review flow. With no active card, open the
 * first visible one; otherwise advance in document order and wrap. A one-card
 * list has no "Next" target. */
export function nextVisibleReviewCard(
  cards: readonly SidebarCard[],
  active: SidebarCard | null,
): SidebarCard | null {
  if (cards.length === 0) return null;
  if (!active) return cards[0];
  return (
    cards.find((card) => card.from > active.from && card.id !== active.id) ??
    cards.find((card) => card.id !== active.id) ??
    null
  );
}

/** The active compact/mobile card under the current filter. */
export function activeVisibleReviewCard(
  cards: readonly SidebarCard[],
  seenIds: ReadonlySet<string>,
  showSeen: boolean,
  activeId: string | null,
  kept: ReadonlySet<string> = new Set(),
): SidebarCard | null {
  const visible = visibleReviewCards(cards, seenIds, showSeen, kept);
  return visible.find((card) => hasReviewId(card, activeId)) ?? null;
}
