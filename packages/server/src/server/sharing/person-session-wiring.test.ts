import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  PERSON_LIMITS,
  personIdOfPrincipal,
  SHARING_CEILING,
  SHARING_POLL_INTERVAL_MS,
  SharingBudgets,
  SharingState,
  workspaceOfThread,
  type ThreadPlacement,
} from "./person-session-wiring.js";
import { SharingStore } from "./sharing-store.js";

const homes: string[] = [];
const states: SharingState[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const state of states.splice(0)) state.close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const OWNER = { principalId: "owner", canIssue: () => true };
const emptyThreads = { live: () => null, stored: () => null };

/** A state on a fresh home, with one person who may read threads in `ws-1`. */
async function shared(options: { placements?: Record<string, string>; now?: () => number } = {}) {
  const home = mkdtempSync(join(tmpdir(), "sharing-state-"));
  homes.push(home);
  const placements = options.placements ?? { "t-1": "ws-1" };
  const state = new SharingState({
    paseoHome: home,
    threads: {
      live: (id) => (placements[id] ? { workspaceId: placements[id] } : null),
      stored: () => null,
    },
    ...(options.now ? { now: options.now } : {}),
  });
  states.push(state);
  await state.store.setWorkspaceSpace("ws-1", null, "owner");
  await state.store.setWorkspaceSpace("ws-2", null, "owner");
  const { token } = await state.store.createInvite(
    {
      place: { kind: "workspace", id: "ws-1" },
      capabilities: ["place.read", "thread.read"],
      preset: null,
      groupId: null,
      emailAllowlist: null,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      maxUses: 1,
    },
    OWNER,
  );
  const { person } = await state.store.redeemInvite(token, {
    provider: "google",
    issuer: "https://accounts.google.com",
    subject: "ana",
    email: "ana@example.com",
    emailVerified: true,
    displayName: "Ana",
    avatarUrl: null,
  });
  const reads = (threadId = "t-1") =>
    state.viewFor(person.id).policy.allows({
      personId: person.id,
      place: { kind: "thread", id: threadId },
      capability: "thread.read",
    });
  return { home, state, person, placements, reads };
}

test("a thread resolves to a workspace only by exact ID, never for an internal agent", () => {
  const live: Record<string, ThreadPlacement> = {
    running: { workspaceId: "ws-1" },
    helper: { workspaceId: "ws-1", internal: true },
    moving: { workspaceId: "ws-2" },
  };
  const stored: Record<string, ThreadPlacement> = {
    saved: { workspaceId: "ws-1" },
    "saved-helper": { workspaceId: "ws-1", internal: true },
    moving: { workspaceId: "ws-1" },
    unplaced: {},
  };
  const threads = { live: (id: string) => live[id], stored: (id: string) => stored[id] };
  const resolved = ["running", "saved", "helper", "saved-helper", "moving", "unplaced", "runn"].map(
    (id) => workspaceOfThread(threads, id),
  );
  expect(resolved).toEqual(["ws-1", "ws-1", null, null, null, null, null]);
  expect(
    ["person:per_1", "person:", "Person:per_1", "gateway:g", "owner", null].map(
      personIdOfPrincipal,
    ),
  ).toEqual(["per_1", null, null, null, null, null]);
});

test("the policy is kept across decisions and replaced at a change, with no refresh", async () => {
  const { state, person, reads } = await shared();
  // Nothing called refresh: the store's own announcements brought the view this far.
  const view = state.viewFor(person.id);
  expect(view.persons.map(({ id }) => id)).toEqual([person.id]);
  expect(reads()).toBe(true);
  expect(state.viewFor(person.id)).toBe(view);
  expect(state.viewFor("per_nobody").policy).toBe(view.policy);
  expect(state.viewFor("per_nobody").persons).toEqual([]);

  await state.store.disablePerson(person.id, "owner");
  const after = state.viewFor(person.id);
  expect(after.policy).not.toBe(view.policy);
  expect(after.persons[0]?.disabledAt).not.toBeNull();
  expect(reads()).toBe(false);

  // A state that has read nothing admits nobody, whatever the file holds.
  const cold = new SharingState({ paseoHome: "/nonexistent/sharing-home", threads: emptyThreads });
  states.push(cold);
  expect(cold.viewFor(person.id).persons).toEqual([]);
});

