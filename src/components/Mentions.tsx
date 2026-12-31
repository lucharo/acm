// ── @names in the comment boxes and in comment text (#99) ─────────────────────
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ComponentProps, KeyboardEvent as ReactKeyboardEvent } from "react";

import { commentSegments } from "../lib/commentLinks";
import { mentionAt, mentionSegments, type MentionPerson } from "../lib/mentions";
import { authorColor } from "./authorColor";

/** `people` is who the list offers; `names` is every name drawn as one in a
 *  comment, the reader's own included. */
export const MentionContext = createContext<{ people: MentionPerson[]; names: string[] }>({
  people: [],
  names: [],
});

/** What a key does while the list is open; null leaves it to the box. Enter with a
 *  modifier still posts, and Shift-Enter is still a new line. */
export function mentionKeyAction(event: {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}): "next" | "previous" | "pick" | "close" | null {
  if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return null;
  if (event.key === "ArrowDown") return "next";
  if (event.key === "ArrowUp") return "previous";
  if (event.key === "Enter" || event.key === "Tab") return "pick";
  if (event.key === "Escape") return "close";
  return null;
}

/** The part of the window an element can be seen in: what its scrolling and clipping
 *  ancestors leave. */
function clipOf(el: HTMLElement): { top: number; bottom: number } {
  let top = 0;
  let bottom = window.innerHeight;
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (getComputedStyle(node).overflowY === "visible") continue;
    const rect = node.getBoundingClientRect();
    top = Math.max(top, rect.top);
    bottom = Math.min(bottom, rect.bottom);
  }
  return { top, bottom };
}

interface MentionTextareaProps extends Omit<ComponentProps<"textarea">, "value" | "onChange"> {
  value: string;
  onText: (value: string) => void;
  /** Off for a box that holds replacement text for the document, not a comment. */
  mentions?: boolean;
  /** Bottom-sheet layout: the list sits above the box, clear of the keyboard, and
   *  its rows are finger-sized. */
  mobile?: boolean;
}

