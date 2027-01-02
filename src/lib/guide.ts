// ── Guided review (#96) ───────────────────────────────────────────────────────
// An agent puts what needs the person in the order to take it, each with a line on what is
// wanted. The items stay ordinary comments and suggestions in the file; a guide only points
// at them by id, and how far the person is follows from the document, never from a record.

import { groupIdsOf, noteGroupId, groupTalk, groupThread } from "./commentGroups";
import { anchorHighlightFor, applicableSuggestionIds, groupCards, groupThreads, inLiteral, resolveAnchorEdit, scanTokens, suggestionGroupId, suggestionReplacement } from "./criticmarkup";
import { findThread } from "./agentEdits";
import { commentDeletion, type DecisionEvent, threadResolveDecision } from "./decision";
import { type CommentToken, isComment, type SidebarCard } from "./types";

/** A comment or suggestion as it was when the guide was made. Its id comes from its words,
 *  numbered when others read the same, and those numbers move up when one of them goes: so
 *  where it stood tells it from them. */
export interface GuideTarget {
  id: string;
  /** The words it is on, and the text right before them. */
  on: string;
  before: string;
  /** How many read the same, and how many of those were on the same words. */
  alike: number;
  /** What is after it, for two that have the same before them. */
  after: string;
  /** What is before each of those on the same text, itself among them. */
  places: string[];
  /** Who it is from and what it is: a comment, a suggested rewording or cut, or a tracked
   *  change. */
  by: string | null;
  kind: string;
  /** The ids of all of that kind they had there, itself among them, in the order of the text:
   *  one that is reworded gets another id, and is known by its turn. */
  beside: string[];
}

export interface GuideStep {
  /** What is open while the step is: a suggestion, a thread's first comment, or every edit
   *  of a group. The step is settled once none of them is left. */
  targets: GuideTarget[];
  /** The group, when the step is about a whole one. */
  group: string | null;
  /** What is wanted of the person, in a line. */
  ask: string;
}

export interface Guide {
  /** Who it is from. */
  author: string;
  /** Tells one guide from the next. */
  id: string;
  steps: GuideStep[];
}

export interface GuideStop {
  step: GuideStep;
  /** Those of its targets that are still there, by the ids they have now. */
  ids: string[];
  /** What is said about the whole group, when it is about one. */
  talk: CommentToken[];
  /** The step's cards, in document order; none once it is settled. */
  cards: SidebarCard[];
  /** `answered`: the person has the last word, and it waits on the agent. */
  state: "open" | "answered" | "settled";
}

/** The cards that hold some of `group`, without an example in code. */
const cardsOf = (cards: readonly SidebarCard[], content: string, group: string) =>
  cards.filter((card) => groupIdsOf(card.comments).includes(group) && !inLiteral(content, card.from));

const holds = (card: SidebarCard, ids: readonly string[]) =>
  (card.kind === "suggestion" && ids.includes(card.suggestion.id)) || card.comments.some((c) => ids.includes(c.id));

const wordsOf = (id: string) => id.split(".")[0];

/** The text right before `pos` without what is said on it, which goes when that is settled. */
function wordsBefore(content: string, pos: number): string {
  const text = content.slice(Math.max(0, pos - 2000), pos).replace(/\{>>[^]*?<<\}/g, "");
  return text.replace(/^[^]*<<\}/, "").replace(/\{==|==\}/g, "").slice(-24);
}

/** The text right after `pos`, as far as the next thing said, without the marks of its own. */
function wordsAfter(content: string, pos: number): string {
  const text = content.slice(pos, pos + 2000).replace(/^==\}/, "").replace(/\{>>[^]*?<<\}/g, "");
  return text.replace(/\{==|==\}/g, "").slice(0, 24);
}

/** Every comment and suggestion in `content` as a target, by what it reads. */
function allTargets(content: string): Map<string, GuideTarget[]> {
  const tokens = scanTokens(content);
  const on = new Map<string, { text: string; from: number; to: number }>();
  for (const thread of groupThreads(tokens.filter(isComment), content)) {
    const anchor = anchorHighlightFor(content, thread.comments[0], tokens);
    if (anchor?.type === "highlight") for (const c of thread.comments) on.set(c.id, { text: anchor.inner, from: anchor.from, to: anchor.to });
  }
  const all = new Map<string, GuideTarget[]>();
  for (const token of tokens) {
    if (token.type === "highlight") continue;
    const place = on.get(token.id) ?? { text: "", from: token.from, to: token.to };
    const before = wordsBefore(content, place.from);
    const kind = token.type !== "comment" ? token.type : suggestionReplacement(token.body) === null ? "comment" : "edit";
    const like = all.get(wordsOf(token.id)) ?? [];
    all.set(wordsOf(token.id), [...like, { id: token.id, on: place.text, before, after: wordsAfter(content, place.to), alike: 0, places: [], by: token.type === "comment" ? token.author : null, kind, beside: [] }]);
  }
  for (const like of all.values()) {
    for (const target of like) {
      target.alike = like.length;
      target.places = like.filter((other) => other.on === target.on).map((other) => other.before);
    }
  }
  const each = [...all.values()].flat();
  const inOrder = tokens.flatMap((token) => each.find((target) => target.id === token.id) ?? []);
  for (const target of each) target.beside = inOrder.filter((other) => sameKind(target, other)).map((other) => other.id);
  return all;
}

