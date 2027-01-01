// The comments that are no longer in the document (#108), for the editor's Resolved list.
// They are read from the decision log, which the server writes a moment after the text.

import { useEffect, useMemo, useRef, useState } from "react";
import { isDecisionEvent, type DecisionEvent } from "../lib/decision";
import { pastThreadEvents, type PastThreadEvent } from "../lib/pastThreads";
import { at } from "./address";

/** Nothing here waits on a key press: the list follows once the typing stops. */
const SETTLE_MS = 400;

export function usePastThreads(content: string, saved: boolean, connected: boolean, listed: boolean): { past: PastThreadEvent[]; decided: DecisionEvent[] } {
  // An object, as a comment made and resolved in that time leaves the same text and a new record.
  const [settled, setSettled] = useState({ content });
  useEffect(() => {
    const timer = setTimeout(() => setSettled({ content }), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [content]);

  const [events, setEvents] = useState<DecisionEvent[]>([]);
  const read = useRef<string | null>(null); // the log as it was last read: the server sends it only when it changed
  // Another page may have made and resolved one in a single save, which leaves the text as it was.
  const [looks, setLooks] = useState(0);
  useEffect(() => {
    const look = () => setLooks((n) => n + 1);
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, []);
  useEffect(() => {
    if (!saved || !connected) return; // what others decided meanwhile is read on coming back
    let current = true;
    void (async () => {
      try {
        const response = await fetch(at("/api/decisions"), { cache: "no-store", headers: read.current ? { "if-none-match": read.current } : {} });
        if (!current || !response.ok) return;
        const data = (await response.json()) as { decisionEvents?: unknown };
        if (!current || !Array.isArray(data.decisionEvents)) return;
        setEvents(data.decisionEvents.filter(isDecisionEvent));
        read.current = response.headers.get("etag");
      } catch {
        // No answer: the list stays as it was, and is read again with the next change.
      }
    })();
    return () => {
      current = false;
    };
  }, [saved, connected, settled, listed, looks]);

  const past = useMemo(() => pastThreadEvents(events, settled.content), [events, settled.content]);
  return { past, decided: events };
}
