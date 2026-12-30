import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  createAdmission,
  type Admission,
  type AdmissionRefusalEvent,
  type SessionLookup,
  type SignedIn,
  type SignInNonce,
  type SignInCompletion,
} from "./admission.js";
import type { GoogleKeySource } from "./google-identity.js";
import { SharingState } from "./person-session-wiring.js";
import { SharingStore, type IssuingAuthority } from "./sharing-store.js";

const CLIENT_ID = "1234567890-abc.apps.googleusercontent.com";
const KID = "google-key-1";
const OWNER: IssuingAuthority = { principalId: "owner", canIssue: () => true };
const LINK = "link-a";
const OTHER_LINK = "link-b";
const HOUR_MS = 60 * 60 * 1000;
const REFUSED = { status: "refused", code: "sign_in_refused" };

const google = generateKeyPairSync("rsa", { modulusLength: 2048 });
const GOOGLE_KEYS: GoogleKeySource = {
  getKey: async (kid) =>
    kid === KID ? { status: "found", key: google.publicKey } : { status: "unknown" },
};

interface Guest {
  sub: string;
  email: string;
}

const ANA: Guest = { sub: "1001", email: "ana@example.com" };
const BEN: Guest = { sub: "1002", email: "ben@example.com" };

interface Harness {
  admission: Admission;
  store: SharingStore;
  /** Starts at the real time, because the store stamps its records with the system clock. */
  clock: { ms: number };
  refusals: AdmissionRefusalEvent[];
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temporaryHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "sharing-admission-"));
  dirs.push(dir);
  return dir;
}

