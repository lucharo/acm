// The passages put away from this document (#98), as the file beside it has them.

import { useCallback, useEffect, useRef, useState } from "react";
import type { Passage } from "../lib/putAway";
import { at } from "./address";

export interface Away {
  /** The latest first. */
  passages: readonly Passage[];
  /** As the file has them now. */
  read: () => Promise<readonly Passage[]>;
  /** Both are done once the file holds it, and throw when it could not be written. */
  keep: (passage: Passage) => Promise<void>;
  /** With `text`, only while the passage still says that. */
  drop: (id: string, text?: string) => Promise<void>;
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
    return answer.passages;
  }, []);
  // An agent, or the person, may have changed the file meanwhile.
  useEffect(() => {
    const look = () => void ask().catch(() => {}); // asked again with the next look at the page
    look();
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [ask]);

  // One after another: a passage let go of and kept again must not be let go of last.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const change = useCallback(
    (method: string, what: object): Promise<void> => {
      const done = queue.current.then(async () =>
        void await ask({ method, headers: { "content-type": "application/json" }, body: JSON.stringify({ documentPath, ...what }) }),
      );
      queue.current = done.catch(() => {});
      return done;
    },
    [ask, documentPath],
  );
  const keep = useCallback((passage: Passage) => change("POST", { passage }), [change]);
  const drop = useCallback((id: string, text?: string) => change("DELETE", { id, text }), [change]);
  const read = useCallback(() => ask(), [ask]);
  return { passages, read, keep, drop };
}
