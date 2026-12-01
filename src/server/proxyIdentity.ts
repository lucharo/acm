// ── Behind an identity-aware proxy (`acm serve`, ADR-0007) ────────────────────
// ACM itself never logs anyone in. When it runs behind a proxy that does (Google
// Cloud IAP, oauth2-proxy, a corporate gateway), the proxy tells ACM who sent each
// request, and ACM uses that to sign comments and to record provenance. Two ways
// to read it, both opt-in:
//   • a plain header the proxy sets (e.g. X-Forwarded-Email). Trust it only when
//     ACM's port is reachable through the proxy alone: anyone who can reach the
//     port directly can type the header themselves.
//   • a signed Google Cloud IAP assertion (x-goog-iap-jwt-assertion), checked
//     against Google's public keys and the expected audience, so a request that
//     bypassed IAP is refused even if the port is reachable.

/** The person a request came from, as the proxy vouches for them. */
export interface ProxyUser {
  /** The verified address, e.g. ada@example.org. Recorded in provenance. */
  email: string;
  /** The label written on their comments: the address's local part ("ada"). */
  author: string;
}

export type ProxyIdentity = (req: Request) => Promise<ProxyUser | null>;

export const IAP_ASSERTION_HEADER = "x-goog-iap-jwt-assertion";
export const IAP_ISSUER = "https://cloud.google.com/iap";
export const IAP_KEYS_URL = "https://www.gstatic.com/iap/verify/public_key-jwk";

const EMAIL = /^[^\s@:<>{}]+@[^\s@:<>{}]+$/;

/** A proxy header value as a user: `ada@example.org`, or with the namespace
 *  prefix IAP adds (`accounts.google.com:ada@example.org`). Anything else is
 *  refused, so a malformed header never turns into an author label. */
export function userFromEmail(raw: string | null | undefined): ProxyUser | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  const email = value.slice(value.lastIndexOf(":") + 1).trim();
  if (!EMAIL.test(email)) return null;
  return { email, author: email.slice(0, email.indexOf("@")) };
}

/** Trust a plain header the proxy sets. */
export function headerIdentity(headerName: string): ProxyIdentity {
  const name = headerName.trim().toLowerCase();
  return async (req) => userFromEmail(req.headers.get(name));
}

interface Jwk {
  kid?: string;
  kty?: string;
  crv?: string;
  x?: string;
  y?: string;
}

export interface IapIdentityOptions {
  /** The audience IAP signs for, e.g. /projects/<number>/locations/<region>/services/<name>. */
  audience: string;
  /** Fetches the key set (test seam; default: Google's published IAP keys). */
  fetchKeys?: () => Promise<{ keys: Jwk[] }>;
  /** Seconds since the epoch (test seam). */
  now?: () => number;
}

function base64UrlBytes(part: string): Uint8Array<ArrayBuffer> {
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function base64UrlJson(part: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(new TextDecoder().decode(base64UrlBytes(part))) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function fetchIapKeys(): Promise<{ keys: Jwk[] }> {
  const response = await fetch(IAP_KEYS_URL);
  if (!response.ok) throw new Error(`IAP keys unavailable (${response.status})`);
  return (await response.json()) as { keys: Jwk[] };
}

/** Clock skew allowed on iat/exp, in seconds. */
const LEEWAY_S = 30;
/** Refetch the key set at most this often when a token names an unknown key. */
const KEY_REFRESH_MS = 60_000;

/** Verify the signed IAP assertion (ES256) and take the user from its email claim. */
export function iapIdentity(opts: IapIdentityOptions): ProxyIdentity {
  const fetchKeys = opts.fetchKeys ?? fetchIapKeys;
  const now = opts.now ?? (() => Date.now() / 1000);
  const keys = new Map<string, CryptoKey>();
  // When the last fetch STARTED, failed ones included, so an outage of the key
  // endpoint cannot turn every unauthenticated request into an outbound fetch.
  let attemptedAt = -Infinity;
  let refreshing: Promise<void> | null = null;

  async function refresh(): Promise<void> {
    refreshing ??= (async () => {
      attemptedAt = Date.now();
      try {
        const set = await fetchKeys();
        for (const jwk of set.keys ?? []) {
          if (!jwk.kid || jwk.kty !== "EC" || jwk.crv !== "P-256") continue;
          const key = await crypto.subtle.importKey(
            "jwk",
            { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y },
            { name: "ECDSA", namedCurve: "P-256" },
            false,
            ["verify"],
          );
          keys.set(jwk.kid, key);
        }
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  async function keyFor(kid: string): Promise<CryptoKey | null> {
    if (!keys.has(kid)) {
      // Wait for a fetch already under way (another request started it), and start
      // a new one only once the interval since the last attempt has passed.
      const pending = refreshing ?? (Date.now() - attemptedAt >= KEY_REFRESH_MS ? refresh() : null);
      if (pending) {
        try {
          await pending;
        } catch (error) {
          console.error(`ACM warning: ${(error as Error).message}`);
        }
      }
    }
    return keys.get(kid) ?? null;
  }

  return async (req) => {
    const token = req.headers.get(IAP_ASSERTION_HEADER);
    if (!token) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const header = base64UrlJson(parts[0]);
    const claims = base64UrlJson(parts[1]);
    if (!header || !claims || header.alg !== "ES256" || typeof header.kid !== "string") return null;
    const key = await keyFor(header.kid);
    if (!key) return null;
    let valid = false;
    try {
      valid = await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        base64UrlBytes(parts[2]),
        new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
      );
    } catch {
      return null;
    }
    if (!valid) return null;
    const t = now();
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== IAP_ISSUER || !audiences.includes(opts.audience)) return null;
    if (typeof claims.exp !== "number" || claims.exp + LEEWAY_S < t) return null;
    if (typeof claims.iat !== "number" || claims.iat - LEEWAY_S > t) return null;
    return userFromEmail(typeof claims.email === "string" ? claims.email : null);
  };
}

/** The settings file one proxy user's view settings and seen state live in, so
 *  two people sharing an instance don't overwrite each other's preferences. */
export function userSettingsFile(user: ProxyUser): string {
  return `settings.user-${Bun.hash(user.email.toLowerCase()).toString(16)}.json`;
}
