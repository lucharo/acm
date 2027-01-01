// ── Guided review (#96) ───────────────────────────────────────────────────────
// Going through an agent's items one at a time, in its order. The item opens in the page
// under its own paragraph, so the person can write right there; the margin cards step aside
// meanwhile. It starts only when the person starts it, and can be left at any point.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { EditorView } from "@codemirror/view";
import { closeGuidedPlace, keepGuidedPlace, openGuidedPlace } from "../editor/guidedPlace";
import { groupTitle, noteGroupId, noteText } from "../lib/commentGroups";
import { suggestionGroupId, suggestionReplacement } from "../lib/criticmarkup";
import { besideStop, type GuideStop } from "../lib/guide";
import { cardHasDraft, useOpenDraft } from "../lib/openDrafts";
import type { CommentToken } from "../lib/types";
import { cardWords, dropUnposted, groupReplyKey, readUnposted, unpostedFor, useKeepUnposted } from "../lib/unposted";
import { handleCommentKey, mayDiscardDraft } from "./commentKeys";
import MentionTextarea, { CommentText } from "./Mentions";

const solid = "h-8 rounded-md bg-[var(--accent)] px-3 text-[13px] font-medium text-[var(--panel)] pointer-coarse:h-10";
const quiet = "h-8 rounded-md border border-[var(--line-strong)] bg-[var(--panel)] px-3 text-[13px] text-[var(--ink)] hover:bg-[var(--line)] pointer-coarse:h-10";
const bare = "h-8 rounded-md px-2 text-[13px] text-[var(--muted)] hover:bg-[var(--line)] hover:text-[var(--ink)] pointer-coarse:h-10";
const icon = "flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--muted)] hover:bg-[var(--line)] disabled:opacity-30 pointer-coarse:h-10 pointer-coarse:w-10";
const raised = "rounded-[10px] bg-[var(--panel)] font-sans text-[var(--ink)] shadow-[0_0_0_1px_var(--line-strong),0_6px_18px_rgba(0,0,0,0.08)]";

export const stepCount = (n: number) => `${n} item${n === 1 ? "" : "s"}`;

/** What the item in front of the person asks of them, for the buttons it gets. */
export function stopKind(stop: GuideStop, applicable: ReadonlySet<string>): "edit" | "comment" {
  // A group is decided as one: with an edit that can't be applied, none is (#104).
  const edits = stop.step.group ? stop.cards.flatMap((card) => card.comments.filter((c) => stop.ids.includes(c.id) && suggestionReplacement(c.body) !== null)) : [];
  if (edits.some((c) => !applicable.has(c.id))) return "comment";
  const edit = stop.cards.some(
    (card) => (card.kind === "suggestion" && stop.ids.includes(card.suggestion.id)) ||
      card.comments.some((c) => stop.ids.includes(c.id) && applicable.has(c.id)),
  );
  return edit ? "edit" : "comment";
}

export interface GuidedItemProps {
  view: EditorView;
  stops: readonly GuideStop[];
  at: number;
  kind: "edit" | "comment";
  onGo: (at: number) => void;
  onLeave: () => void;
  onSkip: () => void;
  onApply: () => void;
  onReject: () => void;
  onDone: () => void;
  onReply: (text: string) => void;
  /** False when a reply is begun in the item's own card: that one is shown instead. */
  onBegin: () => boolean;
  /** What is typed is kept for this document until it is posted, as in the item's own card. */
  documentPath: string;
  spotOfToken?: (tokenId: string) => string | null;
  /** Whether there is an unsent reply, which another guide must not take away. */
  onWriting: (writing: boolean) => void;
}

