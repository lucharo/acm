// ── A whole round in one write (pure core) ────────────────────────────────────
// `acm reply --batch` answers a review with many changes at once. Every item is planned
// against the document as the agent read it, so no item can match, or shift the ids of,
// what another one just wrote; the plans are then applied together here, or not at all.

import { withStillOpen, type DecisionEvent } from "./decision";
import { markupFaults, splice } from "./agentEdits";
import type { RangedEdit } from "./agentEdits";

/** What one command does to the document: its edits, and the decisions they record. */
export interface Plan {
  edits: RangedEdit[];
  events: DecisionEvent[];
  /** Changes the document's own words at once (`acm suggest --direct`). */
  direct?: boolean;
}

const growth = (e: RangedEdit) => e.insert.length - (e.to - e.from);
const isReply = (e: RangedEdit) => e.from === e.to && e.insert.startsWith("{>>");

/**
 * Apply `plans`, all made against `content`, as one edit. Changes at one place keep the
 * order of the plans, except that a reply goes ahead of added text, or it would attach
 * to that text instead of its thread; the same reply twice in one thread is written once,
 * and a later plan with nothing else to do is listed in `repeated`. `conflicts` holds each pair of plans, by index,
 * that change the same text, or where a direct change touches what the other changes: each
 * was checked alone, and only touching ones can together join two threads, empty a
 * commented span or form a marker. Nothing is applied when there are any. `buried` holds the
 * plans whose own comment or suggestion ends up in a code block another one opens, and
 * `buriesOld` says whether together they put one already in the document in code, and
 * `formed` whether together they turn plain text into one.
 */
export function combinePlans(
  content: string,
  plans: readonly Plan[],
): {
  content: string;
  events: DecisionEvent[];
  conflicts: [number, number][];
  repeated: number[];
  buried: number[];
  buriesOld: boolean;
  formed: boolean;
} {
  const rank = (e: RangedEdit) => (e.from < e.to ? 2 : isReply(e) ? 0 : 1);
  const replies = new Set<string>();
  const kept = plans
    .flatMap((plan, index) => plan.edits.map((edit) => ({ edit, index })))
    .sort((a, b) => a.edit.from - b.edit.from || rank(a.edit) - rank(b.edit) || a.index - b.index)
    .filter(({ edit }) => {
      const key = `${edit.from} ${edit.insert}`;
      if (!isReply(edit) || !replies.has(key)) {
        if (isReply(edit)) replies.add(key);
        return true;
      }
      return false;
    });
  const repeated = plans.flatMap((plan, index) =>
    plan.edits.length > 0 && !kept.some((one) => one.index === index) ? [index] : [],
  );

  // A reply to a thread that a new comment moves goes along with it.
  const all: typeof kept = [];
  for (const one of kept) {
    const moving = all.find(({ edit }) => edit.threadEnd !== undefined && isReply(one.edit) && one.edit.from === edit.to)?.edit;
    if (moving?.threadEnd === undefined) {
      all.push({ ...one, edit: { ...one.edit } });
      continue;
    }
    moving.insert = moving.insert.slice(0, moving.threadEnd) + one.edit.insert + moving.insert.slice(moving.threadEnd);
    moving.threadEnd += one.edit.insert.length;
  }

  const conflicts: [number, number][] = [];
  let last: (typeof all)[number] | null = null; // the replaced range that reaches furthest
  for (const next of all) {
    if (last && last.index !== next.index) {
      const overlap = next.edit.from < last.edit.to;
      // A reply to a thread another item removes would be left in the text on its own.
      const orphan =
        isReply(next.edit) &&
        next.edit.from === last.edit.to &&
        content.slice(0, last.edit.to).endsWith("<<}") &&
        !last.edit.insert.endsWith("<<}");
      const replaced = next.edit.from < next.edit.to;
      const gap = content.slice(last.edit.to, next.edit.from);
      const touches =
        replaced &&
        (plans[last.index].direct || plans[next.index].direct) &&
        (gap === "" || (!gap.trim() && !last.edit.insert.trim() && !next.edit.insert.trim()));
      if (overlap || orphan || touches) conflicts.push([Math.min(last.index, next.index), Math.max(last.index, next.index)]);
    }
    if (next.edit.from < next.edit.to && (!last || next.edit.to > last.edit.to)) last = next;
  }
  if (conflicts.length > 0) {
    // Name what is wrong among the others too, so one run shows every fault.
    const clashing = new Set(conflicts.flat());
    const rest = plans.map((plan, index) => (clashing.has(index) ? { edits: [], events: [] } : plan));
    const { buried, buriesOld, formed } = combinePlans(content, rest);
    return { content, events: [], conflicts, repeated, buried, buriesOld, formed };
  }

  const edits = all.map(({ edit }) => edit);
  const { own, old: buriesOld, formed } = markupFaults(content, edits);
  const buried = [...new Set(own.map((i) => all[i].index))].sort((a, b) => a - b);

  // Each decision says where its result starts, as if it were the only change.
  const events = plans.flatMap((plan, index) =>
    plan.events.map((event) => {
      const { beforeFrom, afterFrom, afterTo } = event.target;
      if (beforeFrom === undefined || afterFrom === undefined || afterTo === undefined) return event;
      const shift = all
        .filter((other) => other.index !== index && other.edit.to <= beforeFrom)
        .reduce((sum, other) => sum + growth(other.edit), 0);
      return { ...event, target: { ...event.target, afterFrom: afterFrom + shift, afterTo: afterTo + shift } };
    }),
  );
  const after = splice(content, edits).text;
  return { content: after, events: events.map((event) => withStillOpen(event, after)), conflicts, repeated, buried, buriesOld, formed };
}
