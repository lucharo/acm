// What was open at each Send, and now (#109), for the chart in the corner.

import { useEffect, useState } from "react";
import type { RoundPoint } from "../lib/types";
import { at } from "./address";

/** Nothing here waits on a key press: the chart follows once the typing stops. */
const SETTLE_MS = 500;

/** `sends`: how many times work was handed over, which adds a point with no change to the text. */
export function useRounds(content: string, saved: boolean, sends: number | undefined): RoundPoint[] {
  const [settled, setSettled] = useState(content);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(content), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [content]);

  const [points, setPoints] = useState<RoundPoint[]>([]);
  useEffect(() => {
    if (!saved) return;
    let current = true;
    void (async () => {
      try {
        const response = await fetch(at("/api/rounds"));
        const data = (await response.json()) as { points?: unknown };
        if (current && response.ok && Array.isArray(data.points)) setPoints(data.points as RoundPoint[]);
      } catch {
        // No answer: the chart stays as it was, and is read again with the next change.
      }
    })();
    return () => {
      current = false;
    };
  }, [saved, settled, sends]);
  return points;
}
