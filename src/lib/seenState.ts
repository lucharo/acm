import type { ChangeDesc } from "@codemirror/state";

import { commentKey, groupCards, scanTokens } from "./criticmarkup";
import { isComment, type CommentToken, type SidebarCard } from "./types";

export type SeenByDocument = Record<string, string[]>;

export interface SeenDocumentState {
  keys: string[];
  source: "document" | "legacy" | "none";
}

function stringArray(value: unknown): string[] | null {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === "string"))]
    : null;
}

function seenMap(value: unknown): SeenByDocument {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: SeenByDocument = {};
  for (const [path, keys] of Object.entries(value)) {
    const parsed = stringArray(keys);
    if (parsed) result[path] = parsed;
  }
  return result;
}

/** Resolve one document's seen state. Explicit slices retain identities even
 * while edits temporarily remove their comments, so undo can restore the same
 * seen state. A legacy flat array is ambiguous across documents, so it is
 * quarantined rather than silently hiding an identical comment elsewhere. */
export function seenStateForDocument(
  config: Record<string, unknown> | null,
  documentPath: string,
  _currentDocumentKeys?: ReadonlySet<string>,
): SeenDocumentState {
  const byDocument = seenMap(config?.seenByDocument);
  if (Object.prototype.hasOwnProperty.call(byDocument, documentPath)) {
    return {
      keys: [...byDocument[documentPath]],
      source: "document",
    };
  }
  const legacy = stringArray(config?.seen);
  if (legacy && legacy.length > 0) {
    return { keys: [], source: "legacy" };
  }
  return { keys: [], source: "none" };
}

export function legacySeenQuarantinePatch(
  config: Record<string, unknown> | null,
): Record<string, unknown> {
  const legacy = stringArray(config?.seen) ?? [];
  const quarantined = stringArray(config?.seenLegacyQuarantine) ?? [];
  return {
    seen: [],
    seenLegacyQuarantine: [...new Set([...quarantined, ...legacy])],
  };
}

export function seenPatchForDocument(
  documentPath: string,
  keys: readonly string[],
): Record<string, unknown> {
  return {
    seenByDocument: { [documentPath]: [...new Set(keys)] },
  };
}

/** Settings endpoints receive narrow per-document patches. Merge this nested
 * map one level deep so two open documents cannot erase each other's seen set. */
export function mergeConfigPatch(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...current, ...patch };
  if (patch.seenByDocument && typeof patch.seenByDocument === "object") {
    merged.seenByDocument = {
      ...seenMap(current.seenByDocument),
      ...seenMap(patch.seenByDocument),
    };
  }
  return merged;
}

export function seenLocalStorageKey(documentPath: string): string {
  return `acm-seen:${encodeURIComponent(documentPath)}`;
}

// ── Seen state of one card ────────────────────────────────────────────────────

/** The seen key of one comment on a card. On a suggestion the key also holds the
 * suggestion's own markup: rewriting the suggested text while leaving the replies
 * alone makes the card unseen again, and a short reply ("ok") on one suggestion
 * never speaks for the same reply on a different one. Two suggestions alike in every
 * character, replies included, share a key, as two such comment threads do: counting
 * copies would move the state to the wrong one when a copy is removed. Line endings
 * are the editor's, so `acm threads` finds the same key in a CRLF file. */
export function cardCommentKey(card: SidebarCard, comment: CommentToken): string {
  return card.kind === "suggestion"
    ? `${commentKey(comment)}\u0000${card.suggestion.raw}`.replace(/\r\n?/g, "\n")
    : commentKey(comment);
}

/** Whether a card has a seen state at all: every comment thread, and a suggestion
 * once the person (`author`, the editor's name setting) has commented on it. Until
 * then a suggestion waits for a decision and stays visible. */
export function canMarkSeen(card: SidebarCard, author: string): boolean {
  return card.kind === "comment" || card.comments.some((c) => (c.author ?? "") === author.trim());
}

export function isCardSeen(card: SidebarCard, seen: ReadonlySet<string>, author: string): boolean {
  return canMarkSeen(card, author) && card.comments.every((c) => seen.has(cardCommentKey(card, c)));
}

/** The seen set with one card marked or unmarked. */
export function withCardSeen(seen: ReadonlySet<string>, card: SidebarCard, mark: boolean): Set<string> {
  const next = new Set(seen);
  for (const comment of card.comments) {
    const key = cardCommentKey(card, comment);
    if (mark) next.add(key);
    else next.delete(key);
  }
  return next;
}

/** The seen set once a suggestion is accepted or rejected, turning the text `before`
 * into `after`. Its comments stay in the document, as a thread of their own or on a
 * suggestion they now touch, and take the card's state as it is now, not one left by an
 * earlier decision that was undone. */
export function seenAfterDecision(
  seen: ReadonlySet<string>,
  card: SidebarCard & { kind: "suggestion" },
  author: string,
  before: string,
  after: string,
): Set<string> {
  const next = new Set(seen);
  const wasSeen = isCardSeen(card, seen, author);
  // The same comments in the new text, counted from the side of the suggestion they are
  // on: renumbered lists may shift every offset, and an accepted text may hold comments.
  const old = scanTokens(before).filter(isComment);
  const now = scanTokens(after).filter(isComment);
  const moved = new Set(
    card.comments.map((c) => {
      const i = old.findIndex((o) => o.from === c.from);
      return now[c.from < card.suggestion.from ? i : i + now.length - old.length]?.from;
    }),
  );
  for (const owner of groupCards(scanTokens(after), after)) {
    for (const comment of owner.comments) {
      if (!moved.has(comment.from)) continue;
      const key = cardCommentKey(owner, comment);
      // The same words already there and still unseen share the key: they stay unseen.
      const unseenTwin =
        !seen.has(key) && owner.comments.some((c) => !moved.has(c.from) && cardCommentKey(owner, c) === key);
      if (wasSeen && !unseenTwin) next.add(key);
      else next.delete(key);
    }
  }
  return next;
}

/** The same when a redo turned `before` into `after`: a decision it repeats passes on the
 * suggestion's state as it is now, which may have been changed since the undo. */
export function seenAfterRedo(
  seen: ReadonlySet<string>,
  author: string,
  before: string,
  after: string,
  changes: ChangeDesc,
): ReadonlySet<string> {
  const suggestions = (text: string) =>
    groupCards(scanTokens(text), text).filter((c) => c.kind === "suggestion");
  const comments = (text: string) => scanTokens(text).filter(isComment).length;
  const cards = suggestions(before);
  // A decision takes a suggestion away and leaves every comment; a deletion takes both.
  if (suggestions(after).length >= cards.length || comments(after) < comments(before)) return seen;
  return cards
    .filter((c) => c.comments.length > 0 && changes.touchesRange(c.suggestion.from + 1, c.suggestion.to - 1))
    .reduce<ReadonlySet<string>>((state, c) => seenAfterDecision(state, c, author, before, after), seen);
}
