import { createHash } from "node:crypto";
import { personSessionPrincipalId, type Person } from "@getpaseo/protocol/sharing";
import {
  verifyGoogleIdToken,
  type GoogleIdentityRefusalReason,
  type GoogleKeySource,
} from "./google-identity.js";
import {
  SharingStoreError,
  type PersonKey,
  type SharingStore,
  type SignInIdentity,
} from "./sharing-store.js";

const NONCE_BYTES = 32;
// Long enough for an account chooser and a second factor, short enough that an
// abandoned sign-in stops being an open door.
const NONCE_LIFETIME_MS = 10 * 60 * 1000;
// A nonce is outstanding only between the redirect to Google and the return, ten
// minutes at most, so these limits count sign-ins under way at once, not people.
//
// One client network, as the gateway buckets it. At this limit the bucket's own oldest
// nonce makes way for the new one, so a client can cancel only sign-ins from its own
// network and can never be locked out by requests made in its name, such as image tags
// on a page it visits. Eight lets a household or a small office start together, with
// retries, before the oldest unfinished sign-in is the one given up.
const NONCES_PER_BUCKET_LIMIT = 8;
// One gateway link carries every sign-in. At this limit and the next a new sign-in is
// refused and nothing is removed, so a flood can make others wait but cannot cancel
// them. Filling a link takes 4,096 buckets each held at its limit, about 55 requests a
// second sustained.
const NONCES_PER_LINK_LIMIT = 32768;
// Two links' worth. An entry with its index slots is a few hundred bytes, so the
// ceiling is on the order of 20 MB, reached only under attack.
const NONCES_LIMIT = 65536;
const BUCKET_LIMIT = 128;

const SESSION_TOKEN_PREFIX = "pvss";
const SESSION_SECRET_BYTES = 32;
const SESSION_TOKEN = /^pvss\.[A-Za-z0-9_-]{43}$/;
// A working day. There is no refresh, so this is also the longest a stolen token or
// a change on Google's side (a suspended or recovered account) can outlive its cause.
// Disabling a person and ending their sign-ins do not wait for it: both are read from
// the store on every use.
const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;
const SESSIONS_PER_PERSON_LIMIT = 8;
const SESSIONS_LIMIT = 4096;

// Applied before hashing, so no caller can make the daemon hash a large value.
const SECRET_INPUT_LIMIT = 128;
const LINK_ID_LIMIT = 128;

/** Why a sign-in or a session was refused. For the audit callback only. */
export type AdmissionRefusalReason =
  | "invalid_link"
  | "nonce_limit_link"
  | "nonce_limit_total"
  | "nonce_unknown"
  | "nonce_expired"
  | "nonce_wrong_link"
  | "token_refused"
  | "not_invited"
  | "invite_refused"
  | "person_disabled"
  | "store_refused"
  | "link_closed"
  | "session_unknown"
  | "session_expired"
  | "session_wrong_link"
  | "person_missing"
  | "sign_ins_ended";

/** What the audit callback receives. It never holds a nonce, a token or an email. */
export interface AdmissionRefusalEvent {
  operation: "begin_sign_in" | "complete_sign_in" | "resolve_session";
  /** The link as the daemon named it; null when the daemon passed no usable name. */
  linkId: string | null;
  reason: AdmissionRefusalReason;
  /** Set when `reason` is `token_refused`. */
  verifierReason: GoogleIdentityRefusalReason | null;
  /** Set when the refusal concerns a known person. */
  personId: string | null;
}

/**
 * The only refusal a caller sees. Every cause produces exactly this value, so the
 * gateway and the person behind it learn nothing about the roster, an invitation or
 * a session from it.
 */
export interface AdmissionRefused {
  status: "refused";
  code: "sign_in_refused";
}

