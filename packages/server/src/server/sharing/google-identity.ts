import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import type { SignInIdentity } from "./sharing-store.js";

// The only URL this module ever fetches. Nothing in a token (jku, x5u, iss) is followed.
const GOOGLE_KEYS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUER = "https://accounts.google.com";
// Google documents both spellings; a person is stored under the first.
const GOOGLE_ISSUER_WITHOUT_SCHEME = "accounts.google.com";

const CLOCK_SKEW_SECONDS = 60;

// A Google ID token is about 1,200 characters. These limits are applied before any
// decoding, so a hostile gateway cannot make the daemon parse a large document.
const TOKEN_LENGTH_LIMIT = 8192;
const HEADER_LENGTH_LIMIT = 1024;
const PAYLOAD_LENGTH_LIMIT = 6144;
// A 4096-bit signature is 683 characters of base64url.
const SIGNATURE_LENGTH_LIMIT = 700;
const KEY_ID_LIMIT = 128;
const CLIENT_ID_LIMIT = 256;
const NONCE_LIMIT = 256;
const EMAIL_MIN_LENGTH = 3;
const EMAIL_LIMIT = 320;
const NAME_LIMIT = 256;
const AVATAR_URL_LIMIT = 2048;
const MINIMUM_MODULUS_BITS = 2048;

// A domain name is at most 253 characters. Uppercase and non-ASCII letters are left
// out on purpose: nothing here folds case, so a lookalike can never equal a real domain.
const HOSTED_DOMAIN = /^[a-z0-9.-]{1,253}$/;

const BASE64URL = /^[A-Za-z0-9_-]+$/;
// Empty is allowed here so an unsigned token is refused for its algorithm, by name.
const BASE64URL_OR_EMPTY = /^[A-Za-z0-9_-]*$/;
// Google documents `sub` as at most 255 ASCII characters.
const SUBJECT = /^[\x21-\x7e]{1,255}$/;

const KEYS_BODY_LIMIT = 64 * 1024;
const KEYS_COUNT_LIMIT = 16;
const KEYS_FETCH_TIMEOUT_MS = 5000;
const KEYS_LIFETIME_FLOOR_MS = 5 * 60 * 1000;
const KEYS_LIFETIME_CEILING_MS = 24 * 60 * 60 * 1000;
// Shortest gap between two downloads, whatever the reason: an unknown key ID or a
// failed download. A flood of invented key IDs costs Google one request per minute.
const KEYS_REFETCH_INTERVAL_MS = 60 * 1000;
const MAX_AGE = /(?:^|,)\s*max-age\s*=\s*(\d{1,9})\s*(?:,|$)/i;

/** Why a token was refused. For the audit log only; never shown to the person. */
export type GoogleIdentityRefusalReason =
  | "invalid_expectation"
  | "not_a_string"
  | "token_too_long"
  | "malformed_token"
  | "unsupported_algorithm"
  | "unsupported_header"
  | "missing_key_id"
  | "unknown_key_id"
  | "keys_unavailable"
  | "unusable_key"
  | "bad_signature"
  | "wrong_issuer"
  | "wrong_audience"
  | "wrong_authorized_party"
  | "invalid_time_claims"
  | "expired"
  | "issued_in_future"
  | "not_yet_valid"
  | "wrong_nonce"
  | "invalid_subject"
  | "email_missing"
  | "email_unverified";

interface VerifiedSignIn {
  identity: SignInIdentity;
  /**
   * The Google Workspace or Cloud Identity domain the account belongs to, from the
   * `hd` claim. Null for a personal account, and for a value that is not a plain
   * lowercase ASCII domain.
   *
   * Reported, not enforced. An allowlist by domain would need to compare this value
   * exactly and refuse null. It must not use the part of the email after the `@`: a
   * personal Google account can carry an address at any domain. It would be decided
   * in the daemon, because the `hd` parameter the gateway can add to the Google
   * request only filters the account chooser and the person can remove it.
   */
  hostedDomain: string | null;
}

export interface GoogleIdentityVerified extends VerifiedSignIn {
  status: "verified";
}

export interface GoogleIdentityRefused {
  status: "refused";
  /** The one code a caller may show. It says nothing about which rule failed. */
  code: "sign_in_refused";
  reason: GoogleIdentityRefusalReason;
}

export type GoogleIdentityResult = GoogleIdentityVerified | GoogleIdentityRefused;

export type GoogleKeyLookup =
  | { status: "found"; key: KeyObject }
  /** The current key set has no such key. */
  | { status: "unknown" }
  /** The key set could not be read, so nothing can be said about the key. */
  | { status: "unavailable" };

