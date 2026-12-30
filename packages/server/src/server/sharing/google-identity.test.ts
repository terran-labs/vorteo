import { createHmac, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, expectTypeOf, test } from "vitest";
import {
  createGoogleKeyCache,
  verifyGoogleIdToken,
  type GoogleKeyLookup,
  type GoogleKeySource,
  type GoogleKeysFetch,
} from "./google-identity.js";

const KEYS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const CLIENT_ID = "1234567890-abc.apps.googleusercontent.com";
const NONCE = "nonce-issued-by-the-daemon";
const KID = "google-key-1";
const WEAK_KID = "weak-key";
const NOW = new Date("2026-12-24T12:00:00.000Z");
const NOW_SECONDS = NOW.getTime() / 1000;
const MINUTE_MS = 60 * 1000;

const google = generateKeyPairSync("rsa", { modulusLength: 2048 });
const attacker = generateKeyPairSync("rsa", { modulusLength: 2048 });
const weak = generateKeyPairSync("rsa", { modulusLength: 1024 });

type Json = Record<string, unknown>;

const CLAIMS: Json = {
  iss: "https://accounts.google.com",
  aud: CLIENT_ID,
  azp: CLIENT_ID,
  sub: "110169484474386276334",
  email: "ana@example.com",
  email_verified: true,
  name: "Ana Example",
  picture: "https://lh3.googleusercontent.com/a/ana",
  nonce: NONCE,
  iat: NOW_SECONDS - 10,
  exp: NOW_SECONDS + 3590,
};

interface TokenParts {
  claims?: Json;
  header?: Json;
  key?: KeyObject;
}

const encode = (value: Json) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A token like Google's, with any claim or header replaced; `undefined` removes one. */
function signedToken(parts: TokenParts = {}): string {
  const header = encode({ alg: "RS256", kid: KID, typ: "JWT", ...parts.header });
  const payload = encode({ ...CLAIMS, ...parts.claims });
  const signed = `${header}.${payload}`;
  const signature = sign("RSA-SHA256", Buffer.from(signed), parts.key ?? google.privateKey);
  return `${signed}.${signature.toString("base64url")}`;
}

/** The classic confusion: an HMAC keyed with the public key a verifier already holds. */
function hmacToken(): string {
  const signed = `${encode({ alg: "HS256", kid: KID })}.${encode(CLAIMS)}`;
  const secret = google.publicKey.export({ type: "spki", format: "pem" });
  return `${signed}.${createHmac("sha256", secret).update(signed).digest("base64url")}`;
}

function unsignedToken(): string {
  return `${encode({ alg: "none", kid: KID })}.${encode(CLAIMS)}.`;
}

interface CountingKeys extends GoogleKeySource {
  lookups: string[];
}

function staticKeys(): CountingKeys {
  const known = new Map([
    [KID, google.publicKey],
    [WEAK_KID, weak.publicKey],
  ]);
  const lookups: string[] = [];
  return {
    lookups,
    async getKey(kid): Promise<GoogleKeyLookup> {
      lookups.push(kid);
      const key = known.get(kid);
      return key ? { status: "found", key } : { status: "unknown" };
    },
  };
}

function verify(token: unknown, keys: GoogleKeySource = staticKeys()) {
  return verifyGoogleIdToken({ token, clientId: CLIENT_ID, nonce: NONCE, now: NOW, keys });
}