export interface SignInBeginning {
  linkId: string;
  /**
   * Groups requests from one client network, such as a hash of its address. A bucket
   * holds a few sign-ins at once and gives up its own oldest for a new one, so one
   * network cannot use up the link's allowance. Chosen by the gateway, so untrusted;
   * without it only the link and overall limits apply.
   */
  bucket?: unknown;
}

export interface SignInNonce {
  status: "issued";
  /** Goes into the Google authorization request and comes back in the ID token. */
  nonce: string;
  expiresAt: string;
}

/**
 * Too many sign-ins are under way. Nothing was issued and nothing was cancelled; the
 * gateway should ask the person to try again shortly. Room returns as sign-ins finish,
 * and within the nonce lifetime at the latest.
 */
export interface SignInBusy {
  status: "busy";
}

export type SignInBeginResult = SignInNonce | SignInBusy;

export interface SignInCompletion {
  linkId: string;
  /** The values below come from the gateway and are untrusted, so not assumed strings. */
  nonce: unknown;
  idToken: unknown;
  inviteToken?: unknown;
}

export interface SignedIn {
  status: "signed_in";
  /** Shown once. Only its hash is kept. */
  sessionToken: string;
  personId: string;
  principalId: string;
  signedInAt: string;
  expiresAt: string;
  /** False when an invitation was supplied but could no longer be used by a known person. */
  redeemedInvite: boolean;
}

export type SignInResult = SignedIn | AdmissionRefused;

export interface SessionLookup {
  linkId: string;
  token: unknown;
}

export interface ActiveSession {
  status: "active";
  personId: string;
  signedInAt: string;
}

export type SessionResolution = ActiveSession | AdmissionRefused;

/** The store methods admission uses. The daemon's observed store satisfies it as is. */
export type AdmissionStore = Pick<SharingStore, "findPerson" | "recordSignIn" | "redeemInvite">;

export interface AdmissionOptions {
  /**
   * The one Google OAuth client ID the owner registered for this installation's
   * share hostname. Every ID token must name it as its sole audience. It is public,
   * not a secret; the gateway holds the matching client secret, the daemon never does.
   */
  clientId: string;
  keys: GoogleKeySource;
  /** The daemon's one store handle, so the guard's view follows every sign-in. */
  store: AdmissionStore;
  /** Milliseconds since the epoch. Must follow the system clock the store stamps with. */
  now: () => number;
  randomBytes: (size: number) => Buffer;
  onRefusal: (event: AdmissionRefusalEvent) => void;
}

export interface Admission {
  beginSignIn(request: SignInBeginning): SignInBeginResult;
  completeSignIn(request: SignInCompletion): Promise<SignInResult>;
  resolveSession(request: SessionLookup): Promise<SessionResolution>;
  /** True when the token named a live session. */
  endSession(token: unknown): boolean;
  /** The number of sessions ended. */
  endSessionsOfPerson(personId: string): number;
  /** Ends every nonce, session and sign-in in flight on a link that closed. */
  dropLink(linkId: string): void;
}

interface PendingNonce {
  linkId: string;
  /** Null when the gateway named no bucket. */
  bucketKey: string | null;
  expiresAtMs: number;
}

interface Session {
  personId: string;
  /** How the store finds the person again; the store has no lookup by person ID. */
  identity: PersonKey;
  linkId: string;
  signedInAtMs: number;
  expiresAtMs: number;
}

/** A sign-in between its nonce and its session. Closing its link cancels it. */
interface SignInInFlight {
  isCancelled: boolean;
}

interface Admitted {
  person: Person;
  redeemedInvite: boolean;
}

type Index = Map<string, Set<string>>;

/** A Map or Set of keys in insertion order. */
interface OrderedKeys {
  size: number;
  keys(): Iterable<string>;
}

const REFUSED: AdmissionRefused = Object.freeze({ status: "refused", code: "sign_in_refused" });

class Refusal extends Error {
  constructor(
    readonly reason: AdmissionRefusalReason,
    readonly verifierReason: GoogleIdentityRefusalReason | null = null,
    readonly personId: string | null = null,
  ) {
    super(reason);
    this.name = "AdmissionRefusal";
  }
}

