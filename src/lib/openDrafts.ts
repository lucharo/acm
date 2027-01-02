// ── Text still in an open comment box (#100) ──────────────────────────────────
// Send must not leave words behind in a box. Every open comment box registers how
// to post what it holds, and Send asks them all first.
import { useEffect, useRef } from "react";
import { flushSync } from "react-dom";

const posters = new Set<{ current: () => boolean; unsent: boolean }>();

/** `post` posts the box's text and returns false when text is left unposted; with
 *  nothing typed it does nothing and returns true. The latest one is always used. `unsent`:
 *  the box goes with the card that is open, and holds text that would go with it. */
export function useOpenDraft(post: () => boolean, unsent = false): void {
  const latest = useRef({ current: post, unsent }).current;
  latest.current = post;
  latest.unsent = unsent;
  useEffect(() => {
    posters.add(latest);
    return () => void posters.delete(latest);
  }, []);
}

/** Whether letting go of the open card would lose text in its box. */
export const cardHoldsText = (): boolean => [...posters].some((poster) => poster.unsent);

/** Whether a card on screen holds text that has not been posted. */
export function cardHasDraft(cardId: string): boolean {
  return [...document.querySelectorAll<HTMLElement>("[data-review-card]")].some(
    (el) => el.dataset.reviewCard === cardId && [...el.querySelectorAll("textarea")].some((box) => box.value.trim()),
  );
}

/** Post the text in every open comment box; false when any of it could not be. Each
 *  post renders before the next, so the next one places its text in the new document. */
export function postOpenDrafts(): boolean {
  return [...posters].map((poster) => flushSync(() => poster.current())).every(Boolean);
}
