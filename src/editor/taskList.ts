// ── GFM task lists (checkboxes, toggle, atomic prefixes, Enter & Backspace) ──
// Shared task-item inspection and editing commands for GFM task list items
// (`- [ ]`, `- [x]`, `- [X]`, `* [ ]`, `+ [ ]`, `1. [ ]`, nested & quoted).
//
// In rich preview, markdownPreview.ts replaces the unordered prefix `- [ ] `
// (or just `[ ] ` for ordered items) with a clickable checkbox widget, and
// taskPrefixAtomicRanges keeps the cursor from getting trapped inside the
// hidden brackets. Enter and Backspace commands give consistent list ergonomics
// on both tight and loose lists, ordered and unordered tasks.

import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, Prec, RangeSetBuilder } from "@codemirror/state";
import type { ChangeSpec, EditorState, Extension, RangeSet, Text } from "@codemirror/state";
import { Decoration, EditorView, keymap } from "@codemirror/view";
import type { Command } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { findDetailsBlocks } from "../lib/detailsBlocks";
import { detailsFoldField } from "./detailsFold";
import { standaloneInsertionTokensField } from "./standaloneInsertion";

export interface TaskItemInfo {
  listItemFrom: number;
  listMarkFrom: number;
  listMarkTo: number;
  taskFrom: number;
  taskTo: number;
  markerFrom: number;
  markerTo: number;
  /** Range replaced by the checkbox widget in rich preview (`- [ ] ` or `[ ] `). */
  replaceFrom: number;
  replaceTo: number;
  checked: boolean;
  ordered: boolean;
}

const UNORDERED_MARK = /^[-*+]$/;
const ORDERED_MARK = /^(\d{1,9})([.)])$/;
const TASK_MARKER = /^\[([ xX])\]$/;
const PARSE_BUDGET_MS = 200;

/** Inspect a Lezer `ListItem` node and return its task metadata if it opens with
 *  a valid GFM `Task` + `TaskMarker` on the same line as its `ListMark`. */
export function taskInfoForListItem(doc: Text, listItem: SyntaxNode | null): TaskItemInfo | null {
  if (!listItem || listItem.name !== "ListItem") return null;
  const task = listItem.getChild("Task");
  if (!task) return null;
  const marker = task.getChild("TaskMarker");
  const listMark = listItem.getChild("ListMark");
  if (!marker || !listMark) return null;

  // Defensive single-line check: ViewPlugin replace decorations and task prefix
  // logic must never cross a line break.
  const line = doc.lineAt(marker.from);
  if (doc.lineAt(listMark.from).number !== line.number || marker.to > line.to) return null;

  const markerText = doc.sliceString(marker.from, marker.to);
  const markerMatch = TASK_MARKER.exec(markerText);
  if (!markerMatch) return null;

  const listMarkText = doc.sliceString(listMark.from, listMark.to);
  const isUnordered = UNORDERED_MARK.test(listMarkText);
  const isOrdered = !isUnordered && ORDERED_MARK.test(listMarkText);
  if (!isUnordered && !isOrdered) return null;

  // Include the single horizontal space/tab immediately following `[ ]` so the
  // cursor cannot land between `]` and the space (which would break GFM task
  // syntax on typing) and Backspace right after the checkbox cleanly unwraps it.
  const nextChar = marker.to < line.to ? doc.sliceString(marker.to, marker.to + 1) : "";
  const replaceFrom = isUnordered ? listMark.from : marker.from;
  const replaceTo = nextChar === " " || nextChar === "\t" ? marker.to + 1 : marker.to;

  return {
    listItemFrom: listItem.from,
    listMarkFrom: listMark.from,
    listMarkTo: listMark.to,
    taskFrom: task.from,
    taskTo: task.to,
    markerFrom: marker.from,
    markerTo: marker.to,
    replaceFrom,
    replaceTo,
    checked: markerMatch[1] === "x" || markerMatch[1] === "X",
    ordered: isOrdered,
  };
}