/**
 * Turns a Google sign-in arriving through the share gateway into a person session
 * (docs/sharing.md, Gateway). The gateway is untrusted: the daemon issues the nonce,
 * verifies the ID token, consults the roster and mints the session token here. The
 * gateway only carries values between Google, the person and the daemon.
 *
 * Every nonce and session is bound to the link it was created on. `linkId` must be a
 * name the daemon gave the gateway connection itself, never a value from a message,
 * and the daemon must call `dropLink` when that connection closes.
 *
 * The limits on outstanding nonces raise the cost of blocking sign-in; they do not
 * remove the attack. Someone who controls thousands of client networks can still hold
 * a link at its limit, and everyone else is told to try again for as long as they keep
 * it up. Anyone who can make a client's browser start sign-ins can also cancel the
 * sign-ins under way on that client's own network, and only those. The other half
 * belongs to the gateway: a rate limit per network, one bucket per IPv4 address or
 * IPv6 /64, since a single host can use every address in its /64, and starting a
 * sign-in only on a deliberate navigation from its own page. A gateway that names no
 * bucket leaves only the link and overall limits.
 *
 * Nonces and sessions live in memory only, so a daemon restart signs everyone out.
 * That is the safe default: no session secret is ever written where a backup or
 * another account could read it, an update never resumes authority granted under
 * older rules, and signing in again costs one Google redirect.
 */