/** A comment box whose `@` lists the document's people. */
export default function MentionTextarea({
  value,
  onText,
  mentions = true,
  mobile = false,
  onKeyDown,
  onSelect,
  onBlur,
  ref,
  ...rest
}: MentionTextareaProps) {
  const { people } = useContext(MentionContext);
  const box = useRef<HTMLTextAreaElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const listId = useId();
  // null while the box has no single caret: not focused, or text is selected.
  const [caret, setCaret] = useState<number | null>(null);
  // The `@` whose list was closed or picked from; another `@` opens a new one.
  const [closedAt, setClosedAt] = useState<number | null>(null);
  const [index, setIndex] = useState(0);

  const found = mentions && caret !== null ? mentionAt(value, caret, people) : null;
  const query = found && found.from !== closedAt ? found : null;
  const open = query !== null;
  const active = query ? Math.min(index, query.matches.length - 1) : 0;

  // Forget a closed `@` once it is deleted, so typing it again lists again.
  useEffect(() => {
    if (closedAt !== null && value[closedAt] !== "@") setClosedAt(null);
  }, [closedAt, value]);
  useEffect(() => setIndex(0), [query?.from, query?.to]);
  // Keep the chosen row in view by scrolling the list alone, never the page.
  useLayoutEffect(() => {
    const list = listRef.current;
    const row = list?.children[active] as HTMLElement | undefined;
    if (!list || !row) return;
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
    const below = row.offsetTop + row.offsetHeight - list.clientHeight;
    if (below > list.scrollTop) list.scrollTop = below;
  }, [open, active]);
  // The list opens under the box, or over it when the rail ends too soon below.
  const [above, setAbove] = useState(false);
  const rows = query?.matches.length ?? 0;
  useLayoutEffect(() => {
    if (!rows || mobile || !box.current || !listRef.current) return;
    const edge = clipOf(box.current);
    const at = box.current.getBoundingClientRect();
    const room = edge.bottom - at.bottom;
    setAbove(listRef.current.offsetHeight + 4 > room && at.top - edge.top > room);
  }, [rows, mobile]);

  // The selection as it was before an edit, to tell what the edit replaced.
  const range = useRef({ start: 0, end: 0 });
  const readCaret = (el: HTMLTextAreaElement) => {
    range.current = { start: el.selectionStart, end: el.selectionEnd };
    setCaret(el.selectionStart === el.selectionEnd ? el.selectionStart : null);
  };
  /** A closed `@` follows text typed before it, and is forgotten when typed over. */
  const keepClosed = (grown: number) => {
    const { start, end } = range.current;
    setClosedAt((at) => {
      if (at === null || start > at) return at;
      return end > at ? null : at + grown;
    });
  };

  const pick = (person: MentionPerson) => {
    const el = box.current;
    if (!el || !query) return;
    const text = `@${person.name}${/\s/.test(value[query.to] ?? "") ? "" : " "}`;
    el.focus();
    el.setSelectionRange(query.from, query.to);
    // Typed in, not set from here: it reaches onChange below, the caret lands after
    // the name, and Cmd/Ctrl+Z in the box takes it back.
    document.execCommand("insertText", false, text);
    setClosedAt(query.from);
  };

  const handleKey = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const action = query && !event.nativeEvent.isComposing ? mentionKeyAction(event) : null;
    if (!query || !action) return onKeyDown?.(event);
    event.preventDefault();
    event.stopPropagation();
    if (action === "close") setClosedAt(query.from);
    else if (action === "pick") pick(query.matches[active]);
    else setIndex((active + (action === "next" ? 1 : -1) + query.matches.length) % query.matches.length);
  };

  const list = query ? (
    <ul
      ref={listRef}
      id={listId}
      role="listbox"
      aria-label="People in this document"
      className={[
        "overflow-y-auto rounded-lg border border-[var(--line-strong)] bg-[var(--panel)] py-1 text-left text-[var(--ink)]",
        mobile ? "mb-2 max-h-48 text-base" : `absolute inset-x-0 z-20 max-h-48 text-[13px] shadow-lg ${above ? "bottom-full mb-1" : "top-full mt-1"}`,
      ].join(" ")}
    >
      {query.matches.map((person, i) => (
        <li
          key={person.name}
          id={`${listId}-${i}`}
          role="option"
          aria-selected={i === active}
          onMouseMove={() => setIndex(i)}
          onMouseDown={(e) => e.preventDefault() /* keep the caret in the box */}
          onClick={(e) => {
            e.stopPropagation();
            pick(person);
          }}
          className={`flex cursor-pointer items-center gap-2 px-2.5 ${mobile ? "min-h-11" : "py-1"} ${i === active ? "bg-[var(--line)]" : ""}`}
        >
          <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full" style={{ background: authorColor(person.name) }} />
          <span className="min-w-0 truncate font-medium">{person.name}</span>
          {person.listening ? <span className="ml-auto shrink-0 text-[11px] text-[var(--muted)]">listening</span> : null}
        </li>
      ))}
    </ul>
  ) : null;

  return (
    <div className="relative">
      {mobile ? list : null}
      <textarea
        {...rest}
        ref={(el) => {
          box.current = el;
          if (typeof ref === "function") ref(el);
          else if (ref) ref.current = el;
        }}
        value={value}
        onChange={(event) => {
          keepClosed(event.target.value.length - value.length);
          readCaret(event.target);
          onText(event.target.value);
        }}
        onSelect={(event) => {
          readCaret(event.currentTarget);
          onSelect?.(event);
        }}
        onBlur={(event) => {
          setCaret(null);
          onBlur?.(event);
        }}
        onKeyDown={handleKey}
        aria-autocomplete={mentions ? "list" : undefined}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${active}` : undefined}
      />
      {mobile ? null : list}
    </div>
  );
}

/** A plain comment body with its URLs and `[text](url)` links made clickable (#68)
 *  and the names of the document's people standing out. Links open in a new tab and
 *  never activate the card underneath. */
export function CommentText({ body }: { body: string }) {
  const { names } = useContext(MentionContext);
  return (
    <>
      {commentSegments(body).map((segment, index) =>
        segment.kind === "text" ? (
          mentionSegments(segment.text, names).map((part, i) =>
            part.name === null ? (
              part.text
            ) : (
              <span
                key={`${index}-${i}`}
                data-mention={part.name}
                className="rounded px-0.5 font-semibold"
                style={{
                  color: authorColor(part.name),
                  background: `color-mix(in srgb, ${authorColor(part.name)} 14%, transparent)`,
                }}
              >
                {part.text}
              </span>
            ),
          )
        ) : (
          <a
            key={index}
            href={segment.href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            title={segment.href}
            className="text-[var(--accent)] underline decoration-[var(--line-strong)] underline-offset-2 hover:decoration-current"
          >
            {segment.text}
          </a>
        ),
      )}
    </>
  );
}