/** The item the person is on, in the page. */
export function GuidedItem(props: GuidedItemProps) {
  const { view, stops, at, onLeave } = props;
  const [box] = useState(() => {
    const el = document.createElement("div");
    el.className = "acm-guided-box";
    el.contentEditable = "false";
    return el;
  });
  const [writing, setWriting] = useState(false);
  const shown = stops[at].cards.length > 0 || writing;
  const from = useRef(0);
  from.current = stops[at].cards[0]?.from ?? from.current;
  useEffect(() => {
    if (!shown) return;
    openGuidedPlace(view, from.current, box);
    // The box is moved, not made again, so the focus it had is lost: give it back.
    box.querySelector<HTMLElement>("[data-guided-item]")?.focus({ preventScroll: true });
  }, [view, at, shown, box]);
  useEffect(() => {
    if (stops[at].cards.length > 0) keepGuidedPlace(view, from.current);
  }, [view, stops, at]);
  useEffect(() => () => closeGuidedPlace(view), [view]);
  const { onWriting } = props;
  const tell = useCallback((now: boolean) => {
    setWriting(now);
    onWriting(now);
  }, [onWriting]);
  return shown ? createPortal(<ItemCard key={at} {...props} page={view.contentDOM} onLeave={onLeave} onWriting={tell} />, box) : null;
}

