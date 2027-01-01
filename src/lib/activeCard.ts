// ── The open card across a change it did not make (an agent's write, a paste) ──
// A token id is a hash of the token's own text, plus a count for an exact copy
// (`scanTokens`), so an id can come to name another copy when one is added or
// removed above it. The open card is followed only where it is certainly the
// same one, so a shortcut never decides a different suggestion.
import { groupCards, scanTokens } from "./criticmarkup";
import type { CritToken } from "./criticmarkup";
import type { SidebarCard } from "./types";

/** Where a card or a comment is after a change from outside; null: no longer sure. */
export interface FollowIds {
  card: (id: string | null) => string | null;
  comment: (id: string | null) => string | null;
}

/** The id each token and card of `before` has in `after`, where `after` certainly still
 *  holds it. Words that stand once in both are the same ones. Exact copies could have
 *  changed places, come or gone, so each must stand outside what changed: the text from
 *  the first difference to the last. */
export function followIds(before: string, after: string, old = scanTokens(before), now = scanTokens(after)): FollowIds {
  if (before === after) return { card: (id) => id, comment: (id) => id };
  const most = Math.min(before.length, after.length);
  let from = 0;
  while (from < most && before[from] === after[from]) from += 1;
  let end = 0;
  while (end < most - from && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  const apart = (text: string, tokens: readonly CritToken[]) => tokens.every((t) => t.to <= from || t.from >= text.length - end);

  const comment = (id: string | null) => {
    const token = old.find((t) => t.id === id);
    if (!token) return null;
    const was = old.filter((t) => t.raw === token.raw);
    const is = now.filter((t) => t.raw === token.raw);
    const once = was.length === 1 && is.length === 1;
    return once || (apart(before, was) && apart(after, is)) ? (is[was.indexOf(token)]?.id ?? null) : null;
  };
  const holding = cardHolding(after, now);
  return { comment, card: (id) => holding(comment(id)) };
}

/** The card of `text` that holds a token: a card goes by its first comment, or by its
 *  suggested edit, so a comment written above that one renames the card. */
export function cardHolding(text: string, tokens: readonly CritToken[]): (id: string | null) => string | null {
  const cards = new Map(groupCards([...tokens], text).flatMap((c) => [c.id, ...c.comments.map((t) => t.id)].map((id) => [id, c.id])));
  return (id) => (id === null ? null : (cards.get(id) ?? null));
}

/** Whether any id may name another token or card now: the cards are not the same ones in
 *  the same order, or hold exact copies, which can change places and keep their ids.
 *  (By their text too: two short texts can hash to one id.) */
export function mayMove(before: readonly SidebarCard[], after: readonly SidebarCard[]): boolean {
  const names = (cards: readonly SidebarCard[]) =>
    cards.map((c) => [c.id, c.kind === "suggestion" ? c.suggestion.raw : "", ...c.comments.flatMap((t) => [t.id, t.raw])]);
  return after.some((c) => [c, ...c.comments].some((t) => t.id.includes("."))) || JSON.stringify(names(after)) !== JSON.stringify(names(before));
}
