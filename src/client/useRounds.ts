// What was open at each Send, and now (#109), for the chart in the corner.

import { useEffect, useMemo, useRef, useState } from "react";
import { scanTokens } from "../lib/criticmarkup";
import type { AgentStatus, RoundPoint } from "../lib/types";
import { at } from "./address";

/** Nothing here waits on a key press: the chart follows once the typing stops. */
const SETTLE_MS = 500;

export function useRounds(content: string, saved: boolean, toSend: AgentStatus["toSend"] | undefined): RoundPoint[] {
  const [settled, setSettled] = useState(content);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(content), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [content]);

  // Comments that came or went, or a Send: words alone don't move the line.
  const comments = useMemo(
    () => scanTokens(settled).flatMap((token) => (token.type === "comment" ? [token.id] : [])).join(" "),
    [settled],
  );
  const state = `${comments} ${toSend?.comments} ${toSend?.editRequests}`;
  const [points, setPoints] = useState<RoundPoint[]>([]);
  const read = useRef<string | null>(null);
  useEffect(() => {
    if (!saved || read.current === state) return;
    let current = true;
    void (async () => {
      try {
        const response = await fetch(at("/api/rounds"));
        const data = (await response.json()) as { points?: unknown };
        if (!current || !response.ok || !Array.isArray(data.points)) return;
        setPoints(data.points as RoundPoint[]);
        read.current = state;
      } catch {
        // No answer: the chart stays as it was, and is read again with the next change.
      }
    })();
    return () => {
      current = false;
    };
  }, [saved, state]);
  return points;
}
