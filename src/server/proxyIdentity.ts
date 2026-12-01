// ── Behind an identity-aware proxy (`acm serve`, ADR-0007) ────────────────────
// ACM itself never logs anyone in. When it runs behind a proxy that does
// (Cloudflare Access in front of a tunnel, Google Cloud IAP, oauth2-proxy), the
// proxy tells ACM who sent each request, and ACM uses that to sign comments and
// to record provenance. Two ways to read it, both opt-in:
//   • a signed token the proxy adds (Cloudflare's Cf-Access-Jwt-Assertion, IAP's
//     x-goog-iap-jwt-assertion), checked against the proxy's published keys, issuer
//     and audience, so a request that bypassed the proxy is refused even if the
//     port is reachable.
//   • a plain header the proxy sets (e.g. X-Forwarded-Email). Trust it only when
//     ACM's port is reachable through the proxy alone: anyone who can reach the
//     port directly can type the header themselves.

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
  n?: string;
  e?: string;
}

type Alg = "ES256" | "RS256";

/** A signed token the proxy adds to every request it lets through (a JWT), checked
 *  against the proxy's published keys, issuer and audience. */
export interface SignedTokenOptions {
  /** The request header carrying the token. */
  header: string;
  /** Where the proxy publishes its public keys, as a JWK set. */
  keysUrl: string;
  issuer: string;
  audience: string;
  algorithm: Alg;
  /** The person (or agent) the verified claims name, or null to refuse. */
  userFromClaims: (claims: Record<string, unknown>) => ProxyUser | null;
  /** Fetches the key set (test seam; default: keysUrl). */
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

/** Clock skew allowed on iat/nbf/exp, in seconds. */
const LEEWAY_S = 30;
/** Refetch the key set at most this often when a token names an unknown key. */
const KEY_REFRESH_MS = 60_000;

const VERIFY: Record<Alg, { import: EcKeyImportParams | RsaHashedImportParams; verify: EcdsaParams | AlgorithmIdentifier }> = {
  ES256: { import: { name: "ECDSA", namedCurve: "P-256" }, verify: { name: "ECDSA", hash: "SHA-256" } },
  RS256: { import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
};

function publicJwk(jwk: Jwk, alg: Alg): JsonWebKey | null {
  if (alg === "ES256") {
    return jwk.kty === "EC" && jwk.crv === "P-256" && jwk.x && jwk.y ? { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y } : null;
  }
  return jwk.kty === "RSA" && jwk.n && jwk.e ? { kty: "RSA", n: jwk.n, e: jwk.e } : null;
}

/** Verify a signed token and take the user from its claims. */
export function signedTokenIdentity(opts: SignedTokenOptions): ProxyIdentity {
  const header = opts.header.toLowerCase();
  const fetchKeys =
    opts.fetchKeys ??
    (async () => {
      const response = await fetch(opts.keysUrl);
      if (!response.ok) throw new Error(`signing keys unavailable from ${opts.keysUrl} (${response.status})`);
      return (await response.json()) as { keys: Jwk[] };
    });
  const now = opts.now ?? (() => Date.now() / 1000);
  const algo = VERIFY[opts.algorithm];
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
          const material = publicJwk(jwk, opts.algorithm);
          if (!jwk.kid || !material) continue;
          keys.set(jwk.kid, await crypto.subtle.importKey("jwk", material, algo.import, false, ["verify"]));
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
    const token = req.headers.get(header);
    if (!token) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const head = base64UrlJson(parts[0]);
    const claims = base64UrlJson(parts[1]);
    if (!head || !claims || head.alg !== opts.algorithm || typeof head.kid !== "string") return null;
    const key = await keyFor(head.kid);
    if (!key) return null;
    let valid = false;
    try {
      valid = await crypto.subtle.verify(
        algo.verify,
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
    if (claims.iss !== opts.issuer || !audiences.includes(opts.audience)) return null;
    if (typeof claims.exp !== "number" || claims.exp + LEEWAY_S < t) return null;
    if (typeof claims.iat !== "number" || claims.iat - LEEWAY_S > t) return null;
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf - LEEWAY_S > t)) return null;
    return opts.userFromClaims(claims);
  };
}

const emailClaim = (claims: Record<string, unknown>) =>
  userFromEmail(typeof claims.email === "string" ? claims.email : null);

export interface IapIdentityOptions {
  /** The audience IAP signs for, e.g. /projects/<number>/locations/<region>/services/<name>. */
  audience: string;
  fetchKeys?: () => Promise<{ keys: Jwk[] }>;
  now?: () => number;
}

/** Google Cloud IAP's signed header (ES256). */
export function iapIdentity(opts: IapIdentityOptions): ProxyIdentity {
  return signedTokenIdentity({
    header: IAP_ASSERTION_HEADER,
    keysUrl: IAP_KEYS_URL,
    issuer: IAP_ISSUER,
    audience: opts.audience,
    algorithm: "ES256",
    userFromClaims: emailClaim,
    fetchKeys: opts.fetchKeys,
    now: opts.now,
  });
}

export const CLOUDFLARE_ASSERTION_HEADER = "cf-access-jwt-assertion";
const TEAM = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface CloudflareAccessOptions {
  /** The team name: the <team> in <team>.cloudflareaccess.com. */
  team: string;
  /** The Access application's AUD tag. */
  audience: string;
  /** Names for service tokens (agents): Client ID → author. */
  agents?: ReadonlyMap<string, string>;
  fetchKeys?: () => Promise<{ keys: Jwk[] }>;
  now?: () => number;
}

export function isCloudflareTeam(team: string): boolean {
  return TEAM.test(team);
}

/** Cloudflare Access's signed header (RS256), for a person signed in through any
 *  identity provider Access offers (Google, GitHub, a one-time PIN), or an agent
 *  holding a service token. An agent's comments carry the name given to its Client
 *  ID, else "agent-" and the start of the ID; provenance records the full ID. */
export function cloudflareAccessIdentity(opts: CloudflareAccessOptions): ProxyIdentity {
  if (!isCloudflareTeam(opts.team)) throw new Error(`not a Cloudflare team name: ${opts.team}`);
  const origin = `https://${opts.team}.cloudflareaccess.com`;
  return signedTokenIdentity({
    header: CLOUDFLARE_ASSERTION_HEADER,
    keysUrl: `${origin}/cdn-cgi/access/certs`,
    issuer: origin,
    audience: opts.audience,
    algorithm: "RS256",
    fetchKeys: opts.fetchKeys,
    now: opts.now,
    userFromClaims: (claims) => {
      const person = emailClaim(claims);
      if (person) return person;
      const id = typeof claims.service_token_id === "string" ? claims.service_token_id
        : typeof claims.common_name === "string" ? claims.common_name : "";
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) return null;
      const named = opts.agents?.get(id);
      return { email: `service-token:${id}`, author: named ?? `agent-${id.slice(0, 8)}` };
    },
  });
}

/** The settings file one proxy user's view settings and seen state live in, so
 *  two people sharing an instance don't overwrite each other's preferences. */
export function userSettingsFile(user: ProxyUser): string {
  return `settings.user-${Bun.hash(user.email.toLowerCase()).toString(16)}.json`;
}
