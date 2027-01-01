// The comments that are no longer in the document (#108), for the editor's Resolved list.
// They are read from the decision log, which the server writes a moment after the text.

import { useEffect, useMemo, useRef, useState } from "react";
import { commentKey } from "../lib/criticmarkup";
import { isDecisionEvent, threadPlaces, type DecisionEvent } from "../lib/decision";
import { pastThreadEvents, type PastThreadEvent } from "../lib/pastThreads";
import { at } from "./address";

/** Nothing here waits on a key press: the list follows once the typing stops. */
const SETTLE_MS = 400;

export function usePastThreads(content: string, saved: boolean): PastThreadEvent[] {
  const [settled, setSettled] = useState(content);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(content), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [content]);

  // Read the log again only when comments came, went or changed place, not after each save.
  const comments = useMemo(
    () => JSON.stringify(threadPlaces(settled).map(({ thread, place }) => [place, thread.comments.map(commentKey)])),
    [settled],
  );
  const [events, setEvents] = useState<DecisionEvent[]>([]);
  const read = useRef<string | null>(null);
  useEffect(() => {
    if (!saved || read.current === comments) return;
    let current = true;
    void (async () => {
      try {
        const response = await fetch(at("/api/decisions"));
        const data = (await response.json()) as { decisionEvents?: unknown };
        if (!current || !response.ok || !Array.isArray(data.decisionEvents)) return;
        setEvents(data.decisionEvents.filter(isDecisionEvent));
        read.current = comments;
      } catch {
        // No answer: the list stays as it was, and is read again with the next change.
      }
    })();
    return () => {
      current = false;
    };
  }, [saved, comments]);

  return useMemo(() => pastThreadEvents(events, settled), [events, settled]);
}
