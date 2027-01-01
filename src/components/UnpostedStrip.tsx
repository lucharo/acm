// Words typed in a comment box whose comment has gone (an agent resolved it, a reload
// closed a new comment). They are shown where the person can take them, until they
// say they are done with them.
import { wasNewComment } from "../lib/unposted";
import type { Unposted } from "../lib/unposted";

export function unpostedTitle(words: Unposted): string {
  const about = words.quote ? ` “${words.quote}”` : "";
  if (wasNewComment(words)) return `Not posted: a new comment${about}`;
  return `Not posted, because its comment changed or has gone:${about}`;
}

export default function UnpostedStrip({
  unposted,
  onDiscard,
}: {
  unposted: readonly Unposted[];
  onDiscard: (key: string) => void;
}) {
  if (unposted.length === 0) return null;
  return (
    <section aria-label="Words not posted" className="max-h-[40vh] shrink-0 overflow-y-auto border-b border-[var(--line-strong)] bg-[var(--panel)] px-3 py-2">
      {unposted.map((words) => (
        <div key={words.key} className="mx-auto flex max-w-3xl flex-col gap-1.5 py-1">
          <p className="text-[12px] font-medium leading-snug text-[var(--ink)] [overflow-wrap:anywhere]">{unpostedTitle(words)}</p>
          <div className="flex items-start gap-2">
            <textarea
              readOnly
              rows={1}
              value={words.text}
              aria-label="Your words"
              onFocus={(event) => event.currentTarget.select()}
              className="block max-h-32 min-w-0 flex-1 resize-none overflow-y-auto rounded-md border border-[var(--line-strong)] bg-[var(--bg)] px-2 py-1.5 text-base leading-relaxed text-[var(--ink)] outline-none [field-sizing:content] focus:border-[var(--accent)] lg:text-[13px]"
            />
            <button
              type="button"
              onClick={() => onDiscard(words.key)}
              className="min-h-9 shrink-0 rounded-md border border-[var(--line-strong)] px-3 text-[13px] font-medium text-[var(--ink)] hover:bg-[var(--line)]"
            >
              Discard
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