/** Whether both are the same person's comment or suggestion in the same place, whatever it says. */
const sameKind = (a: GuideTarget, b: GuideTarget) =>
  a.kind === b.kind && a.by === b.by && a.on === b.on && a.before === b.before;

/** Which of `places` ends most like `before`, or null when two do. */
function nearest(places: readonly string[], before: string): string | null {
  const same = (place: string) => {
    let n = 0;
    while (n < place.length && place.at(-1 - n) === before.at(-1 - n)) n++;
    return n;
  };
  const most = Math.max(...places.map(same));
  const best = places.filter((place) => same(place) === most);
  return most > 0 && best.length === 1 ? best[0] : null;
}

/** The id each target has now, for those still there. Of several that read the same it is the
 *  one in its place; one whose surroundings were edited is known only while none has gone. */
function currentIds(guide: Guide, content: string): Map<GuideTarget, string> {
  const now = allTargets(content);
  const found = new Map<GuideTarget, string>();
  const taken = new Set<string>();
  const targets = guide.steps.flatMap((step) => step.targets);
  const inPlace = (was: GuideTarget, is: GuideTarget) => is.on === was.on && is.before === was.before;
  // While as many read the same as then, the number in the id still says which one it is.
  const numbered = (was: GuideTarget, is: GuideTarget) => is.id === was.id && is.alike === was.alike;
  /** How many on the same text have the same before them. */
  const times = (one: GuideTarget) => one.places.filter((place) => place === one.before).length;
  const same: ((was: GuideTarget, is: GuideTarget) => boolean)[] = [
    (was, is) => inPlace(was, is) && is.after === was.after && numbered(was, is),
    (was, is) => inPlace(was, is) && is.after === was.after,
    (was, is) => inPlace(was, is) && times(is) >= times(was),
    (was, is) => is.on === was.on && numbered(was, is),
    (was, is) => is.on === was.on && is.places.length >= was.places.length,
    numbered,
    (was, is) => is.alike >= was.alike,
    // One near it was decided, which changed a part of what is before it.
    (was, is) => is.on === was.on && nearest(was.places, is.before) === was.before,
  ];
  for (const matches of same) {
    for (const was of targets) {
      if (found.has(was)) continue;
      const is = now.get(wordsOf(was.id))?.find((one) => !taken.has(one.id) && matches(was, one));
      if (!is) continue;
      found.set(was, is.id);
      taken.add(is.id);
    }
  }
  const all = [...now.values()].flat();
  for (const was of targets) {
    if (found.has(was)) continue;
    const there = all.find((is) => sameKind(was, is));
    if (!there) {
      // Reworded after something right before it was decided: known by its words, by what
      // follows them, and by being the only one there.
      const placed = was.on || (was.by === null && was.after.trim()); // (a tracked change is on no text)
      const ones = placed ? all.filter((is) => is.kind === was.kind && is.by === was.by && is.on === was.on && is.after === was.after) : [];
      const taken = [...found.values()];
      if (ones.length === 1 && !taken.includes(ones[0].id)) found.set(was, ones[0].id);
      continue;
    }
    const { beside } = there;
    if (beside.length < was.beside.length) continue; // one was decided, not reworded
    const changed = was.beside.filter((id) => !beside.includes(id));
    const fresh = beside.filter((id) => !was.beside.includes(id));
    // With another one added beside it the turn says nothing: the last suggestion is then the
    // one to decide, while another comment is an answer, after it.
    const turn = was.kind === "comment" || beside.length === was.beside.length;
    const reworded = turn ? fresh[changed.indexOf(was.id)] : fresh.at(-1);
    if (reworded) found.set(was, reworded);
  }
  return found;
}

/** What is open in a step about one item, by id: the item, or the edit someone has proposed in
 *  its thread since, which is then what there is to decide. */
const proposedFor = (content: string, cards: readonly SidebarCard[]) => (ids: string[]): string[] => {
  const card = cards.find((one) => one.kind === "comment" && holds(one, ids));
  const edits = card?.comments.filter((c) => suggestionReplacement(c.body) !== null) ?? [];
  if (edits.length === 0 || edits.some((c) => ids.includes(c.id))) return ids;
  const applicable = applicableSuggestionIds(content);
  const last = edits.findLast((c) => applicable.has(c.id));
  return last ? [last.id] : ids;
};

