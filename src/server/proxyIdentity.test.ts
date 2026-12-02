// Who a request is from behind an identity-aware proxy (ADR-0007): a plain header,
// or Google Cloud IAP's signed assertion, which must verify against the published
// key, the expected audience and issuer, and the clock.
import { describe, expect, test } from "bun:test";
import {
  CLOUDFLARE_ASSERTION_HEADER,
  cloudflareAccessIdentity,
  headerIdentity,
  IAP_ASSERTION_HEADER,
  IAP_ISSUER,
  iapIdentity,
  userFromEmail,
  userSettingsFile,
} from "./proxyIdentity";

const AUDIENCE = "/projects/123/locations/europe-west4/services/acm";
const NOW = 1_800_000_000;

function b64url(bytes: Uint8Array | string): string {
  const raw = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function keyPair(kid: string) {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { privateKey: pair.privateKey, jwk: { kid, kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, alg: "ES256" } };
}

async function sign(
  privateKey: CryptoKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: "ES256", kid: "k1" },
): Promise<string> {
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(input)),
  );
  return `${input}.${b64url(signature)}`;
}

const goodClaims = {
  iss: IAP_ISSUER,
  aud: AUDIENCE,
  iat: NOW - 10,
  exp: NOW + 600,
  email: "accounts.google.com:ada@example.org",
  sub: "accounts.google.com:1234",
};

function request(token?: string, extra: Record<string, string> = {}): Request {
  return new Request("http://acm.example/api/doc", {
    headers: { ...(token ? { [IAP_ASSERTION_HEADER]: token } : {}), ...extra },
  });
}

async function setup() {
  const signer = await keyPair("k1");
  const other = await keyPair("k1");
  let fetches = 0;
  const identity = iapIdentity({
    audience: AUDIENCE,
    now: () => NOW,
    fetchKeys: async () => {
      fetches += 1;
      return { keys: [signer.jwk] };
    },
  });
  return { signer, other, identity, fetches: () => fetches };
}

describe("userFromEmail", () => {
  test("takes the address and its local part as the author", () => {
    expect(userFromEmail("ada@example.org")).toEqual({ email: "ada@example.org", author: "ada" });
  });

  test("drops the namespace prefix IAP adds", () => {
    expect(userFromEmail("accounts.google.com:ada.lovelace@example.org")).toEqual({
      email: "ada.lovelace@example.org",
      author: "ada.lovelace",
    });
  });

  test("refuses anything that is not one address", () => {
    for (const bad of [null, undefined, "", "ada", "ada@", "@example.org", "ada @example.org", "a@b@c", "{>>x<<}@e.org"]) {
      expect(userFromEmail(bad)).toBeNull();
    }
  });
});

describe("headerIdentity", () => {
  test("reads the named header, case-insensitively", async () => {
    const identity = headerIdentity("X-Forwarded-Email");
    expect(await identity(request(undefined, { "x-forwarded-email": "bob@example.org" }))).toEqual({
      email: "bob@example.org",
      author: "bob",
    });
  });

  test("a request without the header has no user", async () => {
    expect(await headerIdentity("X-Forwarded-Email")(request())).toBeNull();
  });
});

