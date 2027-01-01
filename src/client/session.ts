export interface LauncherRecentDocument {
  path: string;
  name: string;
  openedAt: string;
}

/** Who an `acm serve` instance's identity-aware proxy says this person is
 *  (ADR-0007). Their comments are signed with `author`; the Author setting is
 *  locked to it. */
export interface ProxyIdentity {
  author: string;
  email: string;
}

export type AcmSession =
  | { mode: "document"; path: string; identity?: ProxyIdentity }
  | { mode: "launcher"; cwd: string; recent: LauncherRecentDocument[] };

function isLauncherRecentDocument(value: unknown): value is LauncherRecentDocument {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.path === "string" &&
    typeof entry.name === "string" &&
    typeof entry.openedAt === "string"
  );
}

export function parseAcmSession(value: unknown): AcmSession {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("ACM server returned an incompatible session");
  }
  const session = value as Record<string, unknown>;
  if (session.mode === "document" && typeof session.path === "string") {
    const identity = session.identity as Record<string, unknown> | undefined;
    if (identity === undefined) return { mode: "document", path: session.path };
    if (
      identity &&
      typeof identity === "object" &&
      typeof identity.author === "string" &&
      typeof identity.email === "string"
    ) {
      return { mode: "document", path: session.path, identity: { author: identity.author, email: identity.email } };
    }
  }
  if (
    session.mode === "launcher" &&
    typeof session.cwd === "string" &&
    Array.isArray(session.recent) &&
    session.recent.every(isLauncherRecentDocument)
  ) {
    return {
      mode: "launcher",
      cwd: session.cwd,
      recent: session.recent as LauncherRecentDocument[],
    };
  }
  throw new Error("ACM server returned an incompatible session");
}

export async function fetchAcmSession(): Promise<AcmSession> {
  const response = await fetch("/api/session");
  if (!response.ok) throw new Error(`ACM session unavailable (${response.status})`);
  return parseAcmSession(await response.json());
}

const PROXY_USER_KEY = "acm-proxy-user";
const PARKED_PREFIX = "acm-parked:";

/** Pending decisions and quarantined recovery data are audit evidence, and words
 *  not posted yet exist nowhere else: they are parked for their owner, never deleted. */
function isParkedForOwner(key: string): boolean {
  return key.startsWith("acm-decision-outbox") || key.includes("quarantine") || key.startsWith("acm-unposted:");
}

const parkedPrefixFor = (email: string) => `${PARKED_PREFIX}${encodeURIComponent(email)}:`;

/** Behind an identity-aware proxy (`acm serve`) two people can sign in from one
 *  browser, which shares one localStorage per origin. Before the editor reads its
 *  cache, a different person's state is put away: their pending decisions,
 *  quarantined recovery data and unposted words are parked under their address (and
 *  come back when they sign in again), and their settings, seen state and dictionary are dropped,
 *  so nothing of theirs is uploaded into this person's settings or replayed in
 *  their name. Returns whether anything changed. */
export function isolateBrowserStateForUser(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">,
  email: string,
): boolean {
  const previous = storage.getItem(PROXY_USER_KEY);
  if (previous === email) return false;
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key?.startsWith("acm-") && key !== PROXY_USER_KEY && !key.startsWith(PARKED_PREFIX)) keys.push(key);
  }
  for (const key of keys) {
    const value = storage.getItem(key);
    if (isParkedForOwner(key) && value !== null) {
      storage.setItem(`${parkedPrefixFor(previous ?? "")}${key}`, value);
    }
    storage.removeItem(key);
  }
  const mine = parkedPrefixFor(email);
  const parked: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key?.startsWith(mine)) parked.push(key);
  }
  for (const key of parked) {
    const value = storage.getItem(key);
    if (value !== null) storage.setItem(key.slice(mine.length), value);
    storage.removeItem(key);
  }
  storage.setItem(PROXY_USER_KEY, email);
  return keys.length > 0 || parked.length > 0;
}
