// ── Guided review (#96) ───────────────────────────────────────────────────────
// An agent puts what needs the person in the order to take it, each with a line on what is
// wanted. The items stay ordinary comments and suggestions in the file; a guide only points
// at them by id, and how far the person is follows from the document, never from a record.

import { noteGroupId, groupTalk } from "./commentGroups";
import { applicableSuggestionIds, groupCards, groupThreads, scanTokens, suggestionGroupId } from "./criticmarkup";
import { findThread } from "./agentEdits";
import { isComment, type CommentToken, type SidebarCard } from "./types";

export interface GuideStep {
  /** What is open while the step is: a suggestion, a thread's first comment, or every edit
   *  of a group. The step is settled once none of them is left. */
  ids: string[];
  /** The group, when the step is about a whole one. */
  group: string | null;
  /** What is wanted of the person, in a line. */
  ask: string;
}

export interface Guide {
  /** Who it is from. */
  author: string;
  /** When it was made, which also tells one guide from the next. */
  time: string;
  steps: GuideStep[];
}

export interface GuideStop {
  step: GuideStep;
  /** The step's cards, in document order; none once it is settled. */
  cards: SidebarCard[];
  /** `answered`: the person has the last word, and it waits on the agent. */
  state: "open" | "answered" | "settled";
}

const holds = (card: SidebarCard, ids: readonly string[]) =>
  (card.kind === "suggestion" && ids.includes(card.suggestion.id)) || card.comments.some((c) => ids.includes(c.id));

/** Where each step of `guide` stands in the document `cards` are from. */
export function guideStops(guide: Guide, cards: readonly SidebarCard[], person: string): GuideStop[] {
  return guide.steps.map((step) => {
    const mine = cards.filter((card) => holds(card, step.ids)).sort((a, b) => a.from - b.from);
    if (mine.length === 0) return { step, cards: mine, state: "settled" };
    // What is said about a whole group counts, not a word on one of its edits.
    const said = step.group ? groupTalk(cards, step.group) : mine[0].comments;
    return { step, cards: mine, state: said.at(-1)?.author === person.trim() ? "answered" : "open" };
  });
}

/** The next step to take after `at`, or null when none is open after it. */
export function nextOpenStop(stops: readonly GuideStop[], at: number): number | null {
  const next = stops.findIndex((stop, i) => i > at && stop.state === "open");
  return next < 0 ? null : next;
}

/** The step one further on (`by` 1) or back (-1) that is still in the document. */
export function besideStop(stops: readonly GuideStop[], at: number, by: 1 | -1): number | null {
  for (let i = at + by; i >= 0 && i < stops.length; i += by) if (stops[i].state !== "settled") return i;
  return null;
}

/** The step about the thread `phrase` names (its text, or its `#id`). Any edit or note of a
 *  group stands for the whole group. Throws when it names no single thread, or one that
 *  waits on the agent. */
export function guideStep(content: string, phrase: string, ask: string, person: string): GuideStep {
  const tokens = scanTokens(content);
  const thread = findThread(content, phrase);
  const tagged = thread.comments.map((c) => suggestionGroupId(c.body) ?? noteGroupId(c.body)).find(Boolean) ?? null;
  const step = tagged ? groupStep(content, tagged, ask) : { ids: [ownId()], group: null, ask };
  const [stop] = guideStops({ author: "", time: "", steps: [step] }, groupCards(tokens, content), person);
  if (stop.state === "answered") throw new Error(`"${phrase.slice(0, 48)}" waits on you, not on them: answer it first`);
  return step;

  function ownId(): string {
    const card = groupCards(tokens, content).find((c) => c.comments.some((cc) => cc.id === thread.id));
    if (card?.kind === "suggestion") return card.suggestion.id;
    const applicable = applicableSuggestionIds(content, tokens);
    return thread.comments.filter((c) => applicable.has(c.id)).at(-1)?.id ?? thread.id;
  }
}

function groupStep(content: string, group: string, ask: string): GuideStep {
  const comments = scanTokens(content).filter((t): t is CommentToken => isComment(t));
  const edits = comments.filter((c) => suggestionGroupId(c.body) === group);
  const notes = groupThreads(comments, content).flatMap((th) => th.comments.find((c) => noteGroupId(c.body) === group) ?? []);
  return { ids: (edits.length ? edits : notes).map((c) => c.id), group, ask };
}

/** A guide read from disk or sent over the wire, or null when it isn't one. */
export function parseGuide(value: unknown): Guide | null {
  const guide = value as Guide | null;
  const text = (v: unknown): v is string => typeof v === "string";
  const good =
    text(guide?.author) && text(guide.time) && Array.isArray(guide.steps) && guide.steps.length > 0 &&
    guide.steps.every((s) => text(s?.ask) && (s.group === null || text(s.group)) && Array.isArray(s.ids) && s.ids.every(text));
  return good ? guide : null;
}
