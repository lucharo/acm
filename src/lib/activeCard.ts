// ── The open card across a change that came from outside (an agent's write) ──
// A token id is a hash of the token's own text, plus a count for an exact copy
// (`scanTokens`), so an id can come to name another copy when one is added or
// removed above it. The open card is followed only where it is certainly the
// same one, so a shortcut never decides a different suggestion.
import { groupCards, scanTokens } from "./criticmarkup";
import type { CritToken } from "./criticmarkup";

function samePrefix(a: string, b: string): number {
  const end = Math.min(a.length, b.length);
  let i = 0;
  while (i < end && a[i] === b[i]) i += 1;
  return i;
}

function sameSuffix(a: string, b: string): number {
  const end = Math.min(a.length, b.length);
  let i = 0;
  while (i < end && a[a.length - 1 - i] === b[b.length - 1 - i]) i += 1;
  return i;
}

/** The id the token `id` of `before` has in `after`, or null when it is gone or
 *  cannot be told apart from another copy. */
export function followToken(before: string, after: string, id: string): string | null {
  if (before === after) return id;
  const old = scanTokens(before);
  const token = old.find((t) => t.id === id);
  if (!token) return null;
  const raw = before.slice(token.from, token.to);
  const copiesBefore = old.filter((t) => before.slice(t.from, t.to) === raw);
  const copiesAfter = scanTokens(after).filter((t) => after.slice(t.from, t.to) === raw);

  // Outside the changed part its place is known, whatever its id is now. Read from
  // both ends: a copy written next to it can leave two places it could be.
  const prefix = samePrefix(before, after);
  const suffix = sameSuffix(before, after);
  const placesOf = (t: CritToken) =>
    copiesAfter.filter(
      (now) =>
        (t.to <= prefix && now.from === t.from) ||
        (t.from >= before.length - suffix && now.from === t.from + after.length - before.length),
    );
  const there = placesOf(token);
  if (there.length > 1) return null;
  if (there.length === 1) {
    // (one of two equal paragraphs was deleted: the one left could be either)
    const shared = copiesBefore.some((t) => t !== token && placesOf(t).includes(there[0]));
    return shared ? null : there[0].id;
  }

  // Inside it, only the one and only token with this text can be the same one.
  return copiesBefore.length === 1 && copiesAfter.length === 1 ? copiesAfter[0].id : null;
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
