// ── Words typed in a comment box and not posted yet ─────────────────────────
// Kept in this browser as they are typed, per document, so they outlast a reload,
// another card being opened, and the comment itself going away. Each box writes
// under its own key: a reply under its card's id, a reworded comment under
// rewordingKey(its id), a new comment under NEW_COMMENT, a reply to a whole group under
// groupReplyKey(the group's id).
import { useEffect, useRef } from "react";
import { PROXY_USER_KEY, UNPOSTED_PREFIX } from "../client/session";
import { cardHolding, followIds } from "./activeCard";
import { noteText } from "./commentGroups";
import { scanTokens, suggestionReplacement } from "./criticmarkup";
import type { CritToken } from "./criticmarkup";
import type { SidebarCard } from "./types";

export const NEW_COMMENT = "new";
const REWORDING = "edit:";
const LEFT = "left:";
const GROUP = "group:";
export const groupReplyKey = (groupId: string) => `${GROUP}${groupId}`;
export const isGroupReply = (key: string) => key.startsWith(GROUP);
export const rewordingKey = (tokenId: string) => `${REWORDING}${tokenId}`;

export interface Unposted {
  key: string;
  text: string;
  mode: "reply" | "suggestion";
  /** The words of the document the comment is about, to recognise it by. */
  quote: string;
  /** What its comment stood after (`spotOf`), to know it by when the document is opened
   *  again; null where another comment had exactly the same words. */
  spot: string | null;
  at: number;
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

function browserStore(): Store | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // storage switched off in this browser
  }
}

/** Each box has an entry of its own, so a tab never rewrites what another one keeps. Two
 *  people can share one browser behind a sign-in (`acm serve`): each one's words are under
 *  their own address, and never move when the other signs in. */
export function unpostedStorageKey(store: Store | null, documentPath: string, key = ""): string {
  let owner = "";
  try {
    owner = store?.getItem(PROXY_USER_KEY) ?? "";
  } catch {
    // (a store that can't be read keeps nothing either)
  }
  return `${UNPOSTED_PREFIX}${[owner, documentPath, key].map(encodeURIComponent).join(":")}`;
}

function isUnposted(value: unknown): value is Unposted {
  const v = value as Unposted | null;
  return (
    typeof v?.key === "string" &&
    typeof v.text === "string" &&
    typeof v.quote === "string" &&
    typeof v.at === "number" &&
    (v.spot === null || typeof v.spot === "string") &&
    (v.mode === "reply" || v.mode === "suggestion")
  );
}

// What a full or switched-off store would not take, by store and document: kept here
// while the page is open, since the boxes show what is kept when their card moves.
const NO_STORE = {};
// Only what differs from the store, by box: another tab may keep words there meanwhile.
// `source`: the words stored there are under another box now. Until the store has them
// there, that entry is their only copy, so it is neither removed nor written over.
type Change = { words: Unposted | null; source: boolean };
const unsaved = new WeakMap<object, Map<string, Map<string, Change>>>();

/** What the store holds for this document. */
function stored(documentPath: string, store: Store | null): Unposted[] {
  const all: Unposted[] = [];
  try {
    const prefix = unpostedStorageKey(store, documentPath);
    for (let i = 0; store && i < store.length; i += 1) {
      const name = store.key(i);
      const words = name?.startsWith(prefix) ? parsed(store.getItem(name)) : null;
      if (words && name === unpostedStorageKey(store, documentPath, words.key)) all.push(words);
    }
  } catch {
    // (a store that can't be read holds nothing)
  }
  return all;
}

function parsed(text: string | null): Unposted | null {
  try {
    const words: unknown = JSON.parse(text ?? "null");
    return isUnposted(words) ? words : null;
  } catch {
    return null;
  }
}

/** Everything kept for this document, newest first. */
export function readUnposted(documentPath: string, store = browserStore()): Unposted[] {
  const held = unsaved.get(store ?? NO_STORE)?.get(documentPath);
  const all = stored(documentPath, store).filter((u) => !held?.has(u.key));
  for (const { words } of held?.values() ?? []) if (words) all.push(words);
  return all.sort((a, b) => b.at - a.at);
}

const listeners = new Set<() => void>();

/** Hear every change to what is kept; returns how to stop. */
export function onUnpostedChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Keep `all` where `was` was read: only the boxes that differ are written, and one the
 *  store refuses waits in `unsaved` for the next write. */