/** Where each step of `guide` stands in `content`, whose cards are `cards`. */
export function guideStops(guide: Guide, content: string, cards: readonly SidebarCard[], person: string): GuideStop[] {
  const current = currentIds(guide, content);
  const proposedIn = proposedFor(content, cards);
  return guide.steps.map((step) => {
    const left = step.targets.flatMap((target) => current.get(target) ?? []);
    // Apply and Reject are on the whole group, so what joined it since is shown too.
    const inGroup = step.group ? cardsOf(cards, content, step.group) : [];
    const ids = step.group && left.length > 0 ? groupIds(inGroup, step.group) : proposedIn(left);
    const mine = cards.filter((card) => holds(card, ids)).sort((a, b) => a.from - b.from);
    if (mine.length === 0) return { step, ids, talk: [], cards: mine, state: "settled" };
    // What is said about a whole group counts, not a word on one of its edits; and there
    // where a reply to the group goes.
    const thread = step.group && groupThread(inGroup, step.group);
    const said = step.group ? groupTalk(thread ? [thread] : [], step.group) : mine[0].comments;
    const last = said.at(-1);
    return { step, ids, talk: step.group ? groupTalk(inGroup, step.group) : [], cards: mine, state: last && (last.author ?? "") === person.trim() ? "answered" : "open" };
  });
}

/** Settle `group`, of notes or of edits that cannot be applied, on `cards`: its threads are resolved. What is
 *  said on a tracked change goes, and the change stays. A thread that holds another suggestion,
 *  or a note of another group, loses only what is this group's. */
export function settleGroup(content: string, cards: readonly SidebarCard[], group: string, actor: string) {
  const edits: { from: number; to: number; insert: string }[] = [];
  const events: DecisionEvent[] = [];
  const add = (edit: (typeof edits)[number], event: DecisionEvent) => {
    if (edit.from < (edits.at(-1)?.to ?? 0)) return;
    edits.push(edit);
    events.push(event);
  };
  for (const thread of cards.flatMap((card) => (card.kind === "comment" ? [card] : groupThreads(card.comments, content)))) {
    const ofGroup = (c: CommentToken) => (suggestionGroupId(c.body) ?? noteGroupId(c.body)) === group;
    const others = thread.comments.some((c) => !ofGroup(c) && (suggestionReplacement(c.body) !== null || noteGroupId(c.body) !== null));
    if (!others) add(resolveAnchorEdit(content, thread.from, thread.to), threadResolveDecision(content, thread, actor, "gui"));
    else
      for (const c of thread.comments.filter(ofGroup)) {
        const { edit, event } = commentDeletion(content, c, actor, "gui");
        add(edit, { ...event, action: "resolve" });
      }
  }
  return { edits, events };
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
  const groupsOf = (comments: readonly CommentToken[]) => [...new Set(comments.flatMap((c) => suggestionGroupId(c.body) ?? noteGroupId(c.body) ?? []))];
  // Of a thread in several groups, the one of the comment that was named.
  const named = groupsOf(thread.comments.filter((c) => `#${c.id}` === phrase || c.body.includes(phrase)));
  const groups = named.length > 0 ? named : groupsOf(thread.comments);
  if (groups.length > 1) throw new Error(`"${phrase.slice(0, 48)}" is in ${groups.length} groups (${groups.join(", ")}): name one of its edits by #id`);
  const tagged = groups[0] ?? null;
  const ids = tagged ? groupIds(cardsOf(groupCards(tokens, content), content, tagged), tagged) : [ownId()];
  const all = [...allTargets(content).values()].flat();
  const step = { targets: ids.flatMap((id) => all.find((target) => target.id === id) ?? []), group: tagged, ask };
  const [stop] = guideStops({ author: "", id: "", steps: [step] }, content, groupCards(tokens, content), person);
  if (stop.state === "answered") throw new Error(`"${phrase.slice(0, 48)}" waits on you, not on them: answer it first`);
  return step;

  function ownId(): string {
    const card = groupCards(tokens, content).find((c) => c.comments.some((cc) => cc.id === thread.id));
    if (card?.kind === "suggestion") return card.suggestion.id;
    const applicable = applicableSuggestionIds(content, tokens);
    return thread.comments.filter((c) => applicable.has(c.id)).at(-1)?.id ?? thread.id;
  }
}

/** The edits of a group, or its notes when it has no edits. */
function groupIds(cards: readonly SidebarCard[], group: string): string[] {
  const edits = cards.flatMap((card) => card.comments.filter((c) => suggestionGroupId(c.body) === group));
  const notes = cards.flatMap((card) => card.comments.find((c) => noteGroupId(c.body) === group) ?? []);
  return (edits.length ? edits : notes).map((c) => c.id);
}

/** A guide read from disk or sent over the wire, or null when it isn't one. */
export function parseGuide(value: unknown): Guide | null {
  const guide = value as Guide | null;
  const text = (v: unknown): v is string => typeof v === "string";
  const target = (t: GuideTarget) => text(t?.id) && text(t.on) && text(t.before) && text(t.after) && text(t.kind) && Array.isArray(t.beside) && t.beside.every(text) && Number.isInteger(t.alike) && Array.isArray(t.places) && t.places.every(text);
  const good =
    text(guide?.author) && text(guide.id) && Array.isArray(guide.steps) && guide.steps.length > 0 &&
    guide.steps.every((s) => text(s?.ask) && (s.group === null || text(s.group)) && Array.isArray(s.targets) && s.targets.every(target));
  return good ? guide : null;
}
