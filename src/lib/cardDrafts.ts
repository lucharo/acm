import type { ChangeDesc } from "@codemirror/state";

import { anchorHighlightFor, groupCards, scanTokens } from "./criticmarkup";
import type { CritToken, SidebarCard } from "./types";

interface Discussion {
  card: SidebarCard;
  /** What a reply answers: the card's first comment, else the suggestion itself. */
  root: CritToken;
  /** That and the text it is about, which tell two comments of the same words apart. */
  key: string;
}

function discussions(text: string): Discussion[] {
  const tokens = scanTokens(text);
  return groupCards(tokens, text).map((card) => {
    const root = card.comments[0] ?? (card as SidebarCard & { kind: "suggestion" }).suggestion;
    const about = card.kind === "suggestion" ? card.suggestion : anchorHighlightFor(text, card, tokens);
    return { card, root, key: `${root.raw} ${about?.raw ?? ""}` };
  });
}

/** Typed replies by card id, after the text `before` became `after`. A reply stays with its
 *  discussion: the one with the same first comment on the same text, or else the one now
 *  where it was, when a decision turned a suggestion into plain text or its words changed.
 *  When the discussion went, so does the reply; it never passes to a neighbour. */
export function movedDrafts(
  drafts: Readonly<Record<string, string>>,
  before: string,
  after: string,
  changes: ChangeDesc,
): Readonly<Record<string, string>> {
  const old = discussions(before);
  const now = discussions(after);
  const alike = (all: readonly Discussion[], one: Discussion) => all.filter((d) => d.key === one.key);
  // Alike in every way and as many as before: they are the same ones, in the same order.
  const kept = new Map<Discussion, Discussion>();
  for (const one of old) {
    const same = alike(now, one);
    const twins = alike(old, one);
    if (same.length === twins.length) kept.set(one, same[twins.indexOf(one)]);
  }
  const taken = new Set(kept.values());
  const moved: Record<string, string> = {};
  for (const one of old) {
    const text = drafts[one.card.id];
    if (!text) continue;
    const place = changes.mapPos(one.root.from, 1);
    const target =
      kept.get(one)?.card ??
      now.find((d) => {
        // A comment can have joined the thread of the suggestion beside it.
        const there = [d.root, ...d.card.comments].find((t) => t.from === place && t.type === one.root.type);
        if (!there) return false;
        return there.raw === one.root.raw || (!taken.has(d) && !old.some((o) => o.root.raw === there.raw));
      })?.card;
    if (target) moved[target.id] = moved[target.id] ? `${moved[target.id]}\n\n${text}` : text;
  }
  return moved;
}
