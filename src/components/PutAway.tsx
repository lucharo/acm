// What is put away from the document (#98): a drawer at the left of the page, or a part of
// the project's list when there is one.

import { useState } from "react";
import { createPortal } from "react-dom";
import { Archive, X } from "lucide-react";
import { acceptedProse } from "../lib/criticmarkup";
import type { Passage } from "../lib/putAway";
import { when } from "../lib/when";
import { headerIconButtonClass } from "./Header";

interface PassagesProps {
  passages: readonly Passage[];
  onBack: (passage: Passage, here: boolean) => void;
  onDelete: (passage: Passage) => void;
}

/** A passage as it is read: without comments, addresses and marks. A suggested cut is shown. */
const plain = (text: string) =>
  acceptedProse(text.replace(/\{--([^]*?)--\}/g, "$1")).replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1").replace(/^[ \t]*(?:#{1,6} |> ?|[-*+] )/gm, "").replace(/\*\*|__|`/g, "").replace(/[ \t]{2,}/g, " ").trim();

const words = "min-h-10 rounded px-1.5 text-[13px] text-[var(--muted)] hover:bg-[var(--line)] hover:text-[var(--ink)] pointer-fine:min-h-7";

function Item({ passage, onBack, onDelete }: { passage: Passage } & Omit<PassagesProps, "passages">) {
  const [open, setOpen] = useState(false);
  return (
    <li className="border-t border-[var(--line)] py-3 first:border-t-0 first:pt-1">
      <button type="button" aria-expanded={open} title={open ? "Show less" : "Show all of it"} onClick={() => setOpen(!open)} className="block w-full text-left">
        <span className={`whitespace-pre-wrap text-[14px] leading-relaxed [overflow-wrap:anywhere] ${open ? "block" : "line-clamp-4"}`}>{plain(passage.text)}</span>
      </button>
      <p className="mt-1 text-[12px] text-[var(--muted)]">
        {passage.under ? `From “${passage.under}”` : "From the start"} · {when(passage.at)}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-1">
        <button
          type="button"
          onClick={() => onBack(passage, false)}
          className="min-h-10 rounded-md border border-[var(--line-strong)] bg-[var(--panel)] px-2.5 text-[13px] font-medium text-[var(--ink)] hover:bg-[var(--line)] pointer-fine:min-h-7"
        >
          Put back
        </button>
        <button type="button" onClick={() => onBack(passage, true)} className={words}>At the cursor</button>
        <button type="button" onClick={() => onDelete(passage)} className={words}>Delete</button>
      </div>
    </li>
  );
}

function Passages({ passages, ...actions }: PassagesProps) {
  if (passages.length === 0) {
    return <p className="text-[13px] leading-relaxed text-[var(--muted)]">Select a passage and choose Put away. It leaves the page and waits here, comments and all.</p>;
  }
  return <ul>{passages.map((passage) => <Item key={passage.id} passage={passage} {...actions} />)}</ul>;
}

/** The button in the header, with how many there are. */
export function PutAwayButton({ count, open, onToggle }: { count: number; open: boolean; onToggle: () => void }) {
  const label = open ? "Hide what is put away" : `Show what is put away (${count})`;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={open}
      aria-label={label}
      title={label}
      className={`${headerIconButtonClass} w-auto gap-1 px-1.5 text-[12px] tabular-nums lg:w-auto ${open ? "bg-[var(--line)] text-[var(--ink)]" : ""}`}
    >
      <Archive size={17} strokeWidth={1.7} aria-hidden="true" />
      {count}
    </button>
  );
}

/** In a project, a part of its list; it is there only while there is something in it. */
export function PutAwayInList({ place, ...props }: PassagesProps & { place: HTMLElement }) {
  if (props.passages.length === 0) return null;
  return createPortal(
    <section aria-label="Put away" className="mt-6 px-2">
      <h2 className="pb-1 text-[13px] font-semibold">Put away</h2>
      <Passages {...props} />
    </section>,
    place,
  );
}

/** Beside the page; over it where there is no room for both. */
export function PutAwayDrawer({ onClose, ...props }: PassagesProps & { onClose: () => void }) {
  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/20 min-[1100px]:hidden" onClick={onClose} />
      <aside
        aria-label="Put away"
        onKeyDown={(event) => event.key === "Escape" && onClose()}
        className="flex h-full w-72 max-w-[85vw] shrink-0 flex-col border-r border-[var(--line)] bg-[var(--bg)] text-[var(--ink)] max-[1099px]:fixed max-[1099px]:inset-y-0 max-[1099px]:left-0 max-[1099px]:z-50 max-[1099px]:shadow-xl print:hidden"
      >
        <div className="flex shrink-0 items-center justify-between py-2 pl-5 pr-3">
          <h2 className="text-[15px] font-semibold">Put away</h2>
          <button type="button" onClick={onClose} aria-label="Close" title="Close" className={headerIconButtonClass}>
            <X size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-16">
          <Passages {...props} />
        </div>
      </aside>
    </>
  );
}