function write(documentPath: string, was: readonly Unposted[], all: readonly Unposted[], store: Store | null): void {
  const byDocument = unsaved.get(store ?? NO_STORE) ?? new Map<string, Map<string, Change>>();
  unsaved.set(store ?? NO_STORE, byDocument);
  const held = byDocument.get(documentPath) ?? new Map<string, Change>();
  byDocument.set(documentPath, held);
  const change = (key: string, words: Unposted | null, source = false) =>
    held.set(key, { words, source: source || (held.get(key)?.source ?? false) });
  const now = new Map(all.map((u) => [u.key, u]));
  was.forEach((u, i) => {
    if (!now.has(u.key)) change(u.key, null);
    // (words that move keep their place in the list)
    if (all.length === was.length && all[i].key !== u.key) change(u.key, now.get(u.key) ?? null, true);
  });
  const before = new Map(was.map((u) => [u.key, JSON.stringify(u)]));
  for (const u of all) if (before.get(u.key) !== JSON.stringify(u)) change(u.key, u);
  for (const listener of listeners) listener(); // (what is kept reads the same from here on)
  if (!store) return;
  const save = (which: (c: Change) => boolean) => {
    for (const [key, c] of [...held]) {
      if (!which(c)) continue;
      try {
        const name = unpostedStorageKey(store, documentPath, key);
        if (c.words) store.setItem(name, JSON.stringify(c.words));
        else store.removeItem(name);
        held.delete(key);
      } catch {
        // (kept in `unsaved`)
      }
    }
  };
  const waits = (which: (c: Change) => boolean) => [...held.values()].some(which);
  save((c) => !c.words && !c.source); // (first, as it makes room)
  save((c) => !c.source);
  if (!waits((c) => !c.source)) save((c) => c.words !== null);
  if (!waits((c) => c.words !== null)) save(() => true);
}

/** What a box holds now; `text` is null while a comment being reworded reads as posted. */
export type BoxWords = Omit<Unposted, "at" | "text"> & { text: string | null };

/** Nothing to keep: an empty reply, or a comment not reworded. (A suggestion reworded
 *  to nothing says to delete the text, so it is kept.) */
function isBlank(words: BoxWords): boolean {
  return words.text === null || (words.text.trim() === "" && !words.key.startsWith(REWORDING));
}

/** Keep `words` under its key, or drop that key when the box is empty. */
export function keepUnposted(
  documentPath: string,
  words: BoxWords,
  at = Date.now(),
  store = browserStore(),
): void {
  const was = readUnposted(documentPath, store).filter((u) => u.key === words.key);
  write(documentPath, was, isBlank(words) ? [] : [{ ...words, text: words.text ?? "", at }], store);
}

export function dropUnposted(documentPath: string, key: string, store = browserStore()): void {
  write(documentPath, readUnposted(documentPath, store).filter((u) => u.key === key), [], store);
}

/** The tokens of a card that can be reworded, in the order the card shows them. */
export function rewordable(card: SidebarCard): { id: string }[] {
  return card.kind === "suggestion" ? [card.suggestion, ...card.comments] : card.comments;
}

/** Of the comments and suggestions in these cards, the one whose rewording was typed last. */
export function lastReworded(documentPath: string, cards: readonly SidebarCard[]): { id: string } | undefined {
  const tokens = new Map(cards.flatMap(rewordable).map((t) => [rewordingKey(t.id), t]));
  return readUnposted(documentPath).map((u) => tokens.get(u.key)).find(Boolean);
}

/** Document text on one line, short enough to recognise it by. */
export function shortWords(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
}

export function cardWords(card: SidebarCard): string {
  const s = card.kind === "suggestion" ? card.suggestion : null;
  const said = card.comments[0]?.body ?? "";
  return shortWords(s ? (s.type === "substitute" ? s.newText : s.inner) : (suggestionReplacement(said) ?? noteText(said)));
}

/** The words kept for one box, or null. */
export function unpostedFor(documentPath: string, key: string, store = browserStore()): Unposted | null {
  return readUnposted(documentPath, store).find((u) => u.key === key) ?? null;
}

/** A group came down to one edit: the reply being written to it is one to that edit's card
 *  now, `to`, after what was already begun there. What that box holds then. */
export function passGroupReply(
  documentPath: string,
  key: string,
  to: Pick<Unposted, "key" | "quote" | "spot">,
  store = browserStore(),
): Unposted | null {
  const words = unpostedFor(documentPath, key, store);
  const own = unpostedFor(documentPath, to.key, store);
  if (!words) return own;
  keepUnposted(documentPath, { ...to, mode: own?.mode ?? "reply", text: own ? `${own.text}\n\n${words.text}` : words.text }, words.at, store);
  dropUnposted(documentPath, key, store);
  return unpostedFor(documentPath, to.key, store);
}

/** The token a box's words belong to; null for a new comment. A reply to a whole group
 *  belongs to the group, by the group's key. */
function tokenOf(key: string): string | null {
  if (key === NEW_COMMENT || key.startsWith(LEFT)) return null;
  return key.startsWith(REWORDING) ? key.slice(REWORDING.length) : key;
}

const setAside = (u: Unposted): Unposted => ({ ...u, key: `${LEFT}${u.at}:${u.key}` });

/** The text above `from` on its own line or, where that is empty, the line of text above. */
function wordsAbove(text: string, from: number): string {
  const above = text.slice(0, from);
  return above.slice(above.lastIndexOf("\n") + 1) || `${above.trimEnd().split("\n").at(-1)}\n`;
}

/** What the token `id` stands after, then its own text: its line up to it or, where it
 *  starts a line, the line of text above. Null where another token has the same text. */