export function taskInfoForTask(doc: Text, taskNode: SyntaxNode): TaskItemInfo | null {
  if (taskNode.name !== "Task") return null;
  return taskInfoForListItem(doc, taskNode.parent);
}

export function taskInfoForMarker(doc: Text, markerNode: SyntaxNode): TaskItemInfo | null {
  if (markerNode.name !== "TaskMarker") return null;
  const taskNode = markerNode.parent;
  if (!taskNode || taskNode.name !== "Task") return null;
  return taskInfoForListItem(doc, taskNode.parent);
}

/** Clamp a physical line to the deepest enclosing `<details>` body around `pos`
 *  (when `pos` sits inside an inline `<details>` body), so task lookup and Enter
 *  continuation never copy hidden `<details>`/`<summary>` tags or jump across
 *  adjacent same-line sections — in both visual mode and Raw mode. */
function detailsBlocksForLine(state: EditorState, lineText: string) {
  const foldState = state.field(detailsFoldField, false);
  if (foldState) return foldState.blocks;
  if (!lineText.includes("<") && !lineText.includes(">")) return [];
  const docText = state.doc.toString();
  return /<details\b/i.test(docText)
    ? findDetailsBlocks(docText, { tree: syntaxTree(state) })
    : [];
}

function detailsBodyBoundsOnLine(
  state: EditorState,
  line: { from: number; to: number; text: string },
  pos: number,
  blocks = detailsBlocksForLine(state, line.text),
): { from: number; to: number; insideDetails: boolean } {
  let from = line.from;
  let to = line.to;
  let ownerIdx: number | null = null;
  let deepest = -1;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.bodyFrom <= pos && pos <= block.bodyTo && block.depth >= deepest) {
      deepest = block.depth;
      ownerIdx = i;
      from = Math.max(line.from, block.bodyFrom);
      to = Math.min(line.to, block.bodyTo);
    }
  }
  // Clamp to the contiguous segment around `pos`, excluding any `<details>`
  // blocks at the same level (child blocks inside a parent body, or top-level
  // blocks preceding/following top-level prose on the same line) so task
  // exit/continuation never deletes or copies an adjacent section.
  for (const child of blocks) {
    if (child.parentIndex !== ownerIdx) continue;
    if (child.closeTagTo > from && child.closeTagTo <= pos) {
      from = Math.max(from, child.closeTagTo);
    }
    if (child.openTagFrom < to && child.openTagFrom >= pos) {
      to = Math.min(to, child.openTagFrom);
    }
  }
  return { from, to, insideDetails: ownerIdx !== null };
}

/** Find the GFM task item (and its owning ListItem node) on the line at `pos`. */
function taskNodeAtLine(
  state: EditorState,
  pos: number,
  parseTo?: number,
): { info: TaskItemInfo; listItem: SyntaxNode } | null {
  const clamped = Math.max(0, Math.min(pos, state.doc.length));
  const line = state.doc.lineAt(clamped);
  const blocks = detailsBlocksForLine(state, line.text);
  const bounds = detailsBodyBoundsOnLine(state, line, clamped, blocks);
  const tree = ensureSyntaxTree(state, parseTo ?? line.to, PARSE_BUDGET_MS) ?? syntaxTree(state);
  let exact: { info: TaskItemInfo; listItem: SyntaxNode } | null = null;
  let fallback: { info: TaskItemInfo; listItem: SyntaxNode } | null = null;
  tree.iterate({
    from: bounds.from,
    to: bounds.to,
    enter: (node) => {
      if (exact) return false;
      if (node.name === "FencedCode" || node.name === "CodeBlock" || node.name === "Table" || node.name === "CMComment") {
        return false;
      }
      if (node.name === "TaskMarker" && node.from >= bounds.from && node.to <= bounds.to) {
        // Never match a task sitting inside an inline `<details>` body when
        // `pos` lies outside that body (e.g. Raw mode caret after `</details>`).
        const markerBounds = detailsBodyBoundsOnLine(state, line, node.from, blocks);
        if (markerBounds.insideDetails && (clamped < markerBounds.from || clamped > markerBounds.to)) {
          return false;
        }
        const info = taskInfoForMarker(state.doc, node.node);
        const listItem = node.node.parent?.parent ?? null;
        if (info && listItem?.name === "ListItem") {
          const hit = { info, listItem };
          if (
            (listItem.from <= clamped && clamped <= listItem.to) ||
            (info.replaceFrom <= clamped && clamped <= info.replaceTo)
          ) {
            exact = hit;
          } else if (!fallback) {
            fallback = hit;
          }
        }
        return false;
      }
      return undefined;
    },
  });
  return exact ?? fallback;
}

