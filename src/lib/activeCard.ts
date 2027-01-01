// ── The open card across a change that came from outside (an agent's write) ──
// A token id is a hash of the token's own text, plus a count for an exact copy
// (`scanTokens`), so an id can come to name another copy when one is added or
// removed above it. The open card is followed only where it is certainly the
// same one, so a shortcut never decides a different suggestion.
import { scanTokens } from "./criticmarkup";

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
  const fresh = scanTokens(after);

  // Outside the changed part its place is known, whatever its id is now. Read from
  // both ends: a copy written next to it can leave two places it could be.
  const places = new Set<number>();
  if (token.to <= samePrefix(before, after)) places.add(token.from);
  if (token.from >= before.length - sameSuffix(before, after)) places.add(token.from + after.length - before.length);
  const there = fresh.filter((t) => places.has(t.from) && after.slice(t.from, t.to) === raw);
  if (there.length === 1) return there[0].id;
  if (there.length > 1) return null;

  // Inside it, only the one and only token with this text can be the same one.
  const copiesBefore = old.filter((t) => before.slice(t.from, t.to) === raw);
  const copiesAfter = fresh.filter((t) => after.slice(t.from, t.to) === raw);
  return copiesBefore.length === 1 && copiesAfter.length === 1 ? copiesAfter[0].id : null;
}