function harness(
  keys: GoogleKeySource = GOOGLE_KEYS,
  store: SharingStore = new SharingStore(temporaryHome()),
): Harness {
  const clock = { ms: Date.now() };
  const refusals: AdmissionRefusalEvent[] = [];
  const admission = createAdmission({
    clientId: CLIENT_ID,
    keys,
    store,
    now: () => clock.ms,
    randomBytes,
    onRefusal: (event) => refusals.push(event),
  });
  return { admission, store, clock, refusals };
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function idToken(h: Harness, guest: Guest, nonce: string, claims: object = {}): string {
  const nowSeconds = Math.floor(h.clock.ms / 1000);
  const payload = encode({
    iss: "https://accounts.google.com",
    aud: CLIENT_ID,
    azp: CLIENT_ID,
    sub: guest.sub,
    email: guest.email,
    email_verified: true,
    name: guest.email,
    nonce,
    iat: nowSeconds - 5,
    exp: nowSeconds + 3600,
    ...claims,
  });
  const signed = `${encode({ alg: "RS256", kid: KID, typ: "JWT" })}.${payload}`;
  const signature = sign("RSA-SHA256", Buffer.from(signed), google.privateKey);
  return `${signed}.${signature.toString("base64url")}`;
}

async function invitation(h: Harness): Promise<string> {
  const { token } = await h.store.createInvite(
    {
      place: { kind: "workspace", id: "ws-1" },
      capabilities: ["place.read", "thread.read"],
      preset: null,
      groupId: null,
      emailAllowlist: null,
      expiresAt: new Date(Date.now() + HOUR_MS).toISOString(),
      maxUses: 5,
    },
    OWNER,
  );
  return token;
}

/** A nonce the service agreed to issue; a test that expects "busy" asks the service itself. */
function begin(h: Harness, linkId: string = LINK, bucket?: unknown): SignInNonce {
  const beginning = h.admission.beginSignIn({ linkId, bucket });
  if (beginning.status !== "issued") throw new Error(`no nonce issued: ${lastReason(h)}`);
  return beginning;
}

/** A complete, valid request for a fresh nonce on the given link. */
function completion(h: Harness, guest: Guest, linkId: string = LINK): SignInCompletion {
  const { nonce } = begin(h, linkId);
  return { linkId, nonce, idToken: idToken(h, guest, nonce) };
}

async function signedIn(h: Harness, request: SignInCompletion): Promise<SignedIn> {
  const result = await h.admission.completeSignIn(request);
  if (result.status !== "signed_in") throw new Error(`sign-in refused: ${lastReason(h)}`);
  return result;
}

/** Admits a guest through an invitation, the only way a person comes to exist. */
async function joined(h: Harness, guest: Guest, linkId: string = LINK): Promise<SignedIn> {
  const inviteToken = await invitation(h);
  return signedIn(h, { ...completion(h, guest, linkId), inviteToken });
}

function lastReason(h: Harness): string | undefined {
  return h.refusals.at(-1)?.reason;
}

describe("signing in", () => {
  test("admits a person through an invitation, then without one", async () => {
    const h = harness();
    const { nonce, expiresAt } = begin(h);
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(expiresAt)).toBe(h.clock.ms + 10 * 60 * 1000);

    const first = await joined(h, ANA);
    expect(first).toMatchObject({
      principalId: `person:${first.personId}`,
      signedInAt: new Date(h.clock.ms).toISOString(),
      expiresAt: new Date(h.clock.ms + 12 * HOUR_MS).toISOString(),
      redeemedInvite: true,
    });
    expect(first.sessionToken).toMatch(/^pvss\.[A-Za-z0-9_-]{43}$/);

    const second = await signedIn(h, completion(h, ANA));
    expect(second).toMatchObject({ personId: first.personId, redeemedInvite: false });
    expect(second.sessionToken).not.toBe(first.sessionToken);

    for (const { sessionToken } of [first, second])
      expect(await h.admission.resolveSession({ linkId: LINK, token: sessionToken })).toEqual({
        status: "active",
        personId: first.personId,
        signedInAt: first.signedInAt,
      });
    expect(h.refusals).toEqual([]);
  });

  test("lets a known person in when the invitation they present cannot be used", async () => {
    const h = harness();
    const first = await joined(h, ANA);
    const stale = { ...completion(h, ANA), inviteToken: "pvsi.0000000000000000.stale" };
    expect(await signedIn(h, stale)).toMatchObject({
      personId: first.personId,
      redeemedInvite: false,
    });
  });

  interface Refusal {
    name: string;
    reason: string;
    verifierReason?: string;
    arrange(h: Harness): Promise<SignInCompletion>;
  }

  const REFUSALS: Refusal[] = [
    {
      name: "a nonce already spent on a sign-in",
      reason: "nonce_unknown",
      arrange: async (h) => {
        const request = { ...completion(h, ANA), inviteToken: await invitation(h) };
        await signedIn(h, request);
        return request;
      },
    },
    {
      name: "a nonce already spent on a refused token",
      reason: "nonce_unknown",
      arrange: async (h) => {
        await joined(h, ANA);
        const request = completion(h, ANA);
        await h.admission.completeSignIn({ ...request, idToken: "not-a-token" });
        return request;
      },
    },
    {
      name: "a nonce issued on another link",
      reason: "nonce_wrong_link",
      arrange: async (h) => {
        await joined(h, ANA);
        return { ...completion(h, ANA, OTHER_LINK), linkId: LINK };
      },
    },
    {
      name: "an expired nonce",
      reason: "nonce_expired",
      arrange: async (h) => {
        await joined(h, ANA);
        const { nonce } = begin(h);
        h.clock.ms += 10 * 60 * 1000;
        return { linkId: LINK, nonce, idToken: idToken(h, ANA, nonce) };
      },
    },
    {
      name: "a nonce whose link closed",
      reason: "nonce_unknown",
      arrange: async (h) => {
        await joined(h, ANA);
        const request = completion(h, ANA);
        h.admission.dropLink(LINK);
        return request;
      },
    },
    {
      name: "a nonce that is not a string",
      reason: "nonce_unknown",
      arrange: async (h) => ({ ...completion(h, ANA), nonce: 42 }),
    },
    {
      name: "a link the daemon did not name",
      reason: "invalid_link",
      arrange: async (h) => ({ ...completion(h, ANA), linkId: "" }),
    },
    {
      name: "a token for another client",
      reason: "token_refused",
      verifierReason: "wrong_audience",
      arrange: async (h) => {
        await joined(h, ANA);
        const { nonce } = begin(h);
        return { linkId: LINK, nonce, idToken: idToken(h, ANA, nonce, { aud: "other.example" }) };
      },
    },
    {
      name: "a token carrying another sign-in's nonce",
      reason: "token_refused",
      verifierReason: "wrong_nonce",
      arrange: async (h) => {
        await joined(h, ANA);
        const other = begin(h);
        return { ...completion(h, ANA), idToken: idToken(h, ANA, other.nonce) };
      },
    },
    {
      name: "a token that is not a string",
      reason: "token_refused",
      verifierReason: "not_a_string",
      arrange: async (h) => ({ ...completion(h, ANA), idToken: { token: true } }),
    },
    {
      name: "a stranger with no invitation",
      reason: "not_invited",
      arrange: async (h) => completion(h, BEN),
    },
    {
      name: "a stranger with an invitation that does not exist",
      reason: "invite_refused",
      arrange: async (h) => ({
        ...completion(h, BEN),
        inviteToken: `pvsi.${"0".repeat(16)}.${"A".repeat(43)}`,
      }),
    },
    {
      name: "a disabled person",
      reason: "person_disabled",
      arrange: async (h) => {
        const { personId } = await joined(h, ANA);
        await h.store.disablePerson(personId, OWNER.principalId);
        return completion(h, ANA);
      },
    },
    {
      name: "a disabled person with a fresh invitation",
      reason: "person_disabled",
      arrange: async (h) => {
        const { personId } = await joined(h, ANA);
        await h.store.disablePerson(personId, OWNER.principalId);
        return { ...completion(h, ANA), inviteToken: await invitation(h) };
      },
    },
  ];

  test.each(REFUSALS)("refuses $name, indistinguishably", async (refusal) => {
    const h = harness();
    const request = await refusal.arrange(h);
    expect(await h.admission.completeSignIn(request)).toStrictEqual(REFUSED);
    expect(h.refusals.at(-1)).toMatchObject({
      operation: "complete_sign_in",
      reason: refusal.reason,
      verifierReason: refusal.verifierReason ?? null,
    });
  });

  test("leaves a nonce usable on its own link after another link presents it", async () => {
    const h = harness();
    await joined(h, ANA);
    const request = completion(h, ANA);
    expect(await h.admission.completeSignIn({ ...request, linkId: OTHER_LINK })).toStrictEqual(
      REFUSED,
    );
    expect(lastReason(h)).toBe("nonce_wrong_link");
    expect(await h.admission.completeSignIn(request)).toMatchObject({ status: "signed_in" });
  });

  test("signs in through the daemon's one store handle, and its view follows", async () => {
    const state = new SharingState({
      paseoHome: temporaryHome(),
      threads: { live: () => null, stored: () => null },
    });
    const h = harness(GOOGLE_KEYS, state.store);
    const session = await joined(h, ANA);
    const seen = state.viewFor(session.personId).persons.map((person) => person.id);
    state.close();

    expect(seen).toEqual([session.personId]);
    expect(
      await h.admission.resolveSession({ linkId: LINK, token: session.sessionToken }),
    ).toMatchObject({ status: "active", personId: session.personId });
  });

  test("mints nothing when the link closes while a sign-in is in flight", async () => {
    const closing: GoogleKeySource = {
      getKey: (kid) => {
        h.admission.dropLink(LINK);
        return GOOGLE_KEYS.getKey(kid);
      },
    };
    const h = harness(closing);
    const request = { ...completion(h, ANA), inviteToken: await invitation(h) };
    expect(await h.admission.completeSignIn(request)).toStrictEqual(REFUSED);
    expect(lastReason(h)).toBe("link_closed");
  });

  test("refuses to issue a nonce for a link the daemon did not name", () => {
    expect(() => harness().admission.beginSignIn({ linkId: "" })).toThrow(/gateway link/);
  });
});