describe("verifyGoogleIdToken", () => {
  test("returns the sign-in a valid token proves", async () => {
    expect(await verify(signedToken())).toEqual({
      status: "verified",
      identity: {
        provider: "google",
        issuer: "https://accounts.google.com",
        subject: "110169484474386276334",
        email: "ana@example.com",
        emailVerified: true,
        displayName: "Ana Example",
        avatarUrl: "https://lh3.googleusercontent.com/a/ana",
      },
      hostedDomain: null,
    });
  });

  test.each<[string, unknown, string | null]>([
    ["a Workspace domain", "example.com", "example.com"],
    ["a domain with uppercase letters", "Example.com", null],
    ["a domain with a lookalike letter", "ex\u0430mple.com", null],
    ["an oversized domain", `${"a".repeat(254)}.com`, null],
    ["a domain that is not a string", 42, null],
  ])("reports %s as the hosted domain it can vouch for", async (_name, hd, hostedDomain) => {
    const result = await verify(signedToken({ claims: { hd } }));
    expect(result).toMatchObject({ status: "verified", hostedDomain });
  });

  test.each<[string, Json]>([
    ["the issuer spelled without a scheme", { iss: "accounts.google.com" }],
    ["a single-element audience list", { aud: [CLIENT_ID] }],
    ["no authorized party", { azp: undefined }],
    ["an expiry inside the clock skew", { exp: NOW_SECONDS - 30 }],
    ["an issue time inside the clock skew", { iat: NOW_SECONDS + 30 }],
  ])("accepts %s", async (_name, claims) => {
    const result = await verify(signedToken({ claims }));
    expect(result).toMatchObject({
      status: "verified",
      identity: { issuer: "https://accounts.google.com", subject: CLAIMS.sub },
    });
  });

  test("drops optional display data it cannot use", async () => {
    const claims = { name: undefined, picture: 42 };
    expect(await verify(signedToken({ claims }))).toMatchObject({
      identity: { displayName: "", avatarUrl: null },
    });
  });

  test.each<[string, () => unknown, string]>([
    ["an unsigned token", unsignedToken, "unsupported_algorithm"],
    ["an HMAC keyed with the public key", hmacToken, "unsupported_algorithm"],
    ["a non-string", () => 42, "not_a_string"],
    ["null", () => null, "not_a_string"],
    ["a list holding a token", () => [signedToken()], "not_a_string"],
    ["an oversized token", () => "a".repeat(9000), "token_too_long"],
    ["two segments", () => "abc.def", "malformed_token"],
    ["a header that is not JSON", () => `bm90.${encode(CLAIMS)}.c2ln`, "malformed_token"],
    ["no key ID", () => signedToken({ header: { kid: undefined } }), "missing_key_id"],
    [
      "an oversized key ID",
      () => signedToken({ header: { kid: "k".repeat(200) } }),
      "missing_key_id",
    ],
    [
      "a critical header",
      () => signedToken({ header: { crit: ["b64"], b64: false } }),
      "unsupported_header",
    ],
  ])("refuses %s without asking for a key", async (_name, token, reason) => {
    const keys = staticKeys();
    expect(await verify(token(), keys)).toEqual({
      status: "refused",
      code: "sign_in_refused",
      reason,
    });
    expect(keys.lookups).toEqual([]);
  });

  test.each<[string, TokenParts, string]>([
    ["an unknown key ID", { header: { kid: "rotated-away" } }, "unknown_key_id"],
    ["another key's signature", { key: attacker.privateKey }, "bad_signature"],
    ["a weak key", { header: { kid: WEAK_KID }, key: weak.privateKey }, "unusable_key"],
    [
      "a lookalike issuer",
      { claims: { iss: "https://accounts.google.com.example" } },
      "wrong_issuer",
    ],
    ["another client's audience", { claims: { aud: "other.apps.example" } }, "wrong_audience"],
    [
      "several audiences, even with a matching authorized party",
      { claims: { aud: [CLIENT_ID, "other.apps.example"], azp: CLIENT_ID } },
      "wrong_audience",
    ],
    [
      "another authorized party",
      { claims: { azp: "other.apps.example" } },
      "wrong_authorized_party",
    ],
    ["an expired token", { claims: { exp: NOW_SECONDS - 61 } }, "expired"],
    ["a token from the future", { claims: { iat: NOW_SECONDS + 61 } }, "issued_in_future"],
    ["a token not yet valid", { claims: { nbf: NOW_SECONDS + 61 } }, "not_yet_valid"],
    ["an expiry that is not a number", { claims: { exp: "9999999999" } }, "invalid_time_claims"],
    ["another sign-in's nonce", { claims: { nonce: "another-nonce" } }, "wrong_nonce"],
    ["no nonce", { claims: { nonce: undefined } }, "wrong_nonce"],
    ["no subject", { claims: { sub: undefined } }, "invalid_subject"],
    ["an oversized subject", { claims: { sub: "9".repeat(256) } }, "invalid_subject"],
    ["no email", { claims: { email: undefined } }, "email_missing"],
    ["an unverified email", { claims: { email_verified: false } }, "email_unverified"],
    [
      "a verified flag that is a string",
      { claims: { email_verified: "true" } },
      "email_unverified",
    ],
    ["an oversized claim", { claims: { name: "n".repeat(6000) } }, "token_too_long"],
  ])("refuses %s", async (_name, parts, reason) => {
    expect(await verify(signedToken(parts))).toEqual({
      status: "refused",
      code: "sign_in_refused",
      reason,
    });
  });

  test("refuses a payload changed after signing", async () => {
    const [header, , signature] = signedToken().split(".");
    const forged = encode({ ...CLAIMS, sub: "someone-else" });
    expect(await verify(`${header}.${forged}.${signature}`)).toMatchObject({
      reason: "bad_signature",
    });
  });

  test("refuses when the daemon supplies no nonce, even if the token has none", async () => {
    const result = await verifyGoogleIdToken({
      token: signedToken({ claims: { nonce: undefined } }),
      clientId: CLIENT_ID,
      nonce: "",
      now: NOW,
      keys: staticKeys(),
    });
    expect(result).toMatchObject({ status: "refused", reason: "invalid_expectation" });
  });
});

interface FakeGoogle {
  fetch: GoogleKeysFetch;
  now: () => number;
  requests: string[];
  clockMs: number;
  body: string;
  cacheControl: string | null;
  ok: boolean;
  isOffline: boolean;
}

