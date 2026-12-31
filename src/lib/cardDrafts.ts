import type { ChangeDesc } from "@codemirror/state";

import { groupCards, scanTokens } from "./criticmarkup";
import type { SidebarCard } from "./types";

const words = (card: SidebarCard) => (card.kind === "suggestion" ? card.suggestion.raw : card.comments[0].raw);

/** Typed replies by card id, after the text `before` became `after`. A reply stays with the
 *  card of the same words. Where cards share their words and one came or went, or the words
 *  themselves changed, the card's place in the text says which it is now; a reply whose card
 *  went goes with it, never to a neighbour. */
export function movedDrafts(
  drafts: Readonly<Record<string, string>>,
  before: string,
  after: string,
  changes: ChangeDesc,
): Readonly<Record<string, string>> {
  const old = groupCards(scanTokens(before), before);
  const now = groupCards(scanTokens(after), after);
  const moved: Record<string, string> = {};
  const alike = (cards: readonly SidebarCard[], card: SidebarCard) => cards.filter((c) => words(c) === words(card));
  for (const card of old) {
    const text = drafts[card.id];
    if (!text) continue;
    const twins = alike(old, card);
    const same = alike(now, card);
    let target: SidebarCard | undefined = same[twins.indexOf(card)];
    if (same.length !== twins.length) {
      const place = changes.mapPos(card.from, 1);
      target = now.find((c) => c.from === place && c.kind === card.kind);
      const reworded = target && alike(now, target).length > alike(old, target).length;
      if (target && words(target) !== words(card) && !reworded) target = undefined;
    }
    if (target) moved[target.id] = text;
  }
  return moved;
}
