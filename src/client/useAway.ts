// The passages put away from this document (#98), as the file beside it has them.

import { useCallback, useEffect, useRef, useState } from "react";
import type { Passage } from "../lib/putAway";
import { at } from "./address";

export interface Away {
  /** The latest first. */
  passages: readonly Passage[];
  /** Both are done once the file holds it, and throw when it could not be written. */
  keep: (passage: Passage) => Promise<void>;
  drop: (id: string) => Promise<void>;
}

export function useAway(documentPath: string | undefined): Away {
  const [passages, setPassages] = useState<readonly Passage[]>([]);
  const latest = useRef(0); // an answer overtaken by a later request is out of date
  const ask = useCallback(async (init?: RequestInit) => {
    const request = ++latest.current;
    const response = await fetch(at("/api/away"), init);
    if (!response.ok) throw new Error((await response.text()) || response.statusText);
    const answer = (await response.json()) as { passages: Passage[] };
    if (request === latest.current) setPassages(answer.passages);
  }, []);
  // An agent, or the person, may have changed the file meanwhile.
  useEffect(() => {
    const read = () => void ask().catch(() => {}); // asked again with the next look at the page
    read();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [ask]);

  const change = useCallback(
    (method: string, what: object) =>
      ask({ method, headers: { "content-type": "application/json" }, body: JSON.stringify({ documentPath, ...what }) }),
    [ask, documentPath],
  );
  const keep = useCallback((passage: Passage) => change("POST", { passage }), [change]);
  const drop = useCallback((id: string) => change("DELETE", { id }), [change]);
  return { passages, keep, drop };
}
