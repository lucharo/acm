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