/** Find the GFM task item whose marker sits on the line containing `pos`. */
export function taskInfoAtLine(state: EditorState, pos: number): TaskItemInfo | null {
  return taskNodeAtLine(state, pos)?.info ?? null;
}

/** Toggle `[ ]` ↔ `[x]` (`[X]` also unchecks to `[ ]`) on the line at `pos` as
 *  one undoable CodeMirror transaction, keeping selection and scroll untouched. */
export function toggleTaskAt(view: EditorView, pos: number): boolean {
  if (view.state.readOnly) return false;
  const info = taskInfoAtLine(view.state, pos);
  if (!info) return false;
  const raw = view.state.doc.sliceString(info.markerFrom, info.markerTo);
  if (!TASK_MARKER.test(raw)) return false;

  view.dispatch({
    changes: {
      from: info.markerFrom + 1,
      to: info.markerFrom + 2,
      insert: info.checked ? " " : "x",
    },
    userEvent: "input",
  });
  return true;
}

/** Atomic ranges covering rendered task prefixes (`- [ ] ` / `[ ] `) so arrow
 *  keys and cursor placement never land inside the hidden brackets. */
export const taskPrefixAtomicRanges: Extension = EditorView.atomicRanges.of(
  (view): RangeSet<Decoration> => {
    const filler = Decoration.replace({});
    const spans: { from: number; to: number }[] = [];
    const seen = new Set<number>();
    const standaloneInsertions = view.state.field(standaloneInsertionTokensField, false) ?? [];

    for (const { from, to } of view.visibleRanges) {
      syntaxTree(view.state).iterate({
        from,
        to,
        enter: (node) => {
          if (
            standaloneInsertions.some(
              (insertion) => insertion.from <= node.from && node.to <= insertion.to,
            )
          ) {
            return false;
          }
          if (
            node.name === "Table" ||
            node.name === "FencedCode" ||
            node.name === "CodeBlock" ||
            node.name === "CMComment"
          ) {
            return false;
          }
          if (node.name !== "TaskMarker") return undefined;
          const info = taskInfoForMarker(view.state.doc, node.node);
          if (info && info.replaceTo > info.replaceFrom && !seen.has(info.replaceFrom)) {
            seen.add(info.replaceFrom);
            spans.push({ from: info.replaceFrom, to: info.replaceTo });
          }
          return false;
        },
      });
    }

    spans.sort((a, b) => a.from - b.from);
    const builder = new RangeSetBuilder<Decoration>();
    for (const span of spans) builder.add(span.from, span.to, filler);
    return builder.finish();
  },
);

/** Backspace immediately after a task checkbox unwraps the task prefix cleanly
 *  (`- [ ] text` → `text`, `  - [ ] text` → `  text`, `1. [ ] text` → `1. text`)
 *  instead of replacing `- [ ] ` with indentation spaces on later list items. */
export const deleteTaskPrefixBackward: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  let dont = false;
  const result = state.changeByRange((range) => {
    if (!range.empty) {
      dont = true;
      return { range };
    }
    const info = taskInfoAtLine(state, range.head);
    if (!info || range.head !== info.replaceTo) {
      dont = true;
      return { range };
    }
    return {
      changes: { from: info.replaceFrom, to: info.replaceTo, insert: "" },
      range: EditorSelection.cursor(info.replaceFrom),
    };
  });
  if (dont) return false;
  view.dispatch(state.update(result, { scrollIntoView: true, userEvent: "delete.backward" }));
  return true;
};