export function spotOf(text: string, tokens: readonly CritToken[], id: string): string | null {
  const token = tokens.find((t) => t.id === id);
  if (!token || tokens.some((t) => t !== token && t.raw === token.raw)) return null;
  // (a comment written above it in its own thread changes nothing)
  const above = text.slice(0, token.from).replace(/\{>>[\s\S]*?<<\}/g, "");
  return wordsAbove(above, above.length) + token.raw;
}

/** On opening a document, before a box shows what was kept: words go back to their
 *  comment only where it is certainly that one. The document may have changed while it
 *  was closed, so a comment with an exact copy, or one that now stands after other
 *  words, gets nothing back: its words are set aside, and so is a new comment, whose box
 *  never survives a reload. */
export function openUnposted(documentPath: string, text: string, store = browserStore()): void {
  const all = readUnposted(documentPath, store);
  if (all.length === 0) return;
  const tokens = scanTokens(text);
  const sure = (u: Unposted, id: string) => (u.spot !== null && u.spot === spotOf(text, tokens, id) ? id : null);
  write(documentPath, all, moved(all, text, tokens, sure).map((u) => (u.key === NEW_COMMENT ? setAside(u) : u)), store);
}

/** The kept words, each under the key its token has in `text`, as `follow` says it. A
 *  reply goes with the card that holds its comment; where two would share one box, the
 *  one that was the card's already has it. Words that have no sure place are set aside. */
function moved(
  all: readonly Unposted[],
  text: string,
  tokens: readonly CritToken[],
  follow: (words: Unposted, id: string) => string | null,
): Unposted[] {
  const holding = cardHolding(text, tokens);
  const places = all.map((u) => {
    const id = tokenOf(u.key);
    const token = id === null ? null : follow(u, id);
    if (!token) return null;
    const now = u.key.startsWith(REWORDING) ? token : holding(token);
    return now ? { key: u.key.startsWith(REWORDING) ? rewordingKey(now) : now, now } : null;
  });
  const taken = new Map<string, Unposted>();
  all.forEach((u, i) => {
    const key = places[i]?.key;
    if (key && (!taken.has(key) || key === u.key)) taken.set(key, u);
  });
  return all.map((u, i) => {
    const place = places[i];
    if (tokenOf(u.key) === null || isGroupReply(u.key)) return u;
    return place && taken.get(place.key) === u ? { ...u, key: place.key, spot: spotOf(text, tokens, place.now) } : setAside(u);
  });
}

export const wasNewComment = (words: Unposted) => words.key.startsWith(LEFT) && words.key.endsWith(`:${NEW_COMMENT}`);

/** The document changed under the boxes: words follow a card whose id changed with it.
 *  Words whose card has gone, or cannot be told from a copy of it, are set aside, so
 *  they never turn up on another card that comes to have the same id. */
export function followUnposted(
  documentPath: string,
  before: string,
  after: string,
  store = browserStore(),
  old = scanTokens(before),
  now = scanTokens(after),
): void {
  const has = (tokens: readonly CritToken[], id: string) => tokens.some((t) => t.id === id);
  // (words another tab keeps may belong to a later text than this one: those wait for it)
  const all = readUnposted(documentPath, store).filter((u) => {
    const id = tokenOf(u.key);
    return id === null || has(old, id) || has(now, id);
  });
  if (all.length === 0) return;
  const { comment } = followIds(before, after, old, now);
  // (or be at their place in the new text already)
  const follow = (_words: Unposted, id: string) => (has(old, id) ? comment(id) : id);
  write(documentPath, all, moved(all, after, now, follow), store);
}

/** The text around the comments changed and no comment did: what each stands after, as it is now. */
export function respotUnposted(documentPath: string, text: string, tokens: readonly CritToken[], store = browserStore()): void {
  const all = readUnposted(documentPath, store);
  const now = all.map((u) => {
    const id = tokenOf(u.key);
    return id === null || !tokens.some((t) => t.id === id) ? u : { ...u, spot: spotOf(text, tokens, id) };
  });
  if (now.some((u, i) => u.spot !== all[i].spot)) write(documentPath, all, now, store);
}

/** Kept words that no box will show again: their comment or group has gone, or a reload
 *  closed the new comment they were typed in. `there`: the document's tokens and its
 *  groups, these by `groupReplyKey`. */
export function strandedUnposted(kept: readonly Unposted[], there: ReadonlySet<string>): Unposted[] {
  return kept.filter((u) => {
    if (u.text.trim() === "") return false;
    const id = tokenOf(u.key);
    return id === null ? u.key !== NEW_COMMENT : !there.has(id);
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

/** Keep what an open box holds as it changes. Only a change in the same box is typing:
 *  one that opens, or comes to belong to another card, shows what is kept and writes nothing. */
export function useKeepUnposted(documentPath: string, words: BoxWords | null): void {
  const last = useRef(words);
  useEffect(() => {
    const before = last.current;
    last.current = words;
    if (!words || before?.key !== words.key) return;
    if (before.text !== words.text || before.mode !== words.mode) keepUnposted(documentPath, words);
  });
}