export function createAdmission(options: AdmissionOptions): Admission {
  const { clientId, keys, store, now, randomBytes, onRefusal } = options;
  // Both maps are keyed by the SHA-256 of the secret, and both keep insertion order.
  // Lifetimes are fixed, so the oldest entry is always the first and the first to expire.
  const nonces = new Map<string, PendingNonce>();
  const noncesByLink: Index = new Map();
  const noncesByBucket: Index = new Map();
  const sessions = new Map<string, Session>();
  const sessionsByLink: Index = new Map();
  const sessionsByPerson: Index = new Map();
  const signInsInFlight = new Map<string, Set<SignInInFlight>>();

  function removeNonce(key: string): PendingNonce | undefined {
    const pending = nonces.get(key);
    if (!pending) return undefined;
    nonces.delete(key);
    removeFromIndex(noncesByLink, pending.linkId, key);
    if (pending.bucketKey !== null) removeFromIndex(noncesByBucket, pending.bucketKey, key);
    return pending;
  }

  function removeSession(key: string): boolean {
    const session = sessions.get(key);
    if (!session) return false;
    sessions.delete(key);
    removeFromIndex(sessionsByLink, session.linkId, key);
    removeFromIndex(sessionsByPerson, session.personId, key);
    return true;
  }

  // Cheap at any size: both maps are in expiry order, so each loop stops at the first
  // live entry and the work is proportional to what actually expired.
  function removeExpired(nowMs: number): void {
    for (const [key, pending] of nonces) {
      if (pending.expiresAtMs > nowMs) break;
      removeNonce(key);
    }
    for (const [key, session] of sessions) {
      if (session.expiresAtMs > nowMs) break;
      removeSession(key);
    }
  }

  function nonceLimitReached(linkId: string): AdmissionRefusalReason | null {
    if (sizeIn(noncesByLink, linkId) >= NONCES_PER_LINK_LIMIT) return "nonce_limit_link";
    return nonces.size >= NONCES_LIMIT ? "nonce_limit_total" : null;
  }

  /**
   * Besides being spent, expiring or leaving with its link, a nonce is removed only to
   * make room for a newer one from its own bucket. Nobody can cancel a sign-in on
   * another network by starting more.
   */
  function beginSignIn(request: SignInBeginning): SignInBeginResult {
    const { linkId } = request;
    // A nonce bound to no usable link would be a daemon bug, not a refusal to explain.
    if (!isLinkId(linkId)) throw new AdmissionLinkError();
    const nowMs = now();
    removeExpired(nowMs);
    const bucketKey = bucketKeyOf(linkId, request.bucket);
    // Room is made first, so a full bucket on a full link still replaces its own.
    if (bucketKey !== null)
      evictOldest(noncesByBucket.get(bucketKey), NONCES_PER_BUCKET_LIMIT - 1, removeNonce);
    const reason = nonceLimitReached(linkId);
    if (reason !== null) {
      onRefusal({
        operation: "begin_sign_in",
        linkId,
        reason,
        verifierReason: null,
        personId: null,
      });
      return { status: "busy" };
    }
    const nonce = randomBytes(NONCE_BYTES).toString("base64url");
    const key = hashSecret(nonce);
    const expiresAtMs = nowMs + NONCE_LIFETIME_MS;
    nonces.set(key, { linkId, bucketKey, expiresAtMs });
    addToIndex(noncesByLink, linkId, key);
    if (bucketKey !== null) addToIndex(noncesByBucket, bucketKey, key);
    return { status: "issued", nonce, expiresAt: toTimestamp(expiresAtMs) };
  }

  /**
   * Spends the nonce before anything is awaited, so no outcome leaves it usable twice.
   * Another link presenting it spends nothing: the nonce stays good on its own link.
   */
  function consumeNonce(linkId: string, nonce: unknown, nowMs: number): string {
    if (!isBoundedString(nonce, SECRET_INPUT_LIMIT)) throw new Refusal("nonce_unknown");
    const key = hashSecret(nonce);
    const pending = nonces.get(key);
    if (!pending) throw new Refusal("nonce_unknown");
    if (pending.linkId !== linkId) throw new Refusal("nonce_wrong_link");
    removeNonce(key);
    if (pending.expiresAtMs <= nowMs) throw new Refusal("nonce_expired");
    return nonce;
  }

  async function redeem(inviteToken: string, identity: SignInIdentity): Promise<Person | null> {
    try {
      return (await store.redeemInvite(inviteToken, identity)).person;
    } catch (error) {
      if (error instanceof SharingStoreError && error.code === "invite_refused") return null;
      throw error;
    }
  }

  /**
   * A known person signs in with or without an invitation. One that can no longer be
   * used, such as the link they first joined with, must not lock them out, so a
   * refused invitation falls back to an ordinary sign-in.
   */
  async function admit(identity: SignInIdentity, inviteToken: unknown): Promise<Admitted> {
    const hasInvite = typeof inviteToken === "string";
    try {
      const invited = hasInvite ? await redeem(inviteToken, identity) : null;
      if (invited) return { person: invited, redeemedInvite: true };
      const known = await store.recordSignIn(identity);
      if (known) return { person: known, redeemedInvite: false };
    } catch (error) {
      if (error instanceof SharingStoreError) throw new Refusal(storeRefusalReason(error));
      throw error;
    }
    throw new Refusal(hasInvite ? "invite_refused" : "not_invited");
  }

  function mintSession(person: Person, identity: SignInIdentity, linkId: string, nowMs: number) {
    removeExpired(nowMs);
    const sessionToken = `${SESSION_TOKEN_PREFIX}.${randomBytes(SESSION_SECRET_BYTES).toString("base64url")}`;
    const key = hashSecret(sessionToken);
    const expiresAtMs = nowMs + SESSION_LIFETIME_MS;
    sessions.set(key, {
      personId: person.id,
      identity: { issuer: identity.issuer, subject: identity.subject },
      linkId,
      signedInAtMs: nowMs,
      expiresAtMs,
    });
    addToIndex(sessionsByLink, linkId, key);
    addToIndex(sessionsByPerson, person.id, key);
    evictOldest(sessionsByPerson.get(person.id), SESSIONS_PER_PERSON_LIMIT, removeSession);
    evictOldest(sessions, SESSIONS_LIMIT, removeSession);
    return { sessionToken, expiresAtMs };
  }

  async function signIn(request: SignInCompletion, inFlight: SignInInFlight): Promise<SignedIn> {
    const { linkId } = request;
    // The sign-in time is taken before the roster is consulted. An "End sign-ins" that
    // lands while this sign-in is in flight is then at or after it, and wins.
    const nowMs = now();
    const nonce = consumeNonce(linkId, request.nonce, nowMs);
    const verification = await verifyGoogleIdToken({
      token: request.idToken,
      clientId,
      nonce,
      now: new Date(nowMs),
      keys,
    });
    if (verification.status === "refused") throw new Refusal("token_refused", verification.reason);
    const { person, redeemedInvite } = await admit(verification.identity, request.inviteToken);
    // No await may follow this check: a session minted after its link closed would
    // never be ended by `dropLink`.
    if (inFlight.isCancelled) throw new Refusal("link_closed", null, person.id);
    const { sessionToken, expiresAtMs } = mintSession(person, verification.identity, linkId, nowMs);
    return {
      status: "signed_in",
      sessionToken,
      personId: person.id,
      principalId: personSessionPrincipalId(person.id),
      signedInAt: toTimestamp(nowMs),
      expiresAt: toTimestamp(expiresAtMs),
      redeemedInvite,
    };
  }

  async function completeSignIn(request: SignInCompletion): Promise<SignInResult> {
    if (!isLinkId(request.linkId)) return refuse("complete_sign_in", null, "invalid_link");
    const inFlight: SignInInFlight = { isCancelled: false };
    const onLink = signInsInFlight.get(request.linkId) ?? new Set();
    signInsInFlight.set(request.linkId, onLink.add(inFlight));
    try {
      return await signIn(request, inFlight);
    } catch (error) {
      if (error instanceof Refusal) return refuse("complete_sign_in", request.linkId, error);
      throw error;
    } finally {
      onLink.delete(inFlight);
      if (onLink.size === 0 && signInsInFlight.get(request.linkId) === onLink)
        signInsInFlight.delete(request.linkId);
    }
  }

  /**
   * Finds the session and re-reads the person from the store. That answer is never
   * cached: disabling a person or ending their sign-ins applies to the very next use.
   */
  async function activeSession(request: SessionLookup): Promise<ActiveSession> {
    const key = sessionKey(request.token);
    const session = key === null ? undefined : sessions.get(key);
    if (key === null || !session) throw new Refusal("session_unknown");
    const { personId, signedInAtMs } = session;
    if (session.expiresAtMs <= now()) {
      removeSession(key);
      throw new Refusal("session_expired", null, personId);
    }
    // The session is kept: another link presenting the token must not sign its owner out.
    if (session.linkId !== request.linkId) throw new Refusal("session_wrong_link", null, personId);

    const person = await store.findPerson(session.identity);
    const standing = person?.id === personId ? standingOf(person, signedInAtMs) : "person_missing";
    if (standing !== "enabled") {
      removeSession(key);
      throw new Refusal(standing, null, personId);
    }
    // The session may have been ended or its link dropped while the store was read.
    if (sessions.get(key) !== session) throw new Refusal("session_unknown", null, personId);
    return { status: "active", personId, signedInAt: toTimestamp(signedInAtMs) };
  }

  async function resolveSession(request: SessionLookup): Promise<SessionResolution> {
    if (!isLinkId(request.linkId)) return refuse("resolve_session", null, "invalid_link");
    try {
      return await activeSession(request);
    } catch (error) {
      if (error instanceof Refusal) return refuse("resolve_session", request.linkId, error);
      throw error;
    }
  }

  function refuse(
    operation: AdmissionRefusalEvent["operation"],
    linkId: string | null,
    cause: Refusal | AdmissionRefusalReason,
  ): AdmissionRefused {
    const refusal = typeof cause === "string" ? new Refusal(cause) : cause;
    const { reason, verifierReason, personId } = refusal;
    onRefusal({ operation, linkId, reason, verifierReason, personId });
    return REFUSED;
  }

  function endSession(token: unknown): boolean {
    const key = sessionKey(token);
    return key !== null && removeSession(key);
  }

  function endSessionsOfPerson(personId: string): number {
    const ended = [...(sessionsByPerson.get(personId) ?? [])];
    ended.forEach(removeSession);
    return ended.length;
  }

  function dropLink(linkId: string): void {
    for (const key of noncesByLink.get(linkId) ?? []) removeNonce(key);
    for (const key of sessionsByLink.get(linkId) ?? []) removeSession(key);
    for (const inFlight of signInsInFlight.get(linkId) ?? []) inFlight.isCancelled = true;
    signInsInFlight.delete(linkId);
  }

  return {
    beginSignIn,
    completeSignIn,
    resolveSession,
    endSession,
    endSessionsOfPerson,
    dropLink,
  };
}