/** Ancestor ListMark and QuoteMark spans on the same line ahead of the task's
 *  own ListMark (e.g. `- - [ ] child`, `> - - [ ] child`, `1. - [ ] child`). */
function sameLineAncestorMarks(
  state: EditorState,
  lineFrom: number,
  taskListMarkFrom: number,
): { listMarks: { from: number; to: number }[]; lastMarkEnd: number | null } {
  const tree = ensureSyntaxTree(state, taskListMarkFrom, PARSE_BUDGET_MS) ?? syntaxTree(state);
  const listMarks: { from: number; to: number }[] = [];
  let lastMarkEnd: number | null = null;
  if (taskListMarkFrom > lineFrom) {
    tree.iterate({
      from: lineFrom,
      to: taskListMarkFrom,
      enter: (node) => {
        if (node.from < lineFrom || node.to > taskListMarkFrom) return undefined;
        if (node.name === "ListMark") {
          listMarks.push({ from: node.from, to: node.to });
          lastMarkEnd = Math.max(lastMarkEnd ?? node.to, node.to);
          return false;
        }
        if (node.name === "QuoteMark") {
          lastMarkEnd = Math.max(lastMarkEnd ?? node.to, node.to);
          return false;
        }
        return undefined;
      },
    });
  }
  return { listMarks, lastMarkEnd };
}

/** Continuation prefix before the task's own ListMark: keeps blockquote markers
 *  and indentation, but replaces same-line ancestor list markers with spaces so
 *  `- - [ ] child` continues as `  - [ ] ` (sibling child) rather than `- - [ ] `. */
function continuationPrefixBeforeMark(
  state: EditorState,
  lineFrom: number,
  lineText: string,
  taskListMarkFrom: number,
): string {
  const raw = lineText.slice(0, taskListMarkFrom - lineFrom);
  const { listMarks } = sameLineAncestorMarks(state, lineFrom, taskListMarkFrom);
  if (listMarks.length === 0) return raw;
  const chars = raw.split("");
  for (const mark of listMarks) {
    const start = mark.from - lineFrom;
    const end = mark.to - lineFrom;
    for (let i = start; i < end && i < chars.length; i += 1) chars[i] = " ";
  }
  return chars.join("");
}

/** Offset to clear from when exiting an empty task line: keeps any same-line
 *  enclosing blockquote/list marker (plus one space) and clears the task item. */
function emptyTaskClearFrom(
  state: EditorState,
  lineFrom: number,
  lineText: string,
  taskListMarkFrom: number,
): number {
  const { lastMarkEnd } = sameLineAncestorMarks(state, lineFrom, taskListMarkFrom);
  if (lastMarkEnd === null) return lineFrom;
  const nextChar = lineText[lastMarkEnd - lineFrom];
  const afterSpace =
    lastMarkEnd < taskListMarkFrom && (nextChar === " " || nextChar === "\t")
      ? lastMarkEnd + 1
      : lastMarkEnd;
  return afterSpace;
}

/** Renumber consecutive following siblings in an OrderedList after inserting
 *  (`delta = 1`) or removing (`delta = -1`) an item, using the syntax tree
 *  directly so quoted lists (`> 1. [ ]`) also stay sequential. Matches
 *  `listRenumber.ts`'s width-change safety policy: if any sibling's digit count
 *  would change and the list contains multi-line/nested items, skip renumbering
 *  so child indentation is never silently broken. */