function jwk(kid: string, key: KeyObject): Json {
  return { ...key.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" };
}

const KEY_SET = JSON.stringify({ keys: [jwk(KID, google.publicKey)] });

function fakeGoogle(): FakeGoogle {
  const fake: FakeGoogle = {
    requests: [],
    clockMs: 0,
    body: KEY_SET,
    cacheControl: "public, max-age=3600, must-revalidate",
    ok: true,
    isOffline: false,
    now: () => fake.clockMs,
    async fetch(url) {
      fake.requests.push(url);
      if (fake.isOffline) throw new TypeError("fetch failed");
      const { body, cacheControl } = fake;
      const header = (name: string) =>
        name.toLowerCase() === "cache-control" ? cacheControl : null;
      return { ok: fake.ok, headers: { get: header }, text: async () => body };
    },
  };
  return fake;
}

describe("createGoogleKeyCache", () => {
  test("the platform fetch fits", () => {
    expectTypeOf(fetch).toExtend<GoogleKeysFetch>();
  });

  test("verifies with downloaded keys and never fetches a URL named by a token", async () => {
    const fake = fakeGoogle();
    const keys = createGoogleKeyCache(fake);
    const header = { jku: "https://attacker.example/keys", x5u: "https://attacker.example/cert" };
    const tokens = [signedToken({ header }), signedToken({ header }), signedToken()];

    const results = await Promise.all(tokens.map((token) => verify(token, keys)));
    const later = await verify(signedToken(), keys);

    expect([...results, later].map((result) => result.status)).toEqual(Array(4).fill("verified"));
    expect(fake.requests).toEqual([KEYS_URL]);
  });

  test("refetches at most once per interval for unknown key IDs", async () => {
    const fake = fakeGoogle();
    const keys = createGoogleKeyCache(fake);
    await keys.getKey(KID);
    fake.clockMs += MINUTE_MS;

    const flood = Array.from({ length: 25 }, (_, index) => keys.getKey(`bogus-${index}`));
    const afterFlood = await keys.getKey("bogus-later");
    expect((await Promise.all(flood)).every((lookup) => lookup.status === "unknown")).toBe(true);
    expect(afterFlood.status).toBe("unknown");
    expect(fake.requests).toHaveLength(2);

    fake.clockMs += MINUTE_MS - 1;
    await keys.getKey("bogus-still-limited");
    expect(fake.requests).toHaveLength(2);

    fake.clockMs += 1;
    fake.body = JSON.stringify({ keys: [jwk("rotated-in", google.publicKey)] });
    expect((await keys.getKey("rotated-in")).status).toBe("found");
    expect(fake.requests).toHaveLength(3);
  });

  test.each<[string | null, number]>([
    ["public, max-age=3600, must-revalidate", 3600],
    ["max-age=1", 300],
    ["max-age=999999999", 86400],
    ["no-store", 300],
    [null, 300],
  ])("keeps keys for Cache-Control %s within its floor and ceiling", async (header, seconds) => {
    const fake = fakeGoogle();
    fake.cacheControl = header;
    const keys = createGoogleKeyCache(fake);
    await keys.getKey(KID);

    fake.clockMs = seconds * 1000 - 1;
    expect((await keys.getKey(KID)).status).toBe("found");
    expect(fake.requests).toHaveLength(1);

    fake.clockMs = seconds * 1000;
    expect((await keys.getKey(KID)).status).toBe("found");
    expect(fake.requests).toHaveLength(2);
  });

  test.each<[string, Partial<FakeGoogle>]>([
    ["Google cannot be reached", { isOffline: true }],
    ["Google answers with an error", { ok: false }],
    ["the body is not JSON", { body: "<html>" }],
    ["the body is oversized", { body: JSON.stringify({ keys: [], pad: "x".repeat(70000) }) }],
    ["no key is usable", { body: JSON.stringify({ keys: [{ kty: "EC", kid: KID }] }) }],
  ])("serves nothing and waits out the interval when %s", async (_name, failure) => {
    const fake = Object.assign(fakeGoogle(), failure);
    const keys = createGoogleKeyCache(fake);

    expect(await verify(signedToken(), keys)).toMatchObject({ reason: "keys_unavailable" });
    expect(await keys.getKey(KID)).toEqual({ status: "unavailable" });
    expect(fake.requests).toHaveLength(1);

    Object.assign(fake, { isOffline: false, ok: true, body: KEY_SET });
    fake.clockMs += MINUTE_MS;
    expect((await verify(signedToken(), keys)).status).toBe("verified");
    expect(fake.requests).toHaveLength(2);
  });

  test("stops serving keys once they expire and Google cannot be reached", async () => {
    const fake = fakeGoogle();
    const keys = createGoogleKeyCache(fake);
    await keys.getKey(KID);

    fake.isOffline = true;
    fake.clockMs = 3600 * 1000;
    expect(await keys.getKey(KID)).toEqual({ status: "unavailable" });
  });
});
