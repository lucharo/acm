// ── The open card across a change it did not make (an agent's write, a paste) ──
// A token id is a hash of the token's own text, plus a count for an exact copy
// (`scanTokens`), so an id can come to name another copy when one is added or
// removed above it. The open card is followed only where it is certainly the
// same one, so a shortcut never decides a different suggestion.
import { groupCards, scanTokens } from "./criticmarkup";
import type { CritToken } from "./criticmarkup";

/** The line around each exact copy of the token text `raw`, in document order. */
function copiesOf(text: string, raw: string): { id: string; line: string }[] {
  return scanTokens(text)
    .filter((t) => text.slice(t.from, t.to) === raw)
    .map((t) => {
      const end = text.indexOf("\n", t.to);
      const before = text.slice(text.lastIndexOf("\n", t.from - 1) + 1, t.from);
      return { id: t.id, line: JSON.stringify([before, text.slice(t.to, end < 0 ? undefined : end)]) };
    });
}

/** The id the token `id` of `before` has in `after`, or null when it is gone or
 *  cannot be told apart from another copy. */
export function followToken(before: string, after: string, id: string): string | null {
  if (before === after) return id;
  const token = scanTokens(before).find((t) => t.id === id);
  if (!token) return null;
  const raw = before.slice(token.from, token.to);
  const old = copiesOf(before, raw);
  const fresh = copiesOf(after, raw);
  const on = (copies: typeof old, line: string) => copies.filter((c) => c.line === line);

  // On a line that is still there, and there as often as before: the same one of them.
  const { line } = old.find((c) => c.id === id)!;
  const was = on(old, line);
  const now = on(fresh, line);
  if (now.length > 0) return now.length === was.length ? now[was.findIndex((c) => c.id === id)].id : null;

  // Its line changed: the same one only when every other copy is accounted for.
  const oldLeft = old.filter((c) => on(fresh, c.line).length !== on(old, c.line).length);
  const freshLeft = fresh.filter((c) => on(fresh, c.line).length !== on(old, c.line).length);
  return oldLeft.length === 1 && freshLeft.length === 1 ? freshLeft[0].id : null;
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

/** Whether any id may name another token now: they are not the same ones in the same
 *  order, or some are exact copies, which can change places without changing an id. */
export function mayMove(before: readonly CritToken[], after: readonly CritToken[]): boolean {
  return (
    before.length !== after.length ||
    before.some((t, i) => t.id !== after[i].id) ||
    after.some((t) => t.id.includes("."))
  );
}
