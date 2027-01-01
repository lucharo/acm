// ── Words typed in a comment box and not posted yet ─────────────────────────
// Kept in this browser as they are typed, per document, so they outlast a reload,
// another card being opened, and the comment itself going away. Each box writes
// under its own key: a reply under its card's id, a reworded comment under
// rewordingKey(its id), a new comment under NEW_COMMENT.
import { useEffect, useRef } from "react";
import { followToken } from "./activeCard";
import type { SidebarCard } from "./types";

export const NEW_COMMENT = "new";
const REWORDING = "edit:";
const LEFT = "left:";
export const rewordingKey = (tokenId: string) => `${REWORDING}${tokenId}`;

export interface Unposted {
  key: string;
  text: string;
  mode: "reply" | "suggestion";
  /** The words of the document the comment is about, to recognise it by. */
  quote: string;
  at: number;
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function browserStore(): Store | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // storage switched off in this browser
  }
}

export function unpostedStorageKey(documentPath: string): string {
  return `acm-unposted:${encodeURIComponent(documentPath)}`;
}

function isUnposted(value: unknown): value is Unposted {
  const v = value as Unposted | null;
  return (
    typeof v?.key === "string" &&
    typeof v.text === "string" &&
    typeof v.quote === "string" &&
    typeof v.at === "number" &&
    (v.mode === "reply" || v.mode === "suggestion")
  );
}

/** Everything kept for this document, newest first. */
export function readUnposted(documentPath: string, store = browserStore()): Unposted[] {
  try {
    const stored: unknown = JSON.parse(store?.getItem(unpostedStorageKey(documentPath)) ?? "[]");
    return Array.isArray(stored) ? stored.filter(isUnposted).sort((a, b) => b.at - a.at) : [];
  } catch {
    return [];
  }
}

const listeners = new Set<() => void>();

/** Hear every change to what is kept; returns how to stop. */
export function onUnpostedChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function write(documentPath: string, all: Unposted[], store: Store | null): void {
  try {
    if (all.length === 0) store?.removeItem(unpostedStorageKey(documentPath));
    else store?.setItem(unpostedStorageKey(documentPath), JSON.stringify(all));
  } catch {
    // A full or switched-off store: the box still holds the words on screen.
  }
  for (const listener of listeners) listener();
}

/** Keep `words` under its key, or drop that key when the box is empty. */
export function keepUnposted(
  documentPath: string,
  words: Omit<Unposted, "at">,
  at = Date.now(),
  store = browserStore(),
): void {
  const others = readUnposted(documentPath, store).filter((u) => u.key !== words.key);
  write(documentPath, words.text.trim() === "" ? others : [{ ...words, at }, ...others], store);
}

export function dropUnposted(documentPath: string, key: string, store = browserStore()): void {
  write(documentPath, readUnposted(documentPath, store).filter((u) => u.key !== key), store);
}

/** The tokens of a card that can be reworded, in the order the card shows them. */
export function rewordable(card: SidebarCard): { id: string }[] {
  return card.kind === "suggestion" ? [card.suggestion, ...card.comments] : card.comments;
}

/** Document text on one line, short enough to recognise it by. */
export function shortWords(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
}

export function cardWords(card: SidebarCard): string {
  const s = card.kind === "suggestion" ? card.suggestion : null;
  return shortWords(s ? (s.type === "substitute" ? s.newText : s.inner) : (card.comments[0]?.body ?? ""));
}

/** The words kept for one box, or null. */
export function unpostedFor(documentPath: string, key: string, store = browserStore()): Unposted | null {
  return readUnposted(documentPath, store).find((u) => u.key === key) ?? null;
}

/** The token a box's words belong to; null for a new comment. */
function tokenOf(key: string): string | null {
  if (key === NEW_COMMENT || key.startsWith(LEFT)) return null;
  return key.startsWith(REWORDING) ? key.slice(REWORDING.length) : key;
}

const setAside = (u: Unposted): Unposted => ({ ...u, key: `${LEFT}${u.at}:${u.key}` });

/** On opening a document: a new comment's box never survives a reload, so its words
 *  are set aside under a key that the next new comment does not write over. */
export function setAsideNewComment(documentPath: string, store = browserStore()): void {
  const all = readUnposted(documentPath, store);
  if (!all.some((u) => u.key === NEW_COMMENT)) return;
  write(documentPath, all.map((u) => (u.key === NEW_COMMENT ? setAside(u) : u)), store);
}

/** The document changed from outside: words follow a card whose id changed with it.
 *  Words whose card has gone, or cannot be told from a copy of it, are set aside, so
 *  they never turn up on another card that comes to have the same id. */
export function followUnposted(documentPath: string, before: string, after: string, store = browserStore()): void {
  const all = readUnposted(documentPath, store);
  if (all.length === 0) return;
  write(
    documentPath,
    all.map((u) => {
      const id = tokenOf(u.key);
      if (id === null) return u;
      const now = followToken(before, after, id);
      if (now === null) return setAside(u);
      return now === id ? u : { ...u, key: u.key.startsWith(REWORDING) ? rewordingKey(now) : now };
    }),
    store,
  );
}

/** Kept words that no box will show again: their comment has gone, or a reload
 *  closed the new comment they were typed in. */
export function strandedUnposted(kept: readonly Unposted[], tokenIds: ReadonlySet<string>): Unposted[] {
  return kept.filter((u) => {
    const id = tokenOf(u.key);
    return id === null ? u.key !== NEW_COMMENT : !tokenIds.has(id);
  });
}

/** What the person was last typing into that is still in the document. */
export function lastTypedInto(kept: readonly Unposted[], tokenIds: ReadonlySet<string>): string | null {
  for (const u of kept) {
    const id = tokenOf(u.key);
    if (id !== null && tokenIds.has(id)) return id;
  }
  return null;
}

/** Keep what an open box holds as it changes. Only a change after the box first
 *  drew is written, so an empty box drawn by a reload drops nothing. */
export function useKeepUnposted(documentPath: string, words: Omit<Unposted, "at"> | null): void {
  const last = useRef(words);
  useEffect(() => {
    const before = last.current;
    last.current = words;
    if (!words || (before?.key === words.key && before.text === words.text && before.mode === words.mode)) return;
    if (before?.key !== words.key && words.text === "") return;
    keepUnposted(documentPath, words);
  });
}
