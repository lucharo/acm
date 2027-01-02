// The place of a guided review in the page (#96): a box under the paragraph an item is
// about, with the rest of the text stepped back. The box is filled by the page
// (components/GuidedReview.tsx); the line being written in never fades.

import { StateEffect, StateField, type EditorState, type Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { scanTokens } from "../lib/criticmarkup";
import { unfoldDetailsEffects } from "./detailsFold";

interface Place {
  from: number; // start of the item's first line
  to: number; // end of its last one, under which the box sits
  box: HTMLElement;
}

const setPlace = StateEffect.define<Place | null>();

class BoxWidget extends WidgetType {
  constructor(private readonly box: HTMLElement) {
    super();
  }
  eq(other: BoxWidget) {
    return other.box === this.box;
  }
  toDOM() {
    return this.box;
  }
  ignoreEvent() {
    return true;
  }
}

const place = StateField.define<Place | null>({
  create: () => null,
  update(value, tr) {
    let next = value && tr.docChanged ? { ...value, from: tr.changes.mapPos(value.from, -1), to: tr.changes.mapPos(value.to, 1) } : value;
    for (const effect of tr.effects) if (effect.is(setPlace)) next = effect.value;
    return next;
  },
  provide: (field) => [
    EditorView.decorations.compute([field, "selection", "doc"], (state) => decorate(state, state.field(field))),
    EditorView.editorAttributes.compute([field], (state) => ({ class: state.field(field) ? "acm-guided" : "" })),
  ],
});

const here = Decoration.line({ class: "acm-guided-here" });
const writing = Decoration.line({ class: "acm-guided-writing" });

function decorate(state: EditorState, at: Place | null): DecorationSet {
  if (!at) return Decoration.none;
  const marks: Range<Decoration>[] = [];
  for (let n = state.doc.lineAt(at.from).number; n <= state.doc.lineAt(at.to).number; n++) marks.push(here.range(state.doc.line(n).from));
  marks.push(writing.range(state.doc.lineAt(state.selection.main.head).from));
  marks.push(Decoration.widget({ widget: new BoxWidget(at.box), side: 1, block: true }).range(state.doc.lineAt(at.to).to));
  return Decoration.set(marks, true);
}

/** The lines an item at `pos` is about: its whole paragraph when that is written over
 *  several lines, or what stands in for them (a table, an image). */
function itemLines(view: EditorView, pos: number): { from: number; to: number } {
  const { state } = view;
  const line = state.doc.lineAt(pos);
  let { from, to } = line;
  // An addition of several paragraphs is drawn as one block: the box goes under all of it.
  if (state.sliceDoc(pos, pos + 3) === "{++") {
    const added = scanTokens(state.doc.toString()).find((token) => token.from === pos);
    if (added) to = state.doc.lineAt(added.to).to;
  }
  for (let node: ReturnType<typeof syntaxTree>["topNode"] | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (node.name !== "Paragraph" && node.name !== "Table") continue;
    from = Math.min(from, state.doc.lineAt(node.from).from);
    to = Math.max(to, state.doc.lineAt(node.to).to);
    break;
  }
  return { from, to };
}

/** Show `box` under the paragraph at `pos`, and scroll there. */
export function openGuidedPlace(view: EditorView, pos: number, box: HTMLElement): void {
  if (view.state.field(place, false) === undefined) view.dispatch({ effects: StateEffect.appendConfig.of(place) });
  const at = Math.min(pos, view.state.doc.length);
  view.dispatch({ effects: [...unfoldDetailsEffects(view.state, at), setPlace.of({ ...itemLines(view, at), box })] });
  // The box takes its height once it is in the page: only then is the middle known.
  requestAnimationFrame(() => {
    const now = view.state.field(place, false);
    if (now?.box === box) view.dispatch({ effects: EditorView.scrollIntoView(now.to, { y: "center" }) });
  });
}

/** Put the box back under its paragraph when the text around it was replaced. */
export function keepGuidedPlace(view: EditorView, pos: number): void {
  const now = view.state.field(place, false);
  if (!now) return;
  const lines = itemLines(view, Math.min(pos, view.state.doc.length));
  if (lines.from === now.from && lines.to === now.to) return;
  const focused = now.box.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
  view.dispatch({ effects: setPlace.of({ ...lines, box: now.box }) });
  focused?.focus({ preventScroll: true }); // the box may have been taken out to move it
}

export function closeGuidedPlace(view: EditorView): void {
  if (view.state.field(place, false)) view.dispatch({ effects: setPlace.of(null) });
}
