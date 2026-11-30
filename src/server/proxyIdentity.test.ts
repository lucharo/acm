// Who a request is from behind an identity-aware proxy (ADR-0007): a plain header,
// or Google Cloud IAP's signed assertion, which must verify against the published
// key, the expected audience and issuer, and the clock.
import { describe, expect, test } from "bun:test";
import {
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