test("a moved or new thread is decided by where it sits now", async () => {
  const { state, person, placements, reads } = await shared();
  const { policy } = state.viewFor(person.id);
  expect(reads("t-1")).toBe(true);
  expect(reads("t-new")).toBe(false);

  placements["t-1"] = "ws-2";
  placements["t-new"] = "ws-1";
  expect(reads("t-1")).toBe(false);
  expect(reads("t-new")).toBe(true);

  placements["t-1"] = "ws-1";
  expect(reads("t-1")).toBe(true);
  // A new thread costs no rebuild; a move replaced the policy.
  expect(state.viewFor(person.id).policy).not.toBe(policy);
});

test("a grant issued under one workspace's authority dies when its thread moves out", async () => {
  const { state, person: ana, placements } = await shared();
  const { store } = state;
  await store.addGrant(
    {
      subject: { kind: "person", id: ana.id },
      place: { kind: "workspace", id: "ws-1" },
      capabilities: ["place.read", "thread.read", "place.share"],
      preset: null,
      expiresAt: null,
    },
    OWNER,
  );
  const { token } = await store.createInvite(
    {
      place: { kind: "workspace", id: "ws-2" },
      capabilities: ["place.read"],
      preset: null,
      groupId: null,
      emailAllowlist: null,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      maxUses: 1,
    },
    OWNER,
  );
  const { person: ben } = await store.redeemInvite(token, {
    provider: "google",
    issuer: "https://accounts.google.com",
    subject: "ben",
    email: "ben@example.com",
    emailVerified: true,
    displayName: "Ben",
    avatarUrl: null,
  });
  await store.addGrant(
    {
      subject: { kind: "person", id: ben.id },
      place: { kind: "thread", id: "t-1" },
      capabilities: ["place.read", "thread.read"],
      preset: null,
      expiresAt: null,
    },
    { principalId: `person:${ana.id}`, canIssue: () => true },
  );
  // The guard holds one view for a whole message, so the question after the move is
  // put to the very policy that answered before it.
  const { policy } = state.viewFor(ben.id);
  const benReads = () =>
    policy.allows({
      personId: ben.id,
      place: { kind: "thread", id: "t-1" },
      capability: "thread.read",
    });
  expect(benReads()).toBe(true);

  // Ana shares nothing in ws-2, so her grant on the thread has no backing there.
  placements["t-1"] = "ws-2";
  expect(benReads()).toBe(false);
  expect(state.viewFor(ben.id).policy).not.toBe(policy);
});

test("a grant stops applying at its expiry without a policy per message", async () => {
  let nowMs = Date.now();
  const { state, person, reads } = await shared({
    placements: { "t-1": "ws-1", "t-2": "ws-2" },
    now: () => nowMs,
  });
  await state.store.addGrant(
    {
      subject: { kind: "person", id: person.id },
      place: { kind: "workspace", id: "ws-2" },
      capabilities: ["place.read", "thread.read"],
      preset: null,
      expiresAt: new Date(nowMs + 10_000).toISOString(),
    },
    OWNER,
  );
  const { policy } = state.viewFor(person.id);
  nowMs += 9_999;
  expect(reads("t-2")).toBe(true);
  expect(state.viewFor(person.id).policy).toBe(policy);
  nowMs += 1;
  expect(reads("t-2")).toBe(false);
  expect(state.viewFor(person.id).policy).not.toBe(policy);
  expect(reads("t-1")).toBe(true);
});

test("a change made through another handle ends the session within one poll", async () => {
  const { home, state, person, reads } = await shared();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const close = vi.fn();
  const release = state.attach({ personId: person.id, signedInAt: new Date(), close });
  await vi.advanceTimersByTimeAsync(SHARING_POLL_INTERVAL_MS);
  expect(close).not.toHaveBeenCalled();
  expect(reads()).toBe(true);

  // Not this state's store: nothing announces the change to it.
  await new SharingStore(home).disablePerson(person.id, "owner");
  expect(reads()).toBe(true);
  await vi.advanceTimersByTimeAsync(SHARING_POLL_INTERVAL_MS);
  await vi.waitFor(() => expect(close).toHaveBeenCalled());
  expect(reads()).toBe(false);

  // With the last session gone the timer is stopped: no further poll reads the store.
  release();
  expect(vi.getTimerCount()).toBe(0);
});

