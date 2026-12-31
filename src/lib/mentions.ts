// ── @names in comments (#99) ──────────────────────────────────────────────────
// Typing `@` in a comment lists the people and agents of this document. The file
// keeps plain `@name`: nothing here reads a name as an address.

export interface MentionPerson {
  name: string;
  /** An agent is listening to this editor under this name now. */
  listening: boolean;
}

/** Everyone who can be named: agents listening now first, then the document's
 *  authors in the order they first appear. The person typing is left out. */
export function mentionPeople(
  authors: readonly (string | null)[],
  listening: readonly string[],
  self: string,
): MentionPerson[] {
  const me = self.trim();
  const names = new Set([...listening, ...authors.map((a) => a?.trim() ?? "")]);
  return [...names]
    .filter((name) => name && name !== me)
    .map((name) => ({ name, listening: listening.includes(name) }));
}

export interface MentionQuery {
  /** Where the `@` is, and the caret: the text a pick replaces. */
  from: number;
  to: number;
  matches: MentionPerson[];
}

// An `@` opens the list only where a name can start: an address such as `a@b.org`
// or an `@` inside a word opens nothing.
const STARTS_NAME = /[\s([{"'“‘—–]/;
const WORD = /[\p{L}\p{N}_]/u;

/** The `@name` being typed at the caret, with the people it still fits. */
export function mentionAt(
  value: string,
  caret: number,
  people: readonly MentionPerson[],
): MentionQuery | null {
  const from = value.lastIndexOf("@", caret - 1);
  if (caret < 1 || from < 0) return null;
  if (from > 0 && !STARTS_NAME.test(value[from - 1])) return null;
  if (WORD.test(value[caret] ?? "")) return null;
  const typed = value.slice(from + 1, caret).toLowerCase();
  // `@claude ` is finished, even when someone is called "claude review".
  if (/\s$/.test(typed) && people.some((p) => p.name.toLowerCase() === typed.trimEnd())) return null;
  const matches = people.filter(({ name }) => {
    const lower = name.toLowerCase();
    return lower.startsWith(typed) || (typed !== "" && lower.includes(` ${typed}`));
  });
  return matches.length ? { from, to: caret, matches } : null;
}

/** Split text at each `@name` of a known person. A longer name wins over a shorter
 *  one it starts with, and `@claude` is not read out of `@claude-review`. */
export function mentionSegments(
  text: string,
  names: readonly string[],
): { name: string | null; text: string }[] {
  const longestFirst = [...names].filter(Boolean).sort((a, b) => b.length - a.length);
  const out: { name: string | null; text: string }[] = [];
  let cursor = 0;
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", Math.max(at + 1, cursor))) {
    if (at > 0 && !STARTS_NAME.test(text[at - 1])) continue;
    const name = longestFirst.find(
      (n) => text.startsWith(n, at + 1) && !/^-?[\p{L}\p{N}_]/u.test(text.slice(at + 1 + n.length, at + 3 + n.length)),
    );
    if (!name) continue;
    if (at > cursor) out.push({ name: null, text: text.slice(cursor, at) });
    cursor = at + 1 + name.length;
    out.push({ name, text: text.slice(at, cursor) });
  }
  if (cursor < text.length) out.push({ name: null, text: text.slice(cursor) });
  return out;
}
