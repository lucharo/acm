// Test support: the environment of a person's own terminal. `acm edit <file.md>`
// listens by default under an agent (AGENT_ENV_MARKERS), and the suite itself often
// runs under one, so a test of what a person sees drops those markers and ACM_NOTIFY.

import { AGENT_ENV_MARKERS } from "./invocation";

export function personEnv<T extends Record<string, string | undefined>>(env: T): T {
  const copy: Record<string, string | undefined> = { ...env };
  for (const name of [...AGENT_ENV_MARKERS, "ACM_NOTIFY"]) delete copy[name];
  return copy as T;
}
