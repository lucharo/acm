// The comments that are no longer in the document (#108): what each was about, what was
// said, and a way to put it back. Beside the open ones in the comment column, or in the
// sheet on a phone. Purely presentational: App does the putting back.

import { useLayoutEffect, useRef, useState } from "react";
import { suggestionReplacement } from "../lib/criticmarkup";
import { noteText } from "../lib/commentGroups";
import { canPutBack, DONE, searchPastThreads, textIsGone, type PastThreadEvent } from "../lib/pastThreads";
import { when } from "../lib/when";
import { authorColor } from "./authorColor";
import { CommentText } from "./Mentions";

const AT_ONCE = 50;
interface ResolvedListProps {
  past: readonly PastThreadEvent[];
  content: string;
  /** The person at this page: what they did themselves needs no name. */
  author: string;
  onPutBack: (item: PastThreadEvent) => void;
  mobile?: boolean;
}

export default function ResolvedList({ past, content, author, onPutBack, mobile = false }: ResolvedListProps) {
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(AT_ONCE);
  const found = new Set(searchPastThreads(past.map(({ thread }) => thread), [query]));
  const hits = past.filter(({ thread }) => found.has(thread));
  return (
    <div className="px-3 pb-6">
      <input
        type="search"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setShown(AT_ONCE);
        }}
        placeholder="Search resolved comments"
        aria-label="Search resolved comments"
        className="w-full rounded-md border border-[var(--line-strong)] bg-[var(--panel)] px-2.5 py-1.5 text-[16px] text-[var(--ink)] outline-none focus:border-[var(--accent)] pointer-fine:text-[13px]"
      />
      {hits.length === 0 ? <p className="mt-4 text-[13px] text-[var(--muted)]">{past.length ? "Nothing matches." : "Nothing resolved yet."}</p> : null}
      <ul>
        {hits.slice(0, shown).map((item) => (
          <Entry key={item.thread.id} item={item} content={content} author={author} onPutBack={onPutBack} mobile={mobile} />
        ))}
      </ul>
      {hits.length > shown ? (
        <button type="button" onClick={() => setShown(shown + AT_ONCE)} className={`${quiet} ${mobile ? "min-h-11" : ""}`}>
          Show older
        </button>
      ) : null}
    </div>
  );
}

const quiet = "rounded-md border border-[var(--line-strong)] bg-[var(--panel)] px-2.5 py-1 text-[12px] font-medium text-[var(--ink)] hover:bg-[var(--line)]";
const words = "px-1 py-1 text-[12px] text-[var(--muted)] hover:text-[var(--ink)]";

function Entry({ item, content, author, onPutBack, mobile }: { item: PastThreadEvent } & Pick<ResolvedListProps, "content" | "author" | "onPutBack" | "mobile">) {
  const { thread, event } = item;
  const [all, setAll] = useState(false);
  const [going, setGoing] = useState(false); // put back: the list drops it a moment later
  const gone = textIsGone(content, event);
  const more = thread.comments.length - 1;
  // Whether the first comment runs past the lines shown, as the page drew it.
  const first = useRef<HTMLParagraphElement>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const text = first.current;
    if (!text || all) return;
    const look = () => setCut(text.scrollHeight > text.clientHeight + 1);
    look();
    const watch = new ResizeObserver(look);
    watch.observe(text);
    return () => watch.disconnect();
  }, [all]);
  const long = more > 0 || cut;
  const done = DONE[thread.action];
  const tap = mobile ? "min-h-11 px-4 text-[14px]" : "";
  const size = mobile ? "text-[15px]" : "text-[13px]";
  return (
    <li className="border-t border-[var(--line)] py-3.5 first:border-t-0">
      {thread.about.trim() ? (
        <p className={`line-clamp-3 border-l-2 border-[var(--line-strong)] pl-2.5 ${size} leading-snug text-[var(--muted)] [overflow-wrap:anywhere] ${gone ? "border-dashed" : ""}`}>
          {thread.about}
        </p>
      ) : null}
      {thread.comments.slice(0, all ? undefined : 1).map((comment, i) => {
        const proposed = suggestionReplacement(comment.body);
        return (
          <p key={i} ref={i === 0 ? first : undefined} className={`mt-1.5 whitespace-pre-wrap ${size} leading-relaxed text-[var(--ink)] [overflow-wrap:anywhere] ${all ? "" : "line-clamp-5"}`}>
            <span className="font-semibold" style={{ color: authorColor(comment.author) }}>{comment.author ?? "anonymous"}</span>{" "}
            {proposed === null ? <CommentText body={noteText(comment.body)} /> : proposed.trim() ? `suggested “${proposed}”` : "suggested a cut"}
          </p>
        );
      })}
      <p className="mt-1.5 text-[12px] text-[var(--muted)]">
        {done.charAt(0).toUpperCase() + done.slice(1)}
        {thread.by === author ? "" : ` by ${thread.by}`} · {when(thread.time)}
        {gone ? " · its text is no longer in the document" : ""}
      </p>
      <div className="mt-2 flex items-center gap-2">
        {canPutBack(event) ? (
          <button
            type="button"
            disabled={going}
            onClick={() => {
              setGoing(true);
              onPutBack(item);
            }}
            className={`${quiet} ${tap}`}
          >
            Put back
          </button>
        ) : null}
        {long ? (
          <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className={`${words} ${mobile ? "min-h-11 text-[14px]" : ""}`}>
            {all ? "Show less" : more > 0 ? `${more} more` : "Show all"}
          </button>
        ) : null}
      </div>
    </li>
  );
}

/** The two lists of the comment column. The open ones are counted beside it already. */
export function ReviewTabs({ tab, open, resolved, onTab }: { tab: "open" | "resolved"; open: number; resolved: number; onTab: (tab: "open" | "resolved") => void }) {
  return (
    <div role="tablist" aria-label="Comments" className="flex h-11 shrink-0 items-center gap-1 pl-3">
      {([["open", tab === "open" ? "Open" : `Open ${open}`], ["resolved", `Resolved ${resolved}`]] as const).map(([key, label]) => (
        <button
          key={key}
          type="button"
          role="tab"
          aria-selected={tab === key}
          onClick={() => onTab(key)}
          className={`rounded-md px-2.5 py-1 text-[13px] tabular-nums ${tab === key ? "bg-[var(--panel)] font-semibold text-[var(--ink)] shadow-sm ring-1 ring-[var(--line-strong)]" : "text-[var(--muted)] hover:text-[var(--ink)]"}`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** The list on a phone, in the place of the comment sheet. */
export function ResolvedSheet({ onClose, ...list }: Omit<ResolvedListProps, "mobile"> & { onClose: () => void }) {
  return (
    <div role="dialog" aria-label="Resolved comments" className="fixed inset-x-0 bottom-0 z-40">
      <div className="flex max-h-[75vh] flex-col rounded-t-2xl border-t border-[var(--line)] bg-[var(--panel)] shadow-[0_-8px_30px_rgba(0,0,0,0.18)]">
        <div className="flex items-center px-4 pt-1">
          <h2 className="text-[15px] font-semibold text-[var(--ink)]">Resolved {list.past.length}</h2>
          <button type="button" onClick={onClose} aria-label="Close resolved comments" className="ml-auto flex h-11 w-11 items-center justify-center rounded-full text-[var(--muted)] hover:bg-[var(--line)]">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-1">
          <ResolvedList {...list} mobile />
        </div>
      </div>
    </div>
  );
}
