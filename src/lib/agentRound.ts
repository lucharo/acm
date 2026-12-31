// ── A whole round in one write (pure core) ────────────────────────────────────
// `acm reply --batch` answers a review with many changes at once. Every item is planned
// against the document as the agent read it, so no item can match, or shift the ids of,
// what another one just wrote; the plans are then applied together here, or not at all.

import type { DecisionEvent } from "./decision";
import type { RangedEdit } from "./agentEdits";

/** What one command does to the document: its edits, and the decisions they record. */
export interface Plan {
  edits: RangedEdit[];
  events: DecisionEvent[];
}

const growth = (e: RangedEdit) => e.insert.length - (e.to - e.from);
const isReply = (e: RangedEdit) => e.from === e.to && e.insert.startsWith("{>>");

/**
 * Apply `plans`, all made against `content`, as one edit. Changes at one place keep the
 * order of the plans, except that a reply goes ahead of added text, or it would attach
 * to that text instead of its thread; the same reply twice in one thread is written once,
 * and the later plan listed in `repeated`. `conflicts` holds each pair of plans, by index,
 * that change the same text; nothing is applied when there are any.
 */
export function combinePlans(
  content: string,
  plans: readonly Plan[],
): { content: string; events: DecisionEvent[]; conflicts: [number, number][]; repeated: number[] } {
  const rank = (e: RangedEdit) => (e.from < e.to ? 2 : isReply(e) ? 0 : 1);
  const repeated: number[] = [];
  const replies = new Set<string>();
  const all = plans
    .flatMap((plan, index) => plan.edits.map((edit) => ({ edit, index })))
    .sort((a, b) => a.edit.from - b.edit.from || rank(a.edit) - rank(b.edit) || a.index - b.index)
    .filter(({ edit, index }) => {
      const key = `${edit.from} ${edit.insert}`;
      if (!isReply(edit) || !replies.has(key)) {
        if (isReply(edit)) replies.add(key);
        return true;
      }
      repeated.push(index);
      return false;
    });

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
      if (overlap || orphan) conflicts.push([Math.min(last.index, next.index), Math.max(last.index, next.index)]);
    }
    if (next.edit.from < next.edit.to && (!last || next.edit.to > last.edit.to)) last = next;
  }
  if (conflicts.length > 0) return { content, events: [], conflicts, repeated };

  let out = "";
  let at = 0;
  for (const { edit } of all) {
    out += content.slice(at, edit.from) + edit.insert;
    at = edit.to;
  }
  out += content.slice(at);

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
  return { content: out, events, conflicts, repeated };
}
