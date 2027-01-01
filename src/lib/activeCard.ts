// ── The open card across a change it did not make (an agent's write, a paste) ──
// A token id is a hash of the token's own text, plus a count for an exact copy
// (`scanTokens`), so an id can come to name another copy when one is added or
// removed above it. The open card is followed only where it is certainly the
// same one, so a shortcut never decides a different suggestion.
import { groupCards, scanTokens } from "./criticmarkup";
import type { SidebarCard } from "./types";

/** The text above `from` on its own line or, where that is empty, the line of text above. */
export function wordsAbove(text: string, from: number): string {
  const above = text.slice(0, from);
  return above.slice(above.lastIndexOf("\n") + 1) || `${above.trimEnd().split("\n").at(-1)}\n`;
}

/** Each exact copy of the token text `raw`, in document order: what is beside it on its
 *  line, and the words above it. */
function copiesOf(text: string, raw: string): { id: string; line: string; above: string }[] {
  return scanTokens(text)
    .filter((t) => text.slice(t.from, t.to) === raw)
    .map((t) => {
      const end = text.indexOf("\n", t.to);
      const before = text.slice(text.lastIndexOf("\n", t.from - 1) + 1, t.from);
      const line = JSON.stringify([before, text.slice(t.to, end < 0 ? undefined : end)]);
      return { id: t.id, line, above: wordsAbove(text, t.from) };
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

  // On a line that is still there. Where several lines read the same, the words above tell
  // them apart, but only while there are as many of them: one that went may be this one.
  const mine = old.find((c) => c.id === id)!;
  const was = on(old, mine.line);
  const now = on(fresh, mine.line);
  if (now.length > 0) {
    if (now.length !== was.length) return null;
    if (now.length === 1) return now[0].id;
    const under = now.filter((c) => c.above === mine.above);
    return under.length === 1 && was.filter((c) => c.above === mine.above).length === 1 ? under[0].id : null;
  }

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

/** Whether any id may name another token or card now: the cards are not the same ones in
 *  the same order, or hold exact copies, which can change places and keep their ids. */
export function mayMove(before: readonly SidebarCard[], after: readonly SidebarCard[]): boolean {
  const ids = (cards: readonly SidebarCard[]) => cards.map((c) => [c.id, ...c.comments.map((t) => t.id)].join()).join(";");
  const now = ids(after);
  return now.includes(".") || now !== ids(before);
}