describe("iapIdentity", () => {
  test("a valid assertion gives its email", async () => {
    const { signer, identity } = await setup();
    expect(await identity(request(await sign(signer.privateKey, goodClaims)))).toEqual({
      email: "ada@example.org",
      author: "ada",
    });
  });

  test("ignores a plain email header without an assertion", async () => {
    const { identity } = await setup();
    expect(
      await identity(request(undefined, { "x-goog-authenticated-user-email": "accounts.google.com:ada@example.org" })),
    ).toBeNull();
  });

  test("refuses a signature from another key under the same key id", async () => {
    const { other, identity } = await setup();
    expect(await identity(request(await sign(other.privateKey, goodClaims)))).toBeNull();
  });

  test("refuses another audience, another issuer, and an expired or future token", async () => {
    const { signer, identity } = await setup();
    for (const claims of [
      { ...goodClaims, aud: "/projects/999/locations/europe-west4/services/acm" },
      { ...goodClaims, iss: "https://example.org" },
      { ...goodClaims, exp: NOW - 60 },
      { ...goodClaims, iat: NOW + 600 },
      { ...goodClaims, email: undefined },
    ]) {
      expect(await identity(request(await sign(signer.privateKey, claims)))).toBeNull();
    }
  });

  test("refuses an unsigned or malformed token", async () => {
    const { signer, identity } = await setup();
    const valid = await sign(signer.privateKey, goodClaims);
    const [, body] = valid.split(".");
    expect(await identity(request(`${b64url(JSON.stringify({ alg: "none", kid: "k1" }))}.${body}.`))).toBeNull();
    expect(await identity(request("not-a-token"))).toBeNull();
    expect(await identity(request(`${valid}x`))).toBeNull();
  });

  test("an unknown key id refetches the keys at most once a minute", async () => {
    const { signer, identity, fetches } = await setup();
    const unknown = await sign(signer.privateKey, goodClaims, { alg: "ES256", kid: "k9" });
    expect(await identity(request(unknown))).toBeNull();
    expect(await identity(request(unknown))).toBeNull();
    expect(fetches()).toBe(1);
  });
});

describe("iapIdentity concurrent sign-ins", () => {
  test("requests that arrive while the keys are being fetched wait for that fetch", async () => {
    const signer = await keyPair("k1");
    let fetches = 0;
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    const identity = iapIdentity({
      audience: AUDIENCE,
      now: () => NOW,
      fetchKeys: async () => {
        fetches += 1;
        await gate;
        return { keys: [signer.jwk] };
      },
    });
    const token = await sign(signer.privateKey, goodClaims);
    const first = identity(request(token));
    const second = identity(request(token));
    await Bun.sleep(10);
    release();
    expect(await first).toEqual({ email: "ada@example.org", author: "ada" });
    expect(await second).toEqual({ email: "ada@example.org", author: "ada" });
    expect(fetches).toBe(1);
  });
});

describe("iapIdentity key outage", () => {
  test("a failing key endpoint is asked at most once a minute", async () => {
    const signer = await keyPair("k1");
    let fetches = 0;
    const identity = iapIdentity({
      audience: AUDIENCE,
      now: () => NOW,
      fetchKeys: async () => {
        fetches += 1;
        throw new Error("key endpoint down");
      },
    });
    const token = await sign(signer.privateKey, goodClaims);
    const warn = console.error;
    console.error = () => {};
    try {
      for (let i = 0; i < 5; i += 1) expect(await identity(request(token))).toBeNull();
    } finally {
      console.error = warn;
    }
    expect(fetches).toBe(1);
  });
});

describe("userSettingsFile", () => {
  test("one file per address, the same whatever the case", () => {
    const ada = userSettingsFile({ email: "Ada@Example.org", author: "Ada" });
    expect(ada).toBe(userSettingsFile({ email: "ada@example.org", author: "ada" }));
    expect(ada).not.toBe(userSettingsFile({ email: "bob@example.org", author: "bob" }));
    expect(ada).toMatch(/^settings\.user-[0-9a-f]+\.json$/);
  });
});

