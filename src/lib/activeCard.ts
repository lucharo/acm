// ── The open card across a change it did not make (an agent's write, a paste) ──
// A token id is a hash of the token's own text, plus a count for an exact copy
// (`scanTokens`), so an id can come to name another copy when one is added or
// removed above it. The open card is followed only where it is certainly the
// same one, so a shortcut never decides a different suggestion.
import { groupCards, scanTokens } from "./criticmarkup";
import type { CritToken } from "./criticmarkup";
import type { SidebarCard } from "./types";

/** The token `id` of `before` where `after` certainly still holds it, by its id there,
 *  else null. Words that stand once in both are the same ones. Exact copies could have
 *  changed places, come or gone, so each must stand outside what changed: the text from
 *  the first difference to the last. */
export function followToken(before: string, after: string, id: string): string | null {
  if (before === after) return id;
  const old = scanTokens(before);
  const token = old.find((t) => t.id === id);
  if (!token) return null;
  const raw = before.slice(token.from, token.to);
  const copies = (text: string, tokens: readonly CritToken[]) => tokens.filter((t) => text.slice(t.from, t.to) === raw);
  const was = copies(before, old);
  const now = copies(after, scanTokens(after));
  const there = now[was.indexOf(token)]?.id ?? null;
  if (was.length === 1 && now.length === 1) return there;

  const most = Math.min(before.length, after.length);
  let from = 0;
  while (from < most && before[from] === after[from]) from += 1;
  let end = 0;
  while (end < most - from && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  const apart = (text: string, tokens: readonly CritToken[]) => tokens.every((t) => t.to <= from || t.from >= text.length - end);
  return apart(before, was) && apart(after, now) ? there : null;
}

/** The card of `text` that holds the token `id`: a card goes by its first comment, or
 *  by its suggested edit, so a comment written above that one renames the card. */
export function cardHolding(text: string, id: string): string | null {
  const card = groupCards(scanTokens(text), text).find((c) => c.id === id || c.comments.some((t) => t.id === id));
  return card?.id ?? null;
}

/** `followToken` for a card: the id the card `id` of `before` has in `after`. */
export function followCard(before: string, after: string, id: string): string | null {
  const now = followToken(before, after, id);
  return now && cardHolding(after, now);
}

/** Where an open box's card or comment is after a change from outside; null: no longer sure. */
export interface FollowIds {
  card: (id: string | null) => string | null;
  comment: (id: string | null) => string | null;
}

/** Whether any id may name another token or card now: the cards are not the same ones in
 *  the same order, or hold exact copies, which can change places and keep their ids. */
export function mayMove(before: readonly SidebarCard[], after: readonly SidebarCard[]): boolean {
  const ids = (cards: readonly SidebarCard[]) => cards.map((c) => [c.id, ...c.comments.map((t) => t.id)].join()).join(";");
  const now = ids(after);
  return now.includes(".") || now !== ids(before);
}