function renumberFollowingOrderedSiblings(
  state: EditorState,
  listItem: SyntaxNode,
  delta: 1 | -1,
  changes: ChangeSpec[],
) {
  const list = listItem.parent;
  if (!list || list.name !== "OrderedList") return;

  const hasNestedOrContinuation = (node: SyntaxNode) =>
    state.doc.lineAt(node.to).number > state.doc.lineAt(node.from).number;
  let listHasNested = false;
  for (let child = list.firstChild; child; child = child.nextSibling) {
    if (child.name === "ListItem" && hasNestedOrContinuation(child)) {
      listHasNested = true;
      break;
    }
  }

  const pending: { from: number; to: number; insert: string; widthChanged: boolean }[] = [];
  let prev = -1;
  for (let node: SyntaxNode | null = listItem; node; node = node.nextSibling) {
    if (node.name !== "ListItem") continue;
    const mark = node.getChild("ListMark");
    if (!mark) break;
    const match = ORDERED_MARK.exec(state.doc.sliceString(mark.from, mark.to));
    if (!match) break;
    const num = Number(match[1]);
    if (prev >= 0) {
      if (num !== prev + 1) break;
      const nextNum = num + delta;
      if (nextNum < 0) break;
      const nextLabel = String(nextNum);
      pending.push({
        from: mark.from,
        to: mark.from + match[1].length,
        insert: nextLabel,
        widthChanged: nextLabel.length !== match[1].length,
      });
    }
    prev = num;
  }

  if (listHasNested && pending.some((edit) => edit.widthChanged)) return;
  for (const edit of pending) {
    changes.push({ from: edit.from, to: edit.to, insert: edit.insert });
  }
}

/** Enter on a task line:
 *  - On an empty task line (`- [ ] `, `  - [ ] `, `1. [ ] `): exits the task list
 *    cleanly (keeping any same-line enclosing blockquote/list marker) and
 *    renumbers following ordered siblings downward when safe.
 *  - On a non-empty task line: inserts a new UNCHECKED task item at the exact
 *    same indent and marker style (replacing same-line ancestor list markers
 *    with spaces, incrementing ordered list numbers, and renumbering following
 *    ordered siblings in the same transaction when safe). */
export const continueOrExitTask: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  let dont = false;
  const result = state.changeByRange((range) => {
    if (!range.empty) {
      dont = true;
      return { range };
    }
    const pos = range.head;
    const found = taskNodeAtLine(state, pos);
    if (!found || pos < found.info.replaceTo) {
      dont = true;
      return { range };
    }
    const { info } = found;

    const line = state.doc.lineAt(pos);
    const bounds = detailsBodyBoundsOnLine(state, line, pos);
    const bodyText = state.doc.sliceString(bounds.from, bounds.to);
    const restOfLine = state.doc.sliceString(info.replaceTo, bounds.to);
    const listMarkText = state.doc.sliceString(info.listMarkFrom, info.listMarkTo);
    const ord = ORDERED_MARK.exec(listMarkText);

    const maybeRenumber = (delta: 1 | -1, changes: ChangeSpec[]) => {
      if (!ord) return;
      // Ensure the ordered list's following siblings are parsed before renumbering.
      const full = taskNodeAtLine(state, pos, state.doc.length);
      const listItem = full?.listItem ?? found.listItem;
      const list = listItem.parent;
      const hasLaterCursorInList =
        list !== null &&
        state.selection.ranges.some(
          (other) => other.head > listItem.to && other.head <= list.to,
        );
      if (!hasLaterCursorInList) {
        renumberFollowingOrderedSiblings(state, listItem, delta, changes);
      }
    };

    if (restOfLine.trim() === "") {
      const clearFrom = emptyTaskClearFrom(state, bounds.from, bodyText, info.listMarkFrom);
      const changes: ChangeSpec[] = [{ from: clearFrom, to: bounds.to, insert: "" }];
      maybeRenumber(-1, changes);
      return {
        changes,
        range: EditorSelection.cursor(clearFrom),
      };
    }

    const prefixBeforeMark = continuationPrefixBeforeMark(
      state,
      bounds.from,
      bodyText,
      info.listMarkFrom,
    );
    const betweenMarkAndTask = state.doc.sliceString(info.listMarkTo, info.markerFrom);
    const afterMarker = state.doc.sliceString(info.markerTo, info.replaceTo) || " ";

    const nextMark = ord ? `${Number(ord[1]) + 1}${ord[2]}` : listMarkText;
    const nextPrefix = `${prefixBeforeMark}${nextMark}${betweenMarkAndTask}[ ]${afterMarker}`;
    // Trim horizontal spaces immediately before the caret (down to replaceTo) so
    // splitting mid-line (`- [x] hello |world`) leaves no trailing space on line 1.
    let insertFrom = pos;
    while (
      insertFrom > info.replaceTo &&
      (line.text[insertFrom - line.from - 1] === " " ||
        line.text[insertFrom - line.from - 1] === "\t")
    ) {
      insertFrom -= 1;
    }

    const hasFoldGuard = Boolean(state.field(detailsFoldField, false));
    const needsCloseSplit = !hasFoldGuard && bounds.to < line.to;
    const insert = `${state.lineBreak}${nextPrefix}`;
    const changes: ChangeSpec[] =
      needsCloseSplit && pos === bounds.to
        ? [{ from: insertFrom, to: pos, insert: `${insert}${state.lineBreak}` }]
        : [
            { from: insertFrom, to: pos, insert },
            ...(needsCloseSplit ? [{ from: bounds.to, to: bounds.to, insert: state.lineBreak }] : []),
          ];
    maybeRenumber(1, changes);
    return {
      changes,
      range: EditorSelection.cursor(insertFrom + insert.length),
    };
  });

  if (dont) return false;
  view.dispatch(state.update(result, { scrollIntoView: true, userEvent: "input" }));
  return true;
};

