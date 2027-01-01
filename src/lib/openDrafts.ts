// ── Text still in an open comment box (#100) ──────────────────────────────────
// Send must not leave words behind in a box. Every open comment box registers how
// to post what it holds, and Send asks them all first.
import { useEffect, useRef } from "react";
import { flushSync } from "react-dom";

const posters = new Set<{ current: () => boolean }>();

/** `post` posts the box's text and returns false when text is left unposted; with
 *  nothing typed it does nothing and returns true. The latest one is always used. */
export function useOpenDraft(post: () => boolean): void {
  const latest = useRef(post);
  latest.current = post;
  useEffect(() => {
    posters.add(latest);
    return () => void posters.delete(latest);
  }, []);
}

/** Post the text in every open comment box; false when any of it could not be. Each
 *  post renders before the next, so the next one places its text in the new document. */
export function postOpenDrafts(): boolean {
  return [...posters].map((poster) => flushSync(() => poster.current())).every(Boolean);
}