export interface GoogleKeySource {
  getKey(kid: string): Promise<GoogleKeyLookup>;
}

export interface GoogleIdTokenCheck {
  /** The raw ID token as the gateway forwarded it. Untrusted, so not assumed a string. */
  token: unknown;
  /** The OAuth client ID the token must have been issued to. */
  clientId: string;
  /** The single-use nonce the daemon issued for this sign-in. */
  nonce: string;
  now: Date;
  keys: GoogleKeySource;
}

interface Expectation {
  clientId: string;
  nonce: string;
  nowSeconds: number;
}

interface CompactToken {
  header: string;
  payload: string;
  signature: string;
}

type JsonObject = Record<string, unknown>;

class Refusal extends Error {
  constructor(readonly reason: GoogleIdentityRefusalReason) {
    super(reason);
    this.name = "GoogleIdentityRefusal";
  }
}

/**
 * Verifies a Google OpenID Connect ID token and returns the sign-in it proves
 * (docs/sharing.md, Gateway). The gateway that forwards the token is untrusted, so
 * every rule is checked here and nothing from the token is trusted before its signature.
 *
 * The caller owns the nonce: it must issue one per sign-in and spend it on first use,
 * whatever the result. This function only compares it.
 */
export async function verifyGoogleIdToken(
  check: GoogleIdTokenCheck,
): Promise<GoogleIdentityResult> {
  try {
    return { status: "verified", ...(await verifiedSignIn(check)) };
  } catch (error) {
    if (error instanceof Refusal)
      return { status: "refused", code: "sign_in_refused", reason: error.reason };
    throw error;
  }
}

async function verifiedSignIn(check: GoogleIdTokenCheck): Promise<VerifiedSignIn> {
  const expectation = readExpectation(check);
  const token = splitToken(check.token);
  const kid = readKeyId(token.header);
  const key = await findKey(check.keys, kid);
  if (!hasValidSignature(token, key)) throw new Refusal("bad_signature");
  const claims = decodeObject(token.payload);
  checkClaims(claims, expectation);
  return { identity: readIdentity(claims), hostedDomain: readHostedDomain(claims) };
}

/**
 * An empty client ID or nonce would compare equal to nothing a token can carry, but
 * refusing here keeps a daemon bug from ever looking like a token problem.
 */
function readExpectation(check: GoogleIdTokenCheck): Expectation {
  const nowMs = check.now.getTime();
  const hasClientId = isBoundedString(check.clientId, CLIENT_ID_LIMIT);
  const hasNonce = isBoundedString(check.nonce, NONCE_LIMIT);
  if (!hasClientId || !hasNonce || !Number.isFinite(nowMs))
    throw new Refusal("invalid_expectation");
  return { clientId: check.clientId, nonce: check.nonce, nowSeconds: nowMs / 1000 };
}

function splitToken(token: unknown): CompactToken {
  if (typeof token !== "string") throw new Refusal("not_a_string");
  if (token.length > TOKEN_LENGTH_LIMIT) throw new Refusal("token_too_long");
  const [header, payload, signature, ...rest] = token.split(".");
  if (header === undefined || payload === undefined || signature === undefined)
    throw new Refusal("malformed_token");
  if (rest.length > 0) throw new Refusal("malformed_token");
  const isTooLong =
    header.length > HEADER_LENGTH_LIMIT ||
    payload.length > PAYLOAD_LENGTH_LIMIT ||
    signature.length > SIGNATURE_LENGTH_LIMIT;
  if (isTooLong) throw new Refusal("token_too_long");
  const isBase64Url =
    BASE64URL.test(header) && BASE64URL.test(payload) && BASE64URL_OR_EMPTY.test(signature);
  if (!isBase64Url) throw new Refusal("malformed_token");
  return { header, payload, signature };
}

/** Settles the algorithm and key ID from the header before any key is looked up. */
function readKeyId(headerSegment: string): string {
  const header = decodeObject(headerSegment);
  if (header.alg !== "RS256") throw new Refusal("unsupported_algorithm");
  // RFC 7515: a token naming critical extensions this verifier does not implement is invalid.
  if (header.crit !== undefined) throw new Refusal("unsupported_header");
  if (!isBoundedString(header.kid, KEY_ID_LIMIT)) throw new Refusal("missing_key_id");
  return header.kid;
}