/** The daemon named a link with something that cannot identify one. */
export class AdmissionLinkError extends Error {
  constructor() {
    super("A sign-in needs the daemon's own name for the gateway link");
    this.name = "AdmissionLinkError";
  }
}

function standingOf(
  person: Person,
  signedInAtMs: number,
): "enabled" | "person_disabled" | "sign_ins_ended" {
  if (person.disabledAt !== null) return "person_disabled";
  if (person.signInsEndedAt === null) return "enabled";
  // An unparseable time compares false and so counts as ended.
  const endedBeforeSignIn = Date.parse(person.signInsEndedAt) < signedInAtMs;
  return endedBeforeSignIn ? "enabled" : "sign_ins_ended";
}

function storeRefusalReason(error: SharingStoreError): AdmissionRefusalReason {
  if (error.code === "person_disabled") return "person_disabled";
  if (error.code === "invite_refused") return "invite_refused";
  return "store_refused";
}

/** Null for anything that cannot be a session token, decided without hashing it. */
function sessionKey(token: unknown): string | null {
  const isToken = isBoundedString(token, SECRET_INPUT_LIMIT) && SESSION_TOKEN.test(token);
  return isToken ? hashSecret(token) : null;
}

/**
 * Secrets are looked up by their SHA-256, never compared directly. The time a lookup
 * takes can then depend only on the hash of the value presented, which its sender can
 * compute anyway, and tells nothing about a stored secret. Secrets are 256 random
 * bits, so a slow hash adds nothing.
 */
