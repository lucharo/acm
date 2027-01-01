// Putting a passage away and back in the editor (#98). Each is one step in the undo history
// that knows its passage, so undoing it also takes the passage out of the drawer, or puts it
// back there.

import { invertedEffects, isolateHistory } from "@codemirror/commands";
import { StateEffect, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { atCursor, whereItWas, type Passage } from "../lib/putAway";

const moved = StateEffect.define<{ passage: Passage; away: boolean }>();

/** Says in a transaction that `passage` left the text for the drawer, or came back. */
export const passageMoved = (passage: Passage, away: boolean) => moved.of({ passage, away });

/** `onUndone` hears of a passage that an undo or redo moved. */
export function passageHistory(onUndone: (passage: Passage, away: boolean) => void) {
  return [
    invertedEffects.of((tr) => tr.effects.flatMap((effect) => (effect.is(moved) ? [moved.of({ ...effect.value, away: !effect.value.away })] : []))),
    EditorView.updateListener.of(({ transactions }) => {
      for (const tr of transactions) {
        if (!tr.isUserEvent("undo") && !tr.isUserEvent("redo")) continue;
        for (const effect of tr.effects) if (effect.is(moved)) onUndone(effect.value.passage, effect.value.away);
      }
    }),
  ];
}

export function putAwaySpec(cut: { from: number; to: number }, passage: Passage): TransactionSpec {
  return { changes: cut, effects: passageMoved(passage, true), annotations: isolateHistory.of("full") };
}

/** Put `passage` back where it was, or at the cursor, and show it selected. Returns where it
 *  found a place for it. */
export function bringBack(view: EditorView, passage: Passage, here: boolean): "place" | "section" | "end" {
  const content = view.state.doc.toString();
  const { from, insert, textFrom, found } = here
    ? { ...atCursor(content, view.state.selection.main.head, passage), found: "place" as const }
    : whereItWas(content, passage);
  view.dispatch({
    changes: { from, insert },
    selection: { anchor: textFrom, head: textFrom + passage.text.length },
    effects: [passageMoved(passage, false), EditorView.scrollIntoView(textFrom, { y: "center" })],
    annotations: isolateHistory.of("full"),
  });
  return found;
}