describe("using a session", () => {
  interface Refusal {
    name: string;
    reason: string;
    arrange(h: Harness, session: SignedIn): Promise<SessionLookup>;
  }

  const onOwnLink = (session: SignedIn): SessionLookup => ({
    linkId: LINK,
    token: session.sessionToken,
  });

  const REFUSALS: Refusal[] = [
    {
      name: "on another link",
      reason: "session_wrong_link",
      arrange: async (_h, session) => ({ ...onOwnLink(session), linkId: OTHER_LINK }),
    },
    {
      name: "after the person was disabled",
      reason: "person_disabled",
      arrange: async (h, session) => {
        await h.store.disablePerson(session.personId, OWNER.principalId);
        return onOwnLink(session);
      },
    },
    {
      name: "after the person's sign-ins were ended",
      reason: "sign_ins_ended",
      arrange: async (h, session) => {
        await h.store.endSignIns(session.personId, OWNER.principalId);
        return onOwnLink(session);
      },
    },
    {
      name: "after it expired",
      reason: "session_expired",
      arrange: async (h, session) => {
        h.clock.ms += 12 * HOUR_MS;
        return onOwnLink(session);
      },
    },
    {
      name: "after it was ended",
      reason: "session_unknown",
      arrange: async (h, session) => {
        expect(h.admission.endSession(session.sessionToken)).toBe(true);
        return onOwnLink(session);
      },
    },
    {
      name: "after the person's sessions were ended",
      reason: "session_unknown",
      arrange: async (h, session) => {
        expect(h.admission.endSessionsOfPerson(session.personId)).toBe(1);
        return onOwnLink(session);
      },
    },
    {
      name: "after its link closed",
      reason: "session_unknown",
      arrange: async (h, session) => {
        h.admission.dropLink(LINK);
        return onOwnLink(session);
      },
    },
    {
      name: "with a token that was never issued",
      reason: "session_unknown",
      arrange: async () => ({ linkId: LINK, token: `pvss.${"A".repeat(43)}` }),
    },
    {
      name: "with a token that is not a string",
      reason: "session_unknown",
      arrange: async () => ({ linkId: LINK, token: 42 }),
    },
    {
      name: "with an oversized token",
      reason: "session_unknown",
      arrange: async () => ({ linkId: LINK, token: `pvss.${"A".repeat(100_000)}` }),
    },
  ];

  test.each(REFUSALS)("refuses a session $name, indistinguishably", async (refusal) => {
    const h = harness();
    const session = await joined(h, ANA);
    const lookup = await refusal.arrange(h, session);
    expect(await h.admission.resolveSession(lookup)).toStrictEqual(REFUSED);
    expect(h.refusals.at(-1)).toMatchObject({
      operation: "resolve_session",
      reason: refusal.reason,
    });
  });

  test("survives another link presenting its token, until the moment it expires", async () => {
    const h = harness();
    const session = await joined(h, ANA);
    await h.admission.resolveSession({ linkId: OTHER_LINK, token: session.sessionToken });
    h.clock.ms += 12 * HOUR_MS - 1;
    expect(await h.admission.resolveSession(onOwnLink(session))).toMatchObject({
      status: "active",
    });
  });

  test("ends old sessions but admits a new sign-in after sign-ins were ended", async () => {
    const h = harness();
    const before = await joined(h, ANA);
    await h.store.endSignIns(before.personId, OWNER.principalId);
    h.clock.ms = Date.now() + 1000;

    const after = await signedIn(h, completion(h, ANA));
    expect(await h.admission.resolveSession(onOwnLink(after))).toMatchObject({ status: "active" });
    expect(await h.admission.resolveSession(onOwnLink(before))).toStrictEqual(REFUSED);
  });
});