function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

function isLinkId(value: unknown): value is string {
  return isBoundedString(value, LINK_ID_LIMIT);
}

function isBoundedString(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit;
}

function toTimestamp(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * Buckets are counted within a link. A value that is not a short string lands in one
 * shared bucket, so sending junk buys no extra allowance.
 */
function bucketKeyOf(linkId: string, bucket: unknown): string | null {
  if (bucket === undefined) return null;
  const name = isBoundedString(bucket, BUCKET_LIMIT) ? bucket : "";
  // The length prefix keeps a link and bucket pair from spelling another pair.
  return `${linkId.length}:${linkId}${name}`;
}

function sizeIn(index: Index, owner: string): number {
  return index.get(owner)?.size ?? 0;
}

function addToIndex(index: Index, owner: string, key: string): void {
  const keys = index.get(owner) ?? new Set();
  index.set(owner, keys.add(key));
}

function removeFromIndex(index: Index, owner: string, key: string): void {
  const keys = index.get(owner);
  if (!keys) return;
  keys.delete(key);
  if (keys.size === 0) index.delete(owner);
}

/** Removes entries from the front, which is the oldest, until the collection fits. */
function evictOldest(
  collection: OrderedKeys | undefined,
  limit: number,
  remove: (key: string) => unknown,
): void {
  if (!collection) return;
  for (const key of collection.keys()) {
    if (collection.size <= limit) return;
    remove(key);
  }
}
