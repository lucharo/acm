import type { ChangeDesc } from "@codemirror/state";

import { groupCards, scanTokens } from "./criticmarkup";

/** Typed replies by card id, after the text `before` became `after`. Two cards with the
 *  same words are told apart by a number that shifts when one of them goes, so each reply
 *  follows its card's place through the edit, and goes when the card does. */
export function movedDrafts(
  drafts: Readonly<Record<string, string>>,
  before: string,
  after: string,
  changes: ChangeDesc,
): Readonly<Record<string, string>> {
  const now = groupCards(scanTokens(after), after);
  const moved: Record<string, string> = {};
  for (const card of groupCards(scanTokens(before), before)) {
    const text = drafts[card.id];
    if (!text) continue;
    const place = changes.mapPos(card.from, 1);
    const same = now.find((c) => c.from === place);
    if (same) moved[same.id] = text;
  }
  return moved;
}