describe("flood bounds", () => {
  /** A nonce still outstanding reaches the verifier; a missing one does not. */
  async function isOutstanding(h: Harness, linkId: string, nonce: string): Promise<boolean> {
    await h.admission.completeSignIn({ linkId, nonce, idToken: "not-a-token" });
    return lastReason(h) === "token_refused";
  }

  const isBusy = (h: Harness, linkId: string, bucket?: unknown) =>
    h.admission.beginSignIn({ linkId, bucket }).status === "busy";

  test("gives a client at its limit a new nonce in place of its own oldest", async () => {
    const h = harness();
    const neighbour = begin(h, LINK, "network-2");
    const [oldest, second] = Array.from({ length: 8 }, () => begin(h, LINK, "network-1"));
    if (!oldest || !second) throw new Error("no nonces were issued");

    // Abandoned requests in the client's name, such as image tags on a page it visits,
    // never lock it out: the ninth sign-in still starts.
    const ninth = h.admission.beginSignIn({ linkId: LINK, bucket: "network-1" });
    expect(ninth).toMatchObject({ status: "issued" });
    expect(h.refusals).toEqual([]);

    expect(await isOutstanding(h, LINK, oldest.nonce)).toBe(false);
    expect(await isOutstanding(h, LINK, second.nonce)).toBe(true);
    expect(await isOutstanding(h, LINK, neighbour.nonce)).toBe(true);
  });

  test("refuses new clients at the link and overall limits and cancels nobody", async () => {
    const h = harness();
    const first = begin(h, LINK, "network-0");
    for (let count = 1; count < 8; count += 1) begin(h, LINK, "network-0");
    // Filling the link takes 4,096 networks, each held at its limit.
    for (let network = 1; network < 4096; network += 1)
      for (let count = 0; count < 8; count += 1) begin(h, LINK, `network-${network}`);

    expect(h.admission.beginSignIn({ linkId: LINK, bucket: "newcomer" })).toStrictEqual({
      status: "busy",
    });
    expect(h.refusals.at(-1)).toMatchObject({
      operation: "begin_sign_in",
      reason: "nonce_limit_link",
    });
    expect(isBusy(h, LINK)).toBe(true);
    // A network already on the full link still replaces its own oldest sign-in.
    expect(isBusy(h, LINK, "network-1")).toBe(false);

    for (let count = 0; count < 32768; count += 1) begin(h, OTHER_LINK);
    expect(isBusy(h, "link-c")).toBe(true);
    expect(lastReason(h)).toBe("nonce_limit_total");

    // The flood cancelled nothing: the very first nonce is still good, and spending it
    // makes room for exactly one newcomer.
    expect(await isOutstanding(h, LINK, first.nonce)).toBe(true);
    expect(isBusy(h, LINK, "newcomer")).toBe(false);
    expect(isBusy(h, LINK, "latecomer")).toBe(true);

    h.admission.dropLink(OTHER_LINK);
    expect(isBusy(h, "link-c")).toBe(false);

    h.clock.ms += 10 * 60 * 1000;
    expect(isBusy(h, LINK, "latecomer")).toBe(false);
  });

  test("evicts a person's oldest session once they hold too many", async () => {
    const h = harness();
    const sessions = [await joined(h, ANA)];
    for (let count = 1; count <= 8; count += 1)
      sessions.push(await signedIn(h, completion(h, ANA)));

    const statuses = [];
    for (const { sessionToken } of sessions) {
      const resolution = await h.admission.resolveSession({ linkId: LINK, token: sessionToken });
      statuses.push(resolution.status);
    }
    expect(statuses).toEqual(["refused", ...Array(8).fill("active")]);
  });
});