describe("cloudflareAccessIdentity", () => {
  const TEAM_ORIGIN = "https://luis.cloudflareaccess.com";
  const AUD = "32eafc7626e974616deaf0dc3ce63d7bcbed58a2731e84d06bc3cdf1b53c4228";

  async function rsaPair(kid: string) {
    const pair = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    return { privateKey: pair.privateKey, jwk: { kid, kty: "RSA", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e } };
  }

  async function rsSign(privateKey: CryptoKey, claims: Record<string, unknown>, kid = "cf1"): Promise<string> {
    const input = `${b64url(JSON.stringify({ alg: "RS256", kid, typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`;
    const signature = new Uint8Array(
      await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, privateKey, new TextEncoder().encode(input)),
    );
    return `${input}.${b64url(signature)}`;
  }

  const base = { aud: [AUD], iss: TEAM_ORIGIN, iat: NOW - 10, nbf: NOW - 10, exp: NOW + 600, type: "app" };
  const cfRequest = (token: string) =>
    new Request("http://review.example.org/api/doc", { headers: { [CLOUDFLARE_ASSERTION_HEADER]: token } });

  async function setup() {
    const signer = await rsaPair("cf1");
    const identity = cloudflareAccessIdentity({
      team: "luis",
      audience: AUD,
      agents: new Map([["88bf3b6d86161464f6509f7219099e57.access", "claude"]]),
      now: () => NOW,
      fetchKeys: async () => ({ keys: [signer.jwk] }),
    });
    return { signer, identity };
  }

  test("a person signed in through Access is their email", async () => {
    const { signer, identity } = await setup();
    expect(await identity(cfRequest(await rsSign(signer.privateKey, { ...base, email: "ada@gmail.com" })))).toEqual({
      email: "ada@gmail.com",
      author: "ada",
    });
  });

  test("an agent's service token takes its given name; provenance keeps the Client ID", async () => {
    const { signer, identity } = await setup();
    const token = await rsSign(signer.privateKey, {
      ...base,
      common_name: "88bf3b6d86161464f6509f7219099e57.access",
      service_token_id: "88bf3b6d86161464f6509f7219099e57.access",
      service_token_status: true,
    });
    expect(await identity(cfRequest(token))).toEqual({
      email: "service-token:88bf3b6d86161464f6509f7219099e57.access",
      author: "claude",
    });
  });

  test("a service token that carries only common_name is named the same way", async () => {
    const { signer, identity } = await setup();
    const named = await rsSign(signer.privateKey, { ...base, common_name: "88bf3b6d86161464f6509f7219099e57.access" });
    expect(await identity(cfRequest(named))).toEqual({
      email: "service-token:88bf3b6d86161464f6509f7219099e57.access",
      author: "claude",
    });
    const unnamed = await rsSign(signer.privateKey, { ...base, common_name: "fedcba9876543210.access" });
    expect(await identity(cfRequest(unnamed))).toEqual({ email: "service-token:fedcba9876543210.access", author: "agent-fedcba98" });
  });

  test("an unnamed service token is signed agent- and the start of its ID", async () => {
    const { signer, identity } = await setup();
    const token = await rsSign(signer.privateKey, { ...base, service_token_id: "0123456789abcdef.access" });
    expect(await identity(cfRequest(token))).toEqual({ email: "service-token:0123456789abcdef.access", author: "agent-01234567" });
  });

  test("refuses another team, another app, a token not yet valid, and IAP's header", async () => {
    const { signer, identity } = await setup();
    for (const claims of [
      { ...base, email: "ada@gmail.com", iss: "https://evil.cloudflareaccess.com" },
      { ...base, email: "ada@gmail.com", aud: ["another-app"] },
      { ...base, email: "ada@gmail.com", nbf: NOW + 600 },
      { ...base, email: "ada@gmail.com", exp: NOW - 600 },
    ]) {
      expect(await identity(cfRequest(await rsSign(signer.privateKey, claims)))).toBeNull();
    }
    const token = await rsSign(signer.privateKey, { ...base, email: "ada@gmail.com" });
    expect(await identity(new Request("http://x/", { headers: { [IAP_ASSERTION_HEADER]: token } }))).toBeNull();
  });

  test("refuses an ES256 token even under a known key id (no algorithm switching)", async () => {
    const { identity } = await setup();
    const ec = await keyPair("cf1");
    expect(await identity(cfRequest(await sign(ec.privateKey, { ...base, email: "ada@gmail.com" }, { alg: "ES256", kid: "cf1" })))).toBeNull();
  });

  test("refuses a team name that is not a host label", () => {
    expect(() => cloudflareAccessIdentity({ team: "evil.example/x", audience: AUD })).toThrow("team");
  });
});
