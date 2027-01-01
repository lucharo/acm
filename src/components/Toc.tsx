// The table of contents (#135): a bar for each heading, always at the left of the page,
// that opens into the whole list when the pointer is on it. Without room beside the page
// the bars stay away, and the header's button opens the same list. App extracts the
// headings (with document offsets) and owns the jump.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { EditorView } from "@codemirror/view";
import { headingAt, railHeadings, type Heading } from "../lib/headings";

/** The bars at their widest, with the space around them. */
const RAIL_WIDTH = 76;
/** How far below the top of the window a heading counts as the one being read. */
const READING_LINE = 60;
const BAR_PITCH = 15;
const LEAST_PITCH = 6;

/** The position in the text that is `height` down the document. A proposed section is drawn
 *  as one card, which hides where its headings are: those are looked for in the card. */
function readingAt(view: EditorView, headings: readonly Heading[], height: number): number {
  const block = view.lineBlockAtHeight(height);
  const within = headings.filter((heading) => heading.from > block.from && heading.from <= block.to);
  if (within.length < 1) return block.from;
  const y = view.documentTop + height;
  const card = [...view.contentDOM.querySelectorAll(".cm-crit-block-content")].find((el) => {
    const { top, bottom } = el.getBoundingClientRect();
    return top <= y && y < bottom;
  });
  let drawn = [...(card?.querySelectorAll("h1, h2, h3, h4, h5, h6") ?? [])];
  // A heading underlined with === or --- is drawn and not listed: it is no step in the list.
  if (drawn.length !== within.length) {
    let next = 0;
    drawn = drawn.filter((el) => next < within.length && reads(within[next].text, el.textContent ?? "") && ++next);
  }
  const passed = drawn.filter((el) => el.getBoundingClientRect().top <= y);
  return within[Math.min(passed.length, within.length) - 1]?.from ?? block.from;
}

/** Whether a heading's Markdown is drawn as `drawn`: the same letters, with only marks and
 *  addresses between them. */
function reads(markdown: string, drawn: string): boolean {
  let at = 0;
  for (const letter of drawn.replace(/[^\p{L}\p{N}]/gu, "")) {
    at = markdown.indexOf(letter, at) + 1;
    if (at === 0) return false;
  }
  return true;
}

/** The heading of the section on screen. */
function useActiveHeading(view: EditorView | null, headings: readonly Heading[]): number | null {
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => {
    if (!view) return;
    const el = view.scrollDOM;
    // With the editor's own measuring, so that a key press never waits on a layout.
    const request = {
      key: headings,
      read: () => {
        // The last sections may be too short to ever reach the top of the window.
        const atEnd = el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
        const line = el.getBoundingClientRect().top - view.documentTop + READING_LINE;
        return headingAt(headings, atEnd ? Infinity : readingAt(view, headings, line));
      },
      write: setActive,
    };
    const update = () => view.requestMeasure(request);
    const observer = new ResizeObserver(update); // also once now
    observer.observe(el);
    observer.observe(view.contentDOM); // text that wraps anew moves the headings
    el.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", update);
    };
  }, [view, headings]);

  return active;
}

interface TocProps {
  view: EditorView | null;
  headings: Heading[];
  /** Opened by the header's button: it stays until that button or Escape closes it. */
  pinned: boolean;
  onClose: () => void;
  onJump: (from: number) => void;
}