export function ItemCard({ stops, at, kind, onGo, onLeave, onSkip, onApply, onReject, onDone, onReply, onBegin, onWriting, page, documentPath, spotOfToken = () => null }: Omit<GuidedItemProps, "view"> & { page?: HTMLElement }) {
  const stop = stops[at];
  const { step } = stop;
  const replyKey = step.group ? groupReplyKey(step.group) : (stop.cards[0]?.id ?? null);
  // (not while the card's own box is open with words in it: those are that box's)
  const [own, setOwn] = useState(() => replyKey !== null && cardHasDraft(replyKey));
  const [draft, setDraft] = useState<string | null>(() => {
    const kept = replyKey && !own ? unpostedFor(documentPath, replyKey) : null;
    return kept?.mode === "reply" ? kept.text : null; // (a suggested edit goes on in the card)
  });
  useKeepUnposted(
    documentPath,
    replyKey && !own && stop.cards.length > 0
      ? { key: replyKey, text: draft ?? "", mode: "reply", quote: step.group ? groupTitle(step.group) : cardWords(stop.cards[0]), spot: spotOfToken(replyKey) }
      : null,
  );
  const begin = () => {
    if (!onBegin()) return;
    setOwn(false);
    setDraft((replyKey && unpostedFor(documentPath, replyKey)?.text) ?? "");
  };
  const lastKey = useRef(replyKey);
  if (replyKey) lastKey.current = replyKey;
  const letGo = () => {
    if (draft === null || own) return;
    if (!settled && replyKey) dropUnposted(documentPath, replyKey);
    // (with its comment gone, what was typed is kept apart, under another key)
    const mine = (key: string) => key === lastKey.current || key.endsWith(`:${lastKey.current}`);
    if (settled) for (const { key, text } of readUnposted(documentPath)) if (mine(key) && text === draft) dropUnposted(documentPath, key);
  };
  const back = besideStop(stops, at, -1);
  const on = besideStop(stops, at, 1);
  const many = stop.ids.length > 1;
  const settled = stop.state === "settled"; // while a reply was being written

  const writing = !!draft?.trim();
  useEffect(() => {
    onWriting(writing);
  }, [writing, onWriting]);
  useEffect(() => () => onWriting(false), [onWriting]);

  const post = () => {
    if (settled) return;
    if (draft?.trim()) {
      letGo();
      onReply(draft.trim());
    }
    setDraft(null);
  };
  const close = () => {
    if (mayDiscardDraft(draft ?? "", (message) => window.confirm(message))) {
      letGo();
      setDraft(null);
    }
  };
  const leaving = (go: () => void) => () => {
    if (mayDiscardDraft(draft ?? "", (message) => window.confirm(message))) {
      letGo();
      go();
    }
  };
  useOpenDraft(() => {
    if (writing) post();
    return !writing || !settled;
  });

  // Escape leaves from the text too, unless something there had a use for it.
  const leave = useRef(() => {});
  leave.current = leaving(onLeave);
  useEffect(() => {
    const onEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || !page?.contains(e.target as Node)) return;
      e.preventDefault();
      leave.current();
    };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [page]);

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.target as HTMLElement).tagName === "TEXTAREA" || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Escape") leaving(onLeave)();
    else if (e.key === "ArrowRight" && on !== null) leaving(() => onGo(on))();
    else if (e.key === "ArrowLeft" && back !== null) leaving(() => onGo(back))();
    else return;
    e.preventDefault();
  };

  return (
    <section
      data-guided-item
      tabIndex={-1}
      aria-label={`Guided review, ${at + 1} of ${stops.length}`}
      onKeyDown={onKeyDown}
      className={`my-2 px-4 py-3 outline-none ${raised}`}
    >
      <div className="mb-1.5 flex items-start gap-1">
        <h2 className="min-w-0 flex-1 pt-0.5 text-[15px] font-semibold leading-snug [overflow-wrap:anywhere]">{step.ask}</h2>
        <button type="button" aria-label="Back" title="Back (←)" disabled={back === null} onClick={leaving(() => back !== null && onGo(back))} className={icon}><Chevron d="M15 18l-6-6 6-6" /></button>
        <span className="shrink-0 self-center text-[13px] tabular-nums text-[var(--muted)]">{at + 1} of {stops.length}</span>
        <button type="button" aria-label="Next" title="Next (→)" disabled={on === null} onClick={leaving(() => on !== null && onGo(on))} className={icon}><Chevron d="M9 18l6-6-6-6" /></button>
        <button type="button" aria-label="Leave the guided review" title="Leave; go on with it later (Esc)" onClick={leaving(onLeave)} className={icon}><Chevron d="M18 6 6 18M6 6l12 12" /></button>
      </div>
      {settled ? <p className="text-[13px] text-[var(--muted)]">This was settled while you were writing. Copy what you want to keep.</p> : <Said stop={stop} kind={kind} />}
      {stop.state === "answered" ? <p className="mt-2 text-[13px] text-[var(--muted)]">You answered this one. It waits on the agent.</p> : null}
      {draft === null ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {kind === "edit" ? (
            <>
              <button type="button" className={solid} onClick={onApply}>{many ? `Apply all ${stop.ids.length}` : "Apply"}</button>
              <button type="button" className={quiet} onClick={onReject}>{many ? "Reject all" : "Reject"}</button>
            </>
          ) : (
            <button type="button" className={solid} title={many ? "Resolve these notes, and go on" : "Resolve this comment, and go on"} onClick={onDone}>Done</button>
          )}
          <button type="button" className={quiet} onClick={begin}>Reply</button>
          <button type="button" className={bare} title="Leave it as it is, and go on" onClick={onSkip}>Skip</button>
        </div>
      ) : (
        <div className="mt-3">
          <MentionTextarea
            autoFocus
            rows={1}
            value={draft}
            onText={(text) => {
              // (one may have been begun in the card while this box stood empty)
              if (!writing && text.trim() && !onBegin()) setDraft(null);
              else setDraft(text);
            }}
            onKeyDown={(e) => handleCommentKey(e, post, post, close)}
            aria-label="Reply"
            placeholder="Reply…  (⇧↵ for a new line)"
            className="block max-h-40 w-full resize-none overflow-y-auto rounded-md border border-[var(--line-strong)] bg-[var(--bg)] px-2 py-1.5 text-[16px] leading-relaxed text-[var(--ink)] outline-none [field-sizing:content] focus:border-[var(--accent)] pointer-fine:text-[13.5px]"
          />
          <div className="mt-2 flex items-center gap-2">
            {settled ? null : <button type="button" className={solid} onClick={post}>Reply</button>}
            <button type="button" className={bare} onClick={close}>Cancel</button>
          </div>
        </div>
      )}
    </section>
  );
}

