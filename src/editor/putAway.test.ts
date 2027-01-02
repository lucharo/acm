import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { history, redo, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { takeOut, type Passage } from "../lib/putAway";
import { bringBack, passageHistory, putAwaySpec } from "./putAway";

let registered = false;
beforeAll(() => {
  if (typeof globalThis.document !== "undefined") return;
  GlobalRegistrator.register();
  registered = true;
});
afterAll(async () => {
  if (registered) await GlobalRegistrator.unregister();
});

test("undo and redo of putting away and back say where the passage is now", () => {
  const doc = "One. Two. Three.";
  const told: boolean[] = [];
  const view = new EditorView({ state: EditorState.create({ doc, extensions: [history(), passageHistory((_, away) => told.push(away))] }) });
  const taken = takeOut(doc, 5, 9)!;
  const passage: Passage = { id: "a", at: "2027-01-01T10:00:00.000Z", ...taken.passage };
  const text = () => view.state.doc.toString();

  view.dispatch({ changes: { from: 0, insert: "So. " }, userEvent: "input.type" });
  view.dispatch({ changes: { from: 0, to: 4 }, userEvent: "delete" });
  view.dispatch(putAwaySpec(taken, passage));
  expect([text(), told]).toEqual(["One. Three.", []]);
  undo(view);
  expect([text(), told]).toEqual([doc, [false]]); // that step and no more
  redo(view);
  expect([text(), told]).toEqual(["One. Three.", [false, true]]);
  expect(bringBack(view, passage, false)).toBe("place");
  expect([text(), told]).toEqual([doc, [false, true]]);
  undo(view);
  expect([text(), told]).toEqual(["One. Three.", [false, true, true]]);
  view.destroy();
});