async function findKey(keys: GoogleKeySource, kid: string): Promise<KeyObject> {
  const lookup = await keys.getKey(kid);
  if (lookup.status === "unknown") throw new Refusal("unknown_key_id");
  if (lookup.status === "unavailable") throw new Refusal("keys_unavailable");
  // Checked for every key source: a secret or non-RSA key here would reopen the
  // algorithm confusion that pinning RS256 closes.
  if (!isStrongRsaPublicKey(lookup.key)) throw new Refusal("unusable_key");
  return lookup.key;
}

function isStrongRsaPublicKey(key: KeyObject): boolean {
  if (key.type !== "public" || key.asymmetricKeyType !== "rsa") return false;
  const modulusBits = key.asymmetricKeyDetails?.modulusLength;
  return modulusBits !== undefined && modulusBits >= MINIMUM_MODULUS_BITS;
}

function hasValidSignature(token: CompactToken, key: KeyObject): boolean {
  const signed = Buffer.from(`${token.header}.${token.payload}`, "ascii");
  const signature = Buffer.from(token.signature, "base64url");
  return verify("RSA-SHA256", signed, key, signature);
}

function checkClaims(claims: JsonObject, expectation: Expectation): void {
  const { clientId, nonce, nowSeconds } = expectation;
  if (claims.iss !== GOOGLE_ISSUER && claims.iss !== GOOGLE_ISSUER_WITHOUT_SCHEME)
    throw new Refusal("wrong_issuer");
  if (!isSoleAudience(claims.aud, clientId)) throw new Refusal("wrong_audience");
  // Google sets azp to the requesting client. A different one means the token was
  // obtained by another application, even when the audience matches.
  if (claims.azp !== undefined && claims.azp !== clientId)
    throw new Refusal("wrong_authorized_party");

  const expiresAt = readTime(claims.exp);
  const issuedAt = readTime(claims.iat);
  if (nowSeconds >= expiresAt + CLOCK_SKEW_SECONDS) throw new Refusal("expired");
  if (issuedAt > nowSeconds + CLOCK_SKEW_SECONDS) throw new Refusal("issued_in_future");
  if (claims.nbf !== undefined && readTime(claims.nbf) > nowSeconds + CLOCK_SKEW_SECONDS)
    throw new Refusal("not_yet_valid");

  const tokenNonce = claims.nonce;
  if (!isBoundedString(tokenNonce, NONCE_LIMIT) || !isSameSecret(tokenNonce, nonce))
    throw new Refusal("wrong_nonce");
}

/**
 * A token for several audiences is refused outright, with or without a matching azp:
 * Google issues ID tokens for one client, and any other audience could replay it here.
 */
function isSoleAudience(audience: unknown, clientId: string): boolean {
  if (audience === clientId) return true;
  return Array.isArray(audience) && audience.length === 1 && audience[0] === clientId;
}

function readTime(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Refusal("invalid_time_claims");
  return value;
}

/** Hashing first gives equal lengths, so the comparison leaks neither content nor length. */
function isSameSecret(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left, "utf8").digest();
  const rightDigest = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function readIdentity(claims: JsonObject): SignInIdentity {
  const { sub, email, name, picture } = claims;
  if (typeof sub !== "string" || !SUBJECT.test(sub)) throw new Refusal("invalid_subject");
  if (!isBoundedString(email, EMAIL_LIMIT) || email.length < EMAIL_MIN_LENGTH)
    throw new Refusal("email_missing");
  // Only the JSON boolean counts. The string "true" belongs to other Google endpoints.
  if (claims.email_verified !== true) throw new Refusal("email_unverified");
  return {
    provider: "google",
    issuer: GOOGLE_ISSUER,
    subject: sub,
    email,
    emailVerified: true,
    // Display data is optional: an absent or oversized value is dropped, not refused,
    // and the store falls back to the email address for a blank name.
    displayName: isBoundedString(name, NAME_LIMIT) ? name : "",
    avatarUrl: isBoundedString(picture, AVATAR_URL_LIMIT) ? picture : null,
  };
}

function readHostedDomain(claims: JsonObject): string | null {
  const { hd } = claims;
  return typeof hd === "string" && HOSTED_DOMAIN.test(hd) ? hd : null;
}

function isBoundedString(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit;
}