/** What was said about the item. A suggestion's wording is in the text already, so its own
 *  card says nothing, unless it can't be put in by itself; for a group each edit is a line,
 *  as most are out of sight. */
function Said({ stop, kind }: { stop: GuideStop; kind: "edit" | "comment" }) {
  const { step } = stop;
  // The last one proposed there, which is then not the item itself.
  const loose = kind === "comment" && !step.group ? stop.cards[0].comments.map((c) => suggestionReplacement(c.body)).findLast((text) => text !== null) : undefined;
  const talk = step.group ? stop.talk : stop.cards[0].comments.filter((c) => suggestionReplacement(c.body) === null);
  // A single edit is in the text; a single note is nowhere else.
  const members = stop.cards.flatMap((card) => card.comments.filter((c) => stop.ids.includes(c.id)));
  const lines = step.group && (kind === "comment" || members.length > 1) ? members.map(memberWords) : [];
  if (talk.length === 0 && lines.length === 0 && loose === undefined) return null;
  return (
    <div className="space-y-1.5 text-[13.5px] leading-relaxed">
      {loose !== undefined ? (
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
          {loose.trim() ? `Suggested: ${loose.trim()}` : "Suggested: a cut"}
          <span className="block text-[13px] text-[var(--muted)]">It can't be applied by itself: make the change in the text, or reply.</span>
        </p>
      ) : null}
      {step.group && kind === "comment" && members.some((c) => suggestionReplacement(c.body) !== null) ? (
        <p className="text-[13px] text-[var(--muted)]">{members.length > 1 ? "These can't be applied together" : "It can't be applied by itself"}: make the change in the text, or reply.</p>
      ) : null}
      {talk.map((c, i) => (
        <p key={c.id} className={`whitespace-pre-wrap [overflow-wrap:anywhere] ${i ? "border-l-2 border-[var(--line-strong)] pl-2 text-[var(--muted)]" : ""}`}>
          {i || talk[1] ? `${c.author ?? "anonymous"}: ` : null}
          <CommentText body={noteText(c.body)} />
        </p>
      ))}
      {lines.length ? (
        <ul className="max-h-40 list-disc space-y-0.5 overflow-y-auto pl-4 text-[13px] text-[var(--muted)]">
          {lines.map((line, i) => <li key={i} className="[overflow-wrap:anywhere]">{line}</li>)}
        </ul>
      ) : null}
    </div>
  );
}

function memberWords(c: CommentToken): string {
  if (suggestionGroupId(c.body) === null) return noteText(c.body);
  return suggestionReplacement(c.body)?.trim() || "A cut";
}

function Chevron({ d }: { d: string }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

/** What offers a guided review before it starts, and after the person leaves it. */
export function GuidedOffer({ author, total, left, started, onStart, onDismiss }: {
  author: string;
  total: number;
  left: number;
  started: boolean;
  onStart: () => void;
  onDismiss: () => void;
}) {
  return (
    <div role="status" className={`fixed bottom-4 left-1/2 z-30 flex max-w-[calc(100vw-24px)] -translate-x-1/2 items-center gap-3 py-2 pl-3.5 pr-2 text-[13px] max-sm:bottom-16 ${raised}`}>
      <span className="min-w-0">
        <b className="block truncate font-semibold">Guided review from {author}</b>
        <span className="text-[var(--muted)]">{left < total ? `${left} of ${stepCount(total)} left` : stepCount(total)}</span>
      </span>
      <button type="button" className={`${solid} shrink-0`} onClick={onStart}>{started || left < total ? "Go on" : "Start"}</button>
      <button type="button" aria-label="Put this away" title="Put this away; the command palette has it" onClick={onDismiss} className={icon}><Chevron d="M18 6 6 18M6 6l12 12" /></button>
    </div>
  );
}