export default function Toc({ view, headings, pinned, onClose, onJump }: TocProps) {
  const active = useActiveHeading(view, headings);
  // The empty column at the left of the page: whether the bars fit in it, and its height.
  const column = useRef<HTMLDivElement>(null);
  const [{ room, height }, setColumn] = useState({ room: false, height: 0 });
  useEffect(() => {
    const el = column.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      const next = { room: el.clientWidth >= RAIL_WIDTH, height: Math.max(0, el.clientHeight - 32) };
      setColumn((now) => (now.room === next.room && now.height === next.height ? now : next));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLButtonElement>(null);
  const giveBack = useRef(false); // the list had the focus when it closed
  const open = pinned || hovered || pressed;

  const rows = () => [...(list.current?.querySelectorAll<HTMLButtonElement>("button[data-heading]") ?? [])];
  // It opens at the section being read; opened by a press, with that one in focus.
  useLayoutEffect(() => {
    if (!open) {
      if (giveBack.current) (rail.current ?? document.querySelector<HTMLElement>("[data-toc-toggle]"))?.focus();
      giveBack.current = false;
      return;
    }
    const all = rows();
    const row = all.find((button) => button.getAttribute("aria-current")) ?? all[0];
    row?.scrollIntoView({ block: "nearest" });
    if (pressed) row?.focus({ preventScroll: true });
  }, [open, pressed]);

  // A tap elsewhere closes it: on a touch screen nothing loses focus or hover then.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!pressed) return;
    const away = (event: PointerEvent) => {
      if (!nav.current?.contains(event.target as Node)) setPressed(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [pressed]);

  const shown = open || (room && headings.length > 1);

  const close = () => {
    setHovered(false);
    setPressed(false);
    if (pinned) onClose();
  };
  // Escape closes it wherever the cursor is, except in a box of its own (a reply, the settings).
  useEffect(() => {
    if (!open) return;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      const at = event.target as HTMLElement | null;
      if (event.key !== "Escape" || event.defaultPrevented || at?.closest("input, textarea, select, [role=dialog]")) return;
      if (document.querySelector("[role=menu], [aria-modal=true], [data-over-page]")) return; // that is on top, and closes first
      event.preventDefault(); // this press closes the list, and nothing behind it
      giveBack.current = nav.current?.contains(at) ?? false;
      close();
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  });
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return; // with Alt it steps through the review
    event.preventDefault();
    const all = rows();
    const at = all.indexOf(document.activeElement as HTMLButtonElement) + step;
    all[Math.max(0, Math.min(all.length - 1, at))]?.focus();
  };

  const least = headings.reduce((min, h) => Math.min(min, h.level), 6);
  const depth = (h: Heading) => Math.min(h.level - least, 3);
  const bars = railHeadings(headings, Math.floor(height / LEAST_PITCH));
  const pitch = Math.min(BAR_PITCH, height / bars.length);
  const activeBar = headingAt(bars, active ?? -1);

  return (
    <div ref={column} className="pointer-events-none relative z-30 col-start-1 min-w-0">
      {shown ? (
        <nav
          ref={nav}
          aria-label="Table of contents"
          data-toc // a click in it is none on the page, which lets go of the open card
          className="pointer-events-auto absolute left-0 top-4"
          onPointerEnter={(event) => event.pointerType === "mouse" && setHovered(true)}
          onPointerLeave={() => {
            if (!pinned && !pressed) giveBack.current = nav.current?.contains(document.activeElement) ?? false;
            setHovered(false);
          }}
          onKeyDown={onKeyDown}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setPressed(false);
          }}
        >
          {open ? (
            <div
              ref={list}
              className="ml-3 w-[400px] max-w-[calc(100vw-1.5rem-var(--side,0px))] overflow-y-auto rounded-xl border border-[var(--line)] bg-[var(--panel)] py-2 shadow-2xl"
              style={{ maxHeight: height }}
            >
              {headings.length === 0 ? <p className="px-4 py-2 text-[15px] text-[var(--muted)]">No headings yet.</p> : null}
              <ul>
                {headings.map((h) => {
                  const on = h.from === active;
                  return (
                    <li key={h.from}>
                      <button
                        type="button"
                        data-heading
                        aria-current={on || undefined}
                        onClick={() => {
                          onJump(h.from);
                          // Where the list covers the text, or no pointer can leave it, it goes away.
                          const beside = list.current!.offsetLeft + list.current!.offsetWidth <= column.current!.clientWidth;
                          if (beside && window.matchMedia("(hover: hover)").matches) return;
                          giveBack.current = nav.current?.contains(document.activeElement) ?? false;
                          close();
                        }}
                        className={`flex w-full gap-3 py-[7px] pr-5 text-left leading-snug text-[var(--ink)] hover:bg-[var(--bg)] ${on ? "font-semibold" : ""}`}
                        style={{ paddingLeft: 12 + depth(h) * 20, fontSize: [17, 16, 15, 15][depth(h)] }}
                      >
                        <span
                          aria-hidden="true"
                          className={`w-1 shrink-0 self-stretch rounded-full ${on ? "bg-[var(--ink)]" : ""}`}
                        />
                        <span className="min-w-0 break-words">
                          {h.text}
                          {h.added ? <span className="ml-2 text-[13px] font-normal italic text-[var(--muted)]">new</span> : null}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : (
            <button
              ref={rail}
              type="button"
              aria-label="Open the table of contents"
              aria-expanded={false}
              onClick={() => setPressed(true)}
              className="block rounded pl-4 pr-3 text-left"
              style={{ width: RAIL_WIDTH }}
            >
              {bars.map((h) => {
                const on = h.from === activeBar;
                return (
                  <span key={h.from} aria-hidden="true" className="flex items-center" style={{ height: pitch, paddingLeft: depth(h) * 9 }}>
                    <span
                      className={`block rounded-full ${on ? "bg-[var(--ink)]" : "bg-[var(--muted)]"}`}
                      style={{ width: (on ? 28 : 22) - depth(h) * 3, height: on ? 4 : 2 }}
                    />
                  </span>
                );
              })}
            </button>
          )}
        </nav>
      ) : null}
    </div>
  );
}