function decodeObject(segment: string): JsonObject {
  const decoded = parseJson(Buffer.from(segment, "base64url").toString("utf8"));
  if (!isJsonObject(decoded)) throw new Refusal("malformed_token");
  return decoded;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface GoogleKeysResponse {
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export interface GoogleKeysRequest {
  signal: AbortSignal;
  /** A redirect would be a second URL, so it is an error. */
  redirect: "error";
}

/** The part of `fetch` the key cache uses; the platform `fetch` satisfies it. */
export type GoogleKeysFetch = (
  url: string,
  request: GoogleKeysRequest,
) => Promise<GoogleKeysResponse>;

export interface GoogleKeyCacheOptions {
  fetch: GoogleKeysFetch;
  /** Milliseconds since the epoch. */
  now: () => number;
}

const KeySetSchema = z.object({ keys: z.array(z.unknown()).max(KEYS_COUNT_LIMIT) });

const RsaSigningKeySchema = z.object({
  kty: z.literal("RSA"),
  kid: z.string().min(1).max(KEY_ID_LIMIT),
  n: z.string().min(1),
  e: z.string().min(1),
  use: z.literal("sig").optional(),
  alg: z.literal("RS256").optional(),
});

/**
 * Google's signing keys, downloaded from one fixed URL and kept for as long as
 * Cache-Control allows, within a floor and a ceiling.
 *
 * It fails closed. Expired keys are never served, so a caller that can block the
 * download cannot keep a key Google has withdrawn alive past the ceiling.
 */
export function createGoogleKeyCache(options: GoogleKeyCacheOptions): GoogleKeySource {
  let keys = new Map<string, KeyObject>();
  let expiresAt = Number.NEGATIVE_INFINITY;
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  let download: Promise<boolean> | null = null;

  async function downloadKeys(): Promise<boolean> {
    const response = await requestKeys(options.fetch);
    if (response === null) return false;
    const downloaded = parseKeySet(response.body);
    if (downloaded.size === 0) return false;
    keys = downloaded;
    expiresAt = options.now() + lifetimeMs(response.cacheControl);
    return true;
  }

  /** Concurrent lookups share one download. */
  function refresh(): Promise<boolean> {
    if (download === null) {
      lastAttemptAt = options.now();
      download = downloadKeys().finally(() => {
        download = null;
      });
    }
    return download;
  }

  async function getKey(kid: string): Promise<GoogleKeyLookup> {
    const isFresh = options.now() < expiresAt;
    const cached = isFresh ? keys.get(kid) : undefined;
    if (cached) return { status: "found", key: cached };

    const isDownloading = download !== null;
    const isIntervalOver = options.now() - lastAttemptAt >= KEYS_REFETCH_INTERVAL_MS;
    if (!isDownloading && !isIntervalOver)
      return isFresh ? { status: "unknown" } : { status: "unavailable" };

    if (!(await refresh())) return { status: "unavailable" };
    const key = keys.get(kid);
    return key ? { status: "found", key } : { status: "unknown" };
  }

  return { getKey };
}

interface KeysDownload {
  body: string;
  cacheControl: string | null;
}

async function requestKeys(fetchKeys: GoogleKeysFetch): Promise<KeysDownload | null> {
  try {
    const response = await fetchKeys(GOOGLE_KEYS_URL, {
      redirect: "error",
      signal: AbortSignal.timeout(KEYS_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return { body: await response.text(), cacheControl: response.headers.get("cache-control") };
  } catch {
    // Network failures, timeouts and refused redirects arrive as assorted error types.
    // All of them mean the same thing here: there are no keys to trust.
    return null;
  }
}

function parseKeySet(body: string): Map<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  if (body.length > KEYS_BODY_LIMIT) return keys;
  const keySet = KeySetSchema.safeParse(parseJson(body));
  if (!keySet.success) return keys;
  // One entry this verifier cannot use, such as a future key type, must not discard the rest.
  for (const entry of keySet.data.keys) {
    const jwk = RsaSigningKeySchema.safeParse(entry);
    const key = jwk.success ? publicKeyOrNull(jwk.data.n, jwk.data.e) : null;
    if (jwk.success && key) keys.set(jwk.data.kid, key);
  }
  return keys;
}

/** Only the public members are passed on, so a stray private member cannot make a private key. */
function publicKeyOrNull(n: string, e: string): KeyObject | null {
  try {
    return createPublicKey({ format: "jwk", key: { kty: "RSA", n, e } });
  } catch {
    // node:crypto throws for a modulus or exponent it cannot use; the entry is skipped.
    return null;
  }
}

function lifetimeMs(cacheControl: string | null): number {
  const maxAge = cacheControl === null ? null : MAX_AGE.exec(cacheControl);
  if (!maxAge) return KEYS_LIFETIME_FLOOR_MS;
  const requestedMs = Number(maxAge[1]) * 1000;
  return Math.min(Math.max(requestedMs, KEYS_LIFETIME_FLOOR_MS), KEYS_LIFETIME_CEILING_MS);
}