/** Enter on an ordinary Markdown list (`- `, `* `, `+ `, `1. `) or blockquote
 *  (`> `) inside an inline `<details>` body segment (sharing its physical line
 *  with `<details>`/`<summary>`, a preceding nested `<details>`, or an inline
 *  `</details>`). `@codemirror/lang-markdown`'s `insertNewlineContinueMarkup`
 *  assumes list/quote markup owns `[line.from, line.to]`, so exiting an empty
 *  bullet there would delete preceding nested sections and continuing before an
 *  inline `</details>` would mis-detect empty items or skip splitting the close
 *  tag in Raw mode. */
export const continueOrExitDetailsMarkup: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  let dont = false;
  const result = state.changeByRange((range) => {
    if (!range.empty) {
      dont = true;
      return { range };
    }
    const pos = range.head;
    const line = state.doc.lineAt(pos);
    const blocks = detailsBlocksForLine(state, line.text);
    const bounds = detailsBodyBoundsOnLine(state, line, pos, blocks);
    if (!bounds.insideDetails || (bounds.from === line.from && bounds.to === line.to)) {
      dont = true;
      return { range };
    }

    const tree = ensureSyntaxTree(state, line.to, PARSE_BUDGET_MS) ?? syntaxTree(state);
    const quoteMarkForOnLine = (quoteNode: SyntaxNode): { from: number; to: number } | null => {
      let found: { from: number; to: number } | null = null;
      const scanFrom = Math.max(bounds.from, quoteNode.from);
      const scanTo = Math.min(bounds.to, pos, quoteNode.to);
      if (scanFrom >= scanTo) return null;
      tree.iterate({
        from: scanFrom,
        to: scanTo,
        enter: (node) => {
          if (
            node.name === "QuoteMark" &&
            node.node.parent?.from === quoteNode.from &&
            node.node.parent?.to === quoteNode.to &&
            node.from >= bounds.from &&
            node.to <= bounds.to
          ) {
            if (!found || node.to > found.to) {
              found = { from: node.from, to: node.to };
            }
            return false;
          }
          return undefined;
        },
      });
      return found;
    };

    // Walk innermost → outermost so nested markup (e.g. `- > Quote` or `> - Item`)
    // continues the innermost active container while preserving enclosing contexts.
    let innermost:
      | { kind: "list"; node: SyntaxNode; mark: SyntaxNode }
      | { kind: "quote"; node: SyntaxNode; mark: { from: number; to: number } }
      | null = null;
    let sawContinuedListItem = false;
    for (let cur: SyntaxNode | null = tree.resolveInner(pos, -1); cur; cur = cur.parent) {
      if (
        cur.name === "FencedCode" ||
        cur.name === "CodeBlock" ||
        cur.name === "CMComment" ||
        cur.name === "HTMLBlock"
      ) {
        dont = true;
        return { range };
      }
      if (innermost) continue;
      if (cur.name === "ListItem") {
        const mark = cur.getChild("ListMark");
        if (mark && mark.from >= bounds.from && mark.to <= bounds.to && mark.from <= pos) {
          innermost = { kind: "list", node: cur, mark };
        } else if (cur.from < bounds.from) {
          sawContinuedListItem = true;
        }
      } else if (cur.name === "Blockquote" && !sawContinuedListItem) {
        const mark = quoteMarkForOnLine(cur);
        if (mark) {
          innermost = { kind: "quote", node: cur, mark };
        }
      }
    }

    const bodyText = state.doc.sliceString(bounds.from, bounds.to);
    const hasFoldGuard = Boolean(state.field(detailsFoldField, false));
    const needsCloseSplit = !hasFoldGuard && bounds.to < line.to;

    if (innermost?.kind === "list") {
      const listItem = innermost.node;
      const listMark = innermost.mark;
      if (taskInfoForListItem(state.doc, listItem)) {
        dont = true;
        return { range };
      }

      const listMarkText = state.doc.sliceString(listMark.from, listMark.to);
      const ord = ORDERED_MARK.exec(listMarkText);
      const isUnordered = !ord && UNORDERED_MARK.test(listMarkText);
      if (!ord && !isUnordered) {
        dont = true;
        return { range };
      }

      let prefixEnd = listMark.to;
      let spaces = 0;
      while (prefixEnd < bounds.to && spaces < 4) {
        const ch = state.doc.sliceString(prefixEnd, prefixEnd + 1);
        if (ch !== " " && ch !== "\t") break;
        prefixEnd += 1;
        spaces += 1;
      }
      const restAfterMark = state.doc.sliceString(listMark.to, bounds.to);
      if (pos < listMark.to || (restAfterMark.trim() !== "" && pos < prefixEnd)) {
        dont = true;
        return { range };
      }

      const maybeRenumber = (delta: 1 | -1, changes: ChangeSpec[]) => {
        if (!ord) return;
        const fullTree = ensureSyntaxTree(state, state.doc.length, PARSE_BUDGET_MS) ?? syntaxTree(state);
        let fullItem: SyntaxNode | null = null;
        for (let cur: SyntaxNode | null = fullTree.resolveInner(pos, -1); cur; cur = cur.parent) {
          if (cur.name === "ListItem" && cur.from === listItem.from) {
            fullItem = cur;
            break;
          }
        }
        const target = fullItem ?? listItem;
        const list = target.parent;
        const hasLaterCursorInList =
          list !== null &&
          state.selection.ranges.some(
            (other) => other.head > target.to && other.head <= list.to,
          );
        if (!hasLaterCursorInList) {
          renumberFollowingOrderedSiblings(state, target, delta, changes);
        }
      };

      if (restAfterMark.trim() === "") {
        const clearFrom = emptyTaskClearFrom(state, bounds.from, bodyText, listMark.from);
        const changes: ChangeSpec[] = [{ from: clearFrom, to: bounds.to, insert: "" }];
        maybeRenumber(-1, changes);
        return {
          changes,
          range: EditorSelection.cursor(clearFrom),
        };
      }

      const prefixBeforeMark = continuationPrefixBeforeMark(
        state,
        bounds.from,
        bodyText,
        listMark.from,
      );
      const afterMark = state.doc.sliceString(listMark.to, prefixEnd) || " ";
      const nextMark = ord ? `${Number(ord[1]) + 1}${ord[2]}` : listMarkText;
      const nextPrefix = `${prefixBeforeMark}${nextMark}${afterMark}`;
      let insertFrom = pos;
      while (
        insertFrom > prefixEnd &&
        (line.text[insertFrom - line.from - 1] === " " ||
          line.text[insertFrom - line.from - 1] === "\t")
      ) {
        insertFrom -= 1;
      }

      const insert = `${state.lineBreak}${nextPrefix}`;
      const changes: ChangeSpec[] =
        needsCloseSplit && pos === bounds.to
          ? [{ from: insertFrom, to: pos, insert: `${insert}${state.lineBreak}` }]
          : [
              { from: insertFrom, to: pos, insert },
              ...(needsCloseSplit ? [{ from: bounds.to, to: bounds.to, insert: state.lineBreak }] : []),
            ];
      maybeRenumber(1, changes);
      return {
        changes,
        range: EditorSelection.cursor(insertFrom + insert.length),
      };
    }

    if (innermost?.kind === "quote") {
      const { from: quoteMarkFrom, to: quoteMarkTo } = innermost.mark;
      const nextChar =
        quoteMarkTo < bounds.to
          ? state.doc.sliceString(quoteMarkTo, quoteMarkTo + 1)
          : "";
      const prefixEnd = nextChar === " " ? quoteMarkTo + 1 : quoteMarkTo;
      const restAfterQuote = state.doc.sliceString(quoteMarkTo, bounds.to);
      if (pos < quoteMarkTo || (restAfterQuote.trim() !== "" && pos < prefixEnd)) {
        dont = true;
        return { range };
      }
      if (restAfterQuote.trim() === "") {
        const clearFrom = emptyTaskClearFrom(state, bounds.from, bodyText, quoteMarkFrom);
        return {
          changes: [{ from: clearFrom, to: bounds.to, insert: "" }],
          range: EditorSelection.cursor(clearFrom),
        };
      }
      const prefixBeforeQuote = continuationPrefixBeforeMark(
        state,
        bounds.from,
        bodyText,
        quoteMarkFrom,
      );
      const quotePrefix = `${prefixBeforeQuote}${state.doc.sliceString(quoteMarkFrom, prefixEnd)}`;
      let insertFrom = pos;
      while (
        insertFrom > prefixEnd &&
        (line.text[insertFrom - line.from - 1] === " " ||
          line.text[insertFrom - line.from - 1] === "\t")
      ) {
        insertFrom -= 1;
      }
      const insert = `${state.lineBreak}${quotePrefix}`;
      const changes: ChangeSpec[] =
        needsCloseSplit && pos === bounds.to
          ? [{ from: insertFrom, to: pos, insert: `${insert}${state.lineBreak}` }]
          : [
              { from: insertFrom, to: pos, insert },
              ...(needsCloseSplit ? [{ from: bounds.to, to: bounds.to, insert: state.lineBreak }] : []),
            ];
      return {
        changes,
        range: EditorSelection.cursor(insertFrom + insert.length),
      };
    }

    dont = true;
    return { range };
  });

  if (dont) return false;
  view.dispatch(state.update(result, { scrollIntoView: true, userEvent: "input" }));
  return true;
};

/** Installed ahead of `markdown()` so task and inline-`<details>` list/quote
 *  Enter/Backspace take precedence over `@codemirror/lang-markdown`'s
 *  `Prec.high` bindings. */
export const taskListKeymap: Extension = Prec.high(
  keymap.of([
    {
      key: "Enter",
      run: (view) => continueOrExitTask(view) || continueOrExitDetailsMarkup(view),
    },
    { key: "Backspace", run: deleteTaskPrefixBackward },
    { mac: "Ctrl-h", run: deleteTaskPrefixBackward },
  ]),
);
