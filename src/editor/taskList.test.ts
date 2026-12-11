import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { defaultKeymap, history, undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState, Transaction } from "@codemirror/state";
import type { TransactionSpec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

import { CriticMarkup } from "./criticMarkupParser";
import { listRenumber } from "./listRenumber";
import { documentPreviewExtension } from "./previewMode";
import { continueOrExitTask, deleteTaskPrefixBackward, taskListKeymap } from "./taskList";

interface FakeView {
  state: EditorState;
}

function keyEditor(doc: string, cursor: number | { anchor: number; head: number }, rich = true): FakeView {
  const selection =
    typeof cursor === "number"
      ? EditorSelection.cursor(cursor)
      : EditorSelection.range(cursor.anchor, cursor.head);
  const state = EditorState.create({
    doc,
    selection,
    extensions: [
      history(),
      keymap.of(defaultKeymap),
      taskListKeymap,
      markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
      listRenumber(() => false),
      documentPreviewExtension(rich),
    ],
  });
  const view = Object.create(EditorView.prototype) as FakeView & {
    visibleRanges: Array<{ from: number; to: number }>;
  };
  Object.defineProperty(view, "state", { value: state, writable: true });
  Object.defineProperty(view, "visibleRanges", {
    get: () => [{ from: 0, to: view.state.doc.length }],
  });
  Object.defineProperty(view, "dispatch", {
    value: (spec: Transaction | TransactionSpec) => {
      view.state = spec instanceof Transaction ? spec.state : view.state.update(spec).state;
    },
  });
  return view;
}

function press(view: FakeView, key: string): boolean {
  for (const bindings of view.state.facet(keymap)) {
    for (const binding of bindings) {
      const name = binding.mac ?? binding.key;
      if (name === key && binding.run?.(view as unknown as EditorView)) return true;
    }
  }
  return false;
}

describe("GFM task list keyboard ergonomics", () => {
  test("Enter at the end of a non-empty task continues with an unchecked task at the same indent", () => {
    const unchecked = keyEditor("- [ ] buy milk", 14);
    expect(press(unchecked, "Enter")).toBe(true);
    expect(unchecked.state.doc.toString()).toBe("- [ ] buy milk\n- [ ] ");
    expect(unchecked.state.selection.main.head).toBe(21);

    const checked = keyEditor("- [x] shipped", 13);
    expect(press(checked, "Enter")).toBe(true);
    expect(checked.state.doc.toString()).toBe("- [x] shipped\n- [ ] ");

    const upper = keyEditor("  * [X] nested task", 19);
    expect(press(upper, "Enter")).toBe(true);
    expect(upper.state.doc.toString()).toBe("  * [X] nested task\n  * [ ] ");

    const tabbed = keyEditor("- [ ] parent\n\t+ [x] child", 25);
    expect(press(tabbed, "Enter")).toBe(true);
    expect(tabbed.state.doc.toString()).toBe("- [ ] parent\n\t+ [x] child\n\t+ [ ] ");

    const quoted = keyEditor("> - [x] quoted task", 19);
    expect(press(quoted, "Enter")).toBe(true);
    expect(quoted.state.doc.toString()).toBe("> - [x] quoted task\n> - [ ] ");

    // Same-line nested list items (`- - [ ] child`, `> - - [ ] child`, `1. - [ ] child`)
    // replace ancestor list markers with spaces rather than duplicating parent items.
    const sameLineNested = keyEditor("- - [ ] child", 13);
    expect(press(sameLineNested, "Enter")).toBe(true);
    expect(sameLineNested.state.doc.toString()).toBe("- - [ ] child\n  - [ ] ");

    const quotedNested = keyEditor("> - - [x] child", 15);
    expect(press(quotedNested, "Enter")).toBe(true);
    expect(quotedNested.state.doc.toString()).toBe("> - - [x] child\n>   - [ ] ");

    const orderedNested = keyEditor("1. - [ ] child", 14);
    expect(press(orderedNested, "Enter")).toBe(true);
    expect(orderedNested.state.doc.toString()).toBe("1. - [ ] child\n   - [ ] ");
  });

  test("Enter on an ordered task continues unchecked with the next number and renumbers following items", () => {
    const doc = "1. [x] first\n2. [ ] second";
    const view = keyEditor(doc, doc.indexOf("\n"));
    expect(press(view, "Enter")).toBe(true);
    expect(view.state.doc.toString()).toBe("1. [x] first\n2. [ ] \n3. [ ] second");
    expect(view.state.selection.main.head).toBe(20);

    // Quoted ordered tasks also renumber consecutive following siblings in the same transaction.
    const quoted = "> 1. [x] first\n> 2. [ ] second\n> 3. [ ] third";
    const quotedView = keyEditor(quoted, quoted.indexOf("\n"));
    expect(press(quotedView, "Enter")).toBe(true);
    expect(quotedView.state.doc.toString()).toBe(
      "> 1. [x] first\n> 2. [ ] \n> 3. [ ] second\n> 4. [ ] third",
    );
    expect(quotedView.state.selection.main.head).toBe(24);
    expect(undo(quotedView as unknown as EditorView)).toBe(true);
    expect(quotedView.state.doc.toString()).toBe(quoted);

    // Width-changing renumbering is skipped when items hold nested children so
    // child indentation (`   - child`) never falls outside its parent item.
    const nestedWidth = "8. [ ] first\n9. [ ] second\n   - child";
    const nestedView = keyEditor(nestedWidth, nestedWidth.indexOf("\n"));
    expect(press(nestedView, "Enter")).toBe(true);
    expect(nestedView.state.doc.toString()).toBe(
      "8. [ ] first\n9. [ ] \n9. [ ] second\n   - child",
    );
  });

  test("Enter mid-line splits the task cleanly without leaving trailing spaces", () => {
    const doc = "- [x] hello world";
    const view = keyEditor(doc, doc.indexOf("world"));
    expect(press(view, "Enter")).toBe(true);
    expect(view.state.doc.toString()).toBe("- [x] hello\n- [ ] world");
    expect(view.state.selection.main.head).toBe(18);
  });

  test("Enter on an empty task line exits the task list cleanly (first, second, nested, ordered, quoted)", () => {
    const first = keyEditor("- [ ] ", 6);
    expect(press(first, "Enter")).toBe(true);
    expect(first.state.doc.toString()).toBe("");
    expect(first.state.selection.main.head).toBe(0);

    // Crucial: the 2nd item of a tight list must exit cleanly rather than inserting a blank line.
    const second = keyEditor("- [ ] first\n- [ ] ", 18);
    expect(press(second, "Enter")).toBe(true);
    expect(second.state.doc.toString()).toBe("- [ ] first\n");
    expect(second.state.selection.main.head).toBe(12);

    const nested = keyEditor("- [ ] parent\n  - [ ] ", 21);
    expect(press(nested, "Enter")).toBe(true);
    expect(nested.state.doc.toString()).toBe("- [ ] parent\n");
    expect(nested.state.selection.main.head).toBe(13);

    const ordered = keyEditor("1. [ ] ", 7);
    expect(press(ordered, "Enter")).toBe(true);
    expect(ordered.state.doc.toString()).toBe("");

    const quoted = keyEditor("> - [ ] ", 8);
    expect(press(quoted, "Enter")).toBe(true);
    expect(quoted.state.doc.toString()).toBe("> ");
    expect(quoted.state.selection.main.head).toBe(2);

    const sameLineEmpty = keyEditor("- - [ ] ", 8);
    expect(press(sameLineEmpty, "Enter")).toBe(true);
    expect(sameLineEmpty.state.doc.toString()).toBe("- ");
    expect(sameLineEmpty.state.selection.main.head).toBe(2);

    // Exiting an empty quoted ordered task renumbers following siblings downward in one undo step.
    const quotedOrderedEmpty = "> 1. [ ] first\n> 2. [ ] \n> 3. [ ] third";
    const quotedOrderedView = keyEditor(quotedOrderedEmpty, quotedOrderedEmpty.indexOf("\n> 3."));
    expect(press(quotedOrderedView, "Enter")).toBe(true);
    expect(quotedOrderedView.state.doc.toString()).toBe(
      "> 1. [ ] first\n> \n> 2. [ ] third",
    );
    expect(undo(quotedOrderedView as unknown as EditorView)).toBe(true);
    expect(quotedOrderedView.state.doc.toString()).toBe(quotedOrderedEmpty);
  });

  test("Enter before the checkbox does not hijack normal newline insertion", () => {
    const view = keyEditor("- [ ] task", 0);
    expect(continueOrExitTask(view as unknown as EditorView)).toBe(false);
  });

  test("Backspace immediately after the checkbox unwraps the task prefix cleanly on any item", () => {
    const first = keyEditor("- [ ] buy milk", 6);
    expect(press(first, "Backspace")).toBe(true);
    expect(first.state.doc.toString()).toBe("buy milk");
    expect(first.state.selection.main.head).toBe(0);

    // Second item must unwrap to plain text instead of replacing with 6 spaces.
    const second = keyEditor("- [ ] a\n- [x] buy milk", 14);
    expect(press(second, "Backspace")).toBe(true);
    expect(second.state.doc.toString()).toBe("- [ ] a\nbuy milk");
    expect(second.state.selection.main.head).toBe(8);

    const nested = keyEditor("- [ ] p\n  - [ ] child", 16);
    expect(press(nested, "Backspace")).toBe(true);
    expect(nested.state.doc.toString()).toBe("- [ ] p\n  child");
    expect(nested.state.selection.main.head).toBe(10);

    const ordered = keyEditor("1. [ ] step", 7);
    expect(press(ordered, "Backspace")).toBe(true);
    expect(ordered.state.doc.toString()).toBe("1. step");
    expect(ordered.state.selection.main.head).toBe(3);

    const ctrlH = keyEditor("- [ ] a\n- [ ] b", 14);
    expect(press(ctrlH, "Ctrl-h")).toBe(true);
    expect(ctrlH.state.doc.toString()).toBe("- [ ] a\nb");
  });

  test("Backspace at the start of a task opening with a CriticMarkup highlight unwraps the task prefix", () => {
    const doc = "- [ ] a\n- [ ] {==word==}{>>@Maya: check<<}";
    const view = keyEditor(doc, doc.indexOf("word"));
    expect(press(view, "Backspace")).toBe(true);
    expect(view.state.doc.toString()).toBe("- [ ] a\n{==word==}{>>@Maya: check<<}");
  });

  test("Backspace mid-text is not intercepted by task prefix unwrapping", () => {
    const view = keyEditor("- [ ] buy", 8);
    expect(deleteTaskPrefixBackward(view as unknown as EditorView)).toBe(false);
  });
});

describe("GFM task checkbox DOM rendering and click-to-toggle", () => {
  beforeAll(() => GlobalRegistrator.register());
  afterAll(() => GlobalRegistrator.unregister());

  function mountEditor(doc: string, options: { readOnly?: boolean; selection?: number } = {}) {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({
      state: EditorState.create({
        doc,
        selection:
          options.selection === undefined ? undefined : EditorSelection.cursor(options.selection),
        extensions: [
          history(),
          taskListKeymap,
          markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
          documentPreviewExtension(true),
          ...(options.readOnly ? [EditorState.readOnly.of(true)] : []),
        ],
      }),
      parent,
    });
    return {
      view,
      cleanup() {
        view.destroy();
        parent.remove();
      },
    };
  }

  function clickCheckbox(checkbox: HTMLInputElement) {
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    checkbox.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    checkbox.click();
  }

  test("clicking checkboxes toggles [ ] ↔ [x] and [X] → [ ] as one undoable step without jumping cursor", () => {
    const doc = "Intro\n\n- [ ] first\n- [x] second\n- [X] third\n1. [ ] ordered";
    const { view, cleanup } = mountEditor(doc, { selection: 2 });
    try {
      const boxes = () =>
        Array.from(view.dom.querySelectorAll<HTMLInputElement>("input.cm-md-task-checkbox"));
      expect(boxes().map((b) => b.checked)).toEqual([false, true, true, false]);
      expect(view.dom.querySelectorAll(".cm-md-bullet").length).toBe(0);

      // Toggle unchecked -> checked
      clickCheckbox(boxes()[0]!);
      expect(view.state.doc.toString()).toBe(
        "Intro\n\n- [x] first\n- [x] second\n- [X] third\n1. [ ] ordered",
      );
      expect(view.state.selection.main.head).toBe(2);
      expect(boxes().map((b) => b.checked)).toEqual([true, true, true, false]);

      // One undo restores unchecked state
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
      expect(boxes().map((b) => b.checked)).toEqual([false, true, true, false]);

      // Toggle [x] -> [ ] and [X] -> [ ] and ordered [ ] -> [x]
      clickCheckbox(boxes()[1]!);
      clickCheckbox(boxes()[2]!);
      clickCheckbox(boxes()[3]!);
      expect(view.state.doc.toString()).toBe(
        "Intro\n\n- [ ] first\n- [ ] second\n- [ ] third\n1. [x] ordered",
      );
      expect(view.state.selection.main.head).toBe(2);
      expect(boxes().map((b) => b.checked)).toEqual([false, false, false, true]);
    } finally {
      cleanup();
    }
  });

  test("editing text above a checkbox does not stale its click position when DOM is reused", () => {
    const doc = "Header\n\n- [ ] first\n- [ ] second";
    const { view, cleanup } = mountEditor(doc);
    try {
      const secondBefore = view.dom.querySelectorAll<HTMLInputElement>("input.cm-md-task-checkbox")[1]!;
      expect(secondBefore).toBeDefined();

      // Insert text above, shifting every task offset forward without changing checked states.
      view.dispatch({ changes: { from: 0, insert: "Inserted paragraph above.\n\n" } });

      const secondAfter = view.dom.querySelectorAll<HTMLInputElement>("input.cm-md-task-checkbox")[1]!;
      expect(secondAfter).toBe(secondBefore); // DOM reused cleanly (no flicker)

      clickCheckbox(secondAfter);
      expect(view.state.doc.toString()).toBe(
        "Inserted paragraph above.\n\nHeader\n\n- [ ] first\n- [x] second",
      );
    } finally {
      cleanup();
    }
  });

  test("clicking a checkbox in a read-only editor makes no document change", () => {
    const doc = "- [ ] locked task";
    const { view, cleanup } = mountEditor(doc, { readOnly: true });
    try {
      const box = view.dom.querySelector<HTMLInputElement>("input.cm-md-task-checkbox")!;
      expect(box.checked).toBe(false);
      clickCheckbox(box);
      expect(view.state.doc.toString()).toBe(doc);
      expect(box.checked).toBe(false);
    } finally {
      cleanup();
    }
  });
});