test("budgets are one per person across sockets, and bounded for everyone together", () => {
  let nowMs = 0;
  const budgets = new SharingBudgets(() => nowMs);
  const open = (principalId: string) => {
    const budget = budgets.openSocket(principalId);
    if (!budget) throw new Error(`no socket for ${principalId}`);
    return budget;
  };

  // A second socket spends from the first one's budget, and the ninth is refused.
  const ana = Array.from({ length: PERSON_LIMITS.sockets }, () => open("person:ana"));
  expect(new Set(ana).size).toBe(1);
  expect(budgets.openSocket("person:ana")).toBeNull();
  const verdicts = Array.from({ length: PERSON_LIMITS.frameBurst + 100 }, (_, index) =>
    ana[index % ana.length].admitFrame(),
  );
  expect(verdicts.filter((verdict) => verdict === "serve")).toHaveLength(PERSON_LIMITS.frameBurst);
  expect(verdicts.at(-1)).toBe("close");
  expect(verdicts.at(-2)).toBe("drop");
  budgets.closeSocket(ana[0]);
  expect(budgets.openSocket("person:ana")).toBe(ana[0]);

  const search = "agent.timeline.search.request";
  const searches = Array.from({ length: PERSON_LIMITS.searchBurst + 1 }, () =>
    ana[0].begin(search),
  );
  expect(searches.filter(Boolean)).toHaveLength(PERSON_LIMITS.searchBurst);
  const reads = Array.from({ length: PERSON_LIMITS.inflight }, () =>
    ana[0].begin("fetch_agent_request"),
  );
  expect(reads.filter(Boolean)).toHaveLength(PERSON_LIMITS.inflight - PERSON_LIMITS.searchBurst);
  // Listings have a bucket of their own: a burst, then refused until it refills.
  for (let running = 0; running < PERSON_LIMITS.inflight; running += 1) ana[0].end();
  const listings = Array.from({ length: PERSON_LIMITS.listingBurst + 3 }, (_, index) =>
    ana[0].begin(index % 2 === 0 ? "fetch_agents_request" : "fetch_workspaces_request"),
  );
  expect(listings.filter(Boolean)).toHaveLength(PERSON_LIMITS.listingBurst);
  for (let running = 0; running < PERSON_LIMITS.inflight - PERSON_LIMITS.listingBurst; running += 1)
    ana[0].begin("fetch_agent_request");

  // Everyone together: other people fill what is left of the shared ceilings, and the
  // next person is dropped, never closed, while their own budget is untouched.
  const others = Array.from({ length: 7 }, (_, index) => open(`person:other-${index}`));
  const running = others.flatMap((budget) =>
    Array.from({ length: PERSON_LIMITS.inflight }, () => budget.begin("fetch_agent_request")),
  );
  expect(running.filter(Boolean)).toHaveLength(SHARING_CEILING.inflight - PERSON_LIMITS.inflight);
  const served = others.flatMap((budget) =>
    Array.from({ length: PERSON_LIMITS.frameBurst }, () => budget.admitFrame()),
  );
  expect(served.filter((verdict) => verdict === "serve")).toHaveLength(
    SHARING_CEILING.frameBurst - PERSON_LIMITS.frameBurst,
  );
  expect(served).not.toContain("close");
  for (
    let count = PERSON_LIMITS.sockets + others.length;
    count < SHARING_CEILING.sockets;
    count++
  ) {
    open(`person:crowd-${count}`);
  }
  expect(budgets.openSocket("person:one-too-many")).toBeNull();

  nowMs += 1_000;
  ana[0].end();
  expect(ana[0].admitFrame()).toBe("serve");
  expect(ana[0].begin("fetch_agent_request")).toBe(true);
});
