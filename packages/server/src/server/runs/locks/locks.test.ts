import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createUnsignedHostLeasePort } from "../../factory/lean/machines/claims.js";
import { createIssueWorkClaims } from "../../factory/lean/machines/issue-work-claims.js";
import { CLAIM_TTL_MS, type ClaimStore } from "./claim-lock.js";
import type { KeySource } from "./claim-signature.js";
import { elapsedClockOf } from "./elapsed-clock.js";
import { createWorkItemStore } from "./git-refs.js";
import { createJobClaimRepair, createJobClaims } from "./job-claims.js";
import { createHostWorkClaims } from "./host-claims.js";
import { whyLeanMayNotTurnOn, whyRunMayNotClaim } from "./lean-guard.js";
import { createRunLocks, type RunClaim, type RunLocksOptions } from "./run-locks.js";
import type { WorkClaims } from "./work-claims.js";
import { claimRefOf, type JobItem } from "./work-item.js";

const repository = "owner/repo";
const merge: JobItem = { kind: "job", repository, name: "merge" };
const MINUTE = 60_000;

/** The remote every Host shares. */
function sharedRefs() {
  const refs = new Map<string, { revision: string; body: string }>();
  let writes = 0;
  let online = true;
  const store: ClaimStore = {
    async read(item) {
      if (!online) throw new Error("GitHub did not answer.");
      return refs.get(claimRefOf(item)) ?? null;
    },
    async compareAndSwap(item, expected, body) {
      if (!online) throw new Error("GitHub did not answer.");
      const ref = claimRefOf(item);
      if ((refs.get(ref)?.revision ?? null) !== expected) return false;
      if (body === null) refs.delete(ref);
      else refs.set(ref, { revision: String(++writes), body });
      return true;
    },
  };
  return {
    refs,
    store,
    setOnline(value: boolean) {
      online = value;
    },
  };
}

const now = () => new Date();
/** The clock that runs with the fake timers. The real one differs from system to system. */
const elapsedMs = () => performance.now();

function jobClaims(store: ClaimStore, installation: string, keys: KeySource | null = null) {
  return createJobClaims({ repository, installation, store, now, elapsedMs, keys });
}

/** Host B's repair. It has to see a claim for a while before it may remove it. */
function repairOf(store: ClaimStore, keys: KeySource | null) {
  return createJobClaimRepair({
    repository,
    installation: "host_b",
    store,
    now,
    elapsedMs,
    keys,
  });
}

const seal = (payload: Uint8Array) => createHash("sha512").update(payload).digest("base64");

/** Every Host seals alike. What differs is whose seal a list of keys accepts. */
function keysOf(...installations: string[]): KeySource {
  return {
    sign: seal,
    readKeys: async () => ({
      verify: (installation, payload, signature) =>
        installations.includes(installation) && seal(payload) === signature,
    }),
  };
}
const testKeys = keysOf("host_a", "host_b");

function host(claims: WorkClaims, listeners: Partial<RunLocksOptions> = {}) {
  const lost: RunClaim[] = [];
  const problems: unknown[] = [];
  const locks = createRunLocks({
    claimsFor: () => claims,
    now,
    elapsedMs,
    onLost: (claim) => lost.push(claim),
    onProblem: (_claim, error) => problems.push(error),
    ...listeners,
  });
  return { ...locks, lost, problems };
}

const claimOf = (runId: string): RunClaim => ({ runId, item: merge });

/** A Host whose clock can be set, and which can lose GitHub while others do not. */
function hostWithClock(store: ClaimStore, installation: string) {
  const state = { aheadMs: 0, online: true, clockReads: 0 };
  const clock = () => {
    state.clockReads += 1;
    return new Date(Date.now() + state.aheadMs);
  };
  const connected = async () => {
    if (!state.online) throw new Error("GitHub did not answer.");
  };
  const ownStore: ClaimStore = {
    read: (item) => connected().then(() => store.read(item)),
    compareAndSwap: (...change) => connected().then(() => store.compareAndSwap(...change)),
  };
  const options = { repository, installation, store: ownStore, now: clock, elapsedMs, keys: null };
  return Object.assign(state, host(createJobClaims(options), { now: clock }));
}

describe("claims held by runs", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2026-12-24T12:00:00Z") });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("gives a job to one holder, whether the other is a Host or a run on the same Host", async () => {
    const { store } = sharedRefs();
    const a = host(jobClaims(store, "host_a"));
    const b = host(jobClaims(store, "host_b"));
    const taken = await Promise.all([a.take(claimOf("run-a")), b.take(claimOf("run-b"))]);
    expect(taken.map(({ kind }) => kind).sort()).toEqual(["elsewhere", "taken"]);
    const [winner, winnerRun, loser] =
      taken[0].kind === "taken" ? [a, "run-a", b] : [b, "run-b", a];

    expect(await winner.take(claimOf("another-run"))).toMatchObject({ kind: "elsewhere" });
    // Asking again is not a second holder. A crash may have come between taking and noting it.
    expect(await winner.take(claimOf(winnerRun))).toMatchObject({ kind: "taken" });

    await winner.release(claimOf(winnerRun));
    expect(await loser.take(claimOf("next-run"))).toMatchObject({ kind: "taken" });
    await Promise.all([a.close(), b.close()]);
  });

  it("lets another Host take over only after expiry and a whole unchanged period", async () => {
    const { store } = sharedRefs();
    const gone = host(jobClaims(store, "host_a"));
    const other = host(jobClaims(store, "host_b"));
    await gone.take(claimOf("run-a"));
    await gone.close();

    vi.advanceTimersByTime(CLAIM_TTL_MS - MINUTE);
    expect(await other.take(claimOf("run-b"))).toMatchObject({ kind: "elsewhere" });
    // Expired now, but this Host first saw it a moment ago.
    vi.advanceTimersByTime(2 * MINUTE);
    expect(await other.take(claimOf("run-b"))).toMatchObject({ kind: "elsewhere" });
    vi.advanceTimersByTime(CLAIM_TTL_MS - 2 * MINUTE);
    expect(await other.take(claimOf("run-b"))).toMatchObject({ kind: "taken" });

    // The first Host comes back. Its run must not carry on, act, or free the new holder's claim.
    const back = host(jobClaims(store, "host_a"));
    expect(await back.resume(claimOf("run-a"))).toBe(false);
    const effect = vi.fn(async () => {});
    expect(await back.actWhileHeld(claimOf("run-a"), effect)).toEqual({ kind: "lost" });
    expect(effect).not.toHaveBeenCalled();
    await back.release(claimOf("run-a"));
    expect(await other.resume(claimOf("run-b"))).toBe(true);
    await other.close();
  });

  it("renews through a short outage and reports a claim it can no longer keep once", async () => {
    const shared = sharedRefs();
    const a = host(jobClaims(shared.store, "host_a"));
    await a.take(claimOf("run-a"));
    shared.setOnline(false);
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS - 10 * MINUTE);
    expect(a.problems.length).toBeGreaterThan(0);
    shared.setOnline(true);
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS);
    expect(await a.resume(claimOf("run-a"))).toBe(true);
    expect(a.lost).toEqual([]);

    shared.setOnline(false);
    await vi.advanceTimersByTimeAsync(2 * CLAIM_TTL_MS);
    expect(a.lost).toEqual([claimOf("run-a")]);
  });

  it("refuses a signed claim copied from another job, and an unsigned one", async () => {
    const { refs, store } = sharedRefs();
    const signed = jobClaims(store, "host_a", testKeys);
    await host(signed).take(claimOf("run-a"));
    const release: JobItem = { ...merge, name: "release" };
    const { revision, body } = refs.get(claimRefOf(merge))!;
    refs.set(claimRefOf(release), { revision, body });
    await expect(host(signed).take({ runId: "run-b", item: release })).rejects.toThrow(
      "different job",
    );
    refs.set(claimRefOf(release), {
      revision,
      body: body.replace('"job":"merge"', '"job":"release"'),
    });
    await expect(host(signed).take({ runId: "run-b", item: release })).rejects.toThrow(
      "signature is invalid",
    );
    refs.clear();
    await host(jobClaims(store, "host_b")).take(claimOf("run-b"));
    await expect(host(signed).take(claimOf("run-a"))).rejects.toThrow();

    // Only a person's repair clears it, and only the very claim that person looked at.
    const repair = repairOf(store, testKeys);
    const { revision: unsigned } = await repair("merge");
    vi.advanceTimersByTime(CLAIM_TTL_MS);
    expect(await repair("merge", { revision: "another" })).toMatchObject({ kind: "changed" });
    expect(await repair("merge", { revision: unsigned! })).toMatchObject({ kind: "removed" });
    expect(await host(signed).take(claimOf("run-a"))).toMatchObject({ kind: "taken" });
    expect(await repair("merge")).toMatchObject({ kind: "valid" });
  });

  // What the last two conditions, time and a person, must not be able to override.
  async function watchedAndConfirmed(store: ClaimStore, keys: KeySource | null) {
    const repair = repairOf(store, keys);
    const { revision } = await repair("merge");
    vi.advanceTimersByTime(CLAIM_TTL_MS);
    return repair("merge", { revision: revision! });
  }

  it("judges a claim by one reading of the keys, which must know this Host", async () => {
    const { refs, store } = sharedRefs();
    await host(jobClaims(store, "host_a", testKeys)).take(claimOf("run-a"));
    // The list is still loading at first, and complete a moment later.
    let readings = 0;
    const loading: KeySource = {
      sign: seal,
      readKeys: () => (++readings % 2 ? keysOf("host_c") : testKeys).readKeys(),
    };
    const repair = repairOf(store, loading);
    const { revision } = await repair("merge");
    readings = 0;
    vi.advanceTimersByTime(CLAIM_TTL_MS);
    expect(await repair("merge", { revision: revision! })).toMatchObject({ kind: "not-checked" });
    expect(readings).toBe(1);
    expect(refs.size).toBe(1);
  });

  it("takes an empty list of keys, or none, for one that did not load", async () => {
    const { refs, store } = sharedRefs();
    await host(jobClaims(store, "host_a", testKeys)).take(claimOf("run-a"));
    const failing: KeySource = {
      sign: seal,
      async readKeys() {
        throw new Error("The list of keys did not load.");
      },
    };
    for (const keys of [keysOf(), failing, null])
      expect(await watchedAndConfirmed(store, keys)).toMatchObject({ kind: "not-checked" });
    expect(refs.size).toBe(1);
    const release: RunClaim = { runId: "run-b", item: { ...merge, name: "release" } };
    await expect(host(jobClaims(store, "host_b", keysOf())).take(release)).rejects.toThrow();
  });

  it("leaves a claim alone that this Vorteo does not understand", async () => {
    const { refs, store } = sharedRefs();
    for (const body of [
      `{"kind":"job-lease","holder":"host_a","until":1}`,
      `{"kind":"signed-job","record":{"version":2}}`,
      "not JSON",
    ]) {
      refs.set(claimRefOf(merge), { revision: body, body });
      expect(await watchedAndConfirmed(store, testKeys)).toMatchObject({ kind: "not-checked" });
      expect(refs.size).toBe(1);
    }
  });

  it("removes a refused claim only when nobody renews it and a person confirms", async () => {
    const { refs, store } = sharedRefs();
    // Host A is at work. Host B's list is from before Host A joined.
    const a = host(jobClaims(store, "host_a", testKeys));
    await a.take(claimOf("run-a"));
    const repair = repairOf(store, keysOf("host_b"));
    const confirmed = () => ({ revision: refs.get(claimRefOf(merge))!.revision });
    expect(await repair("merge", confirmed())).toMatchObject({ kind: "refused" });
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS + MINUTE);
    expect(await repair("merge", confirmed())).toMatchObject({ kind: "refused" });
    expect(refs.size).toBe(1);

    await a.close();
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS);
    expect(await repair("merge")).toMatchObject({ kind: "refused" });
    const cut = {
      ...store,
      async compareAndSwap() {
        throw new Error("GitHub did not answer.");
      },
    };
    expect(await watchedAndConfirmed(cut, keysOf("host_b"))).toMatchObject({
      kind: "not-confirmed",
    });
    expect(refs.size).toBe(1);
    expect(await repair("merge", confirmed())).toMatchObject({ kind: "removed" });
    expect(refs.size).toBe(0);
  });

  it("ends a hold in time although the Host's clock was fast and then set right", async () => {
    const { store } = sharedRefs();
    const a = hostWithClock(store, "host_a");
    const b = hostWithClock(store, "host_b");
    a.aheadMs = 4 * 60 * MINUTE;
    await a.take(claimOf("run-a"));
    a.aheadMs = 0;
    a.online = false;
    expect(await b.take(claimOf("run-b"))).toMatchObject({ kind: "elsewhere" });
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS);
    expect(await b.take(claimOf("run-b"))).toMatchObject({ kind: "taken" });
    expect(a.lost).toEqual([claimOf("run-a")]);
    await b.close();
  });

  it("counts the sleep of a Linux computer whose clock was set back meanwhile", async () => {
    let sleptMs = 0;
    vi.spyOn(os, "uptime").mockImplementation(() => (performance.now() + sleptMs) / 1000);
    const claims = jobClaims(sharedRefs().store, "host_a");
    const a = host(claims, { elapsedMs: elapsedClockOf("linux") });
    await a.take(claimOf("run-a"));
    expect(a.isSure(claimOf("run-a"))).toBe(true);
    // Neither the time of day nor `performance.now` shows that the computer slept.
    sleptMs = CLAIM_TTL_MS;
    expect(a.isSure(claimOf("run-a"))).toBe(false);
    expect(a.lost).toEqual([claimOf("run-a")]);
  });

  it("renews before the next step after a gap that one clock shows", async () => {
    const { refs, store } = sharedRefs();
    const a = hostWithClock(store, "host_a");
    await a.take(claimOf("run-a"));
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(a.isSure(claimOf("run-a"))).toBe(true);
    const { revision } = refs.get(claimRefOf(merge))!;
    // A paused virtual machine: no timer ran late, and then its time of day is put right.
    a.aheadMs = 30 * MINUTE;
    a.online = false;
    expect(a.isSure(claimOf("run-a"))).toBe(false);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(a.isSure(claimOf("run-a"))).toBe(false);
    a.online = true;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(a.isSure(claimOf("run-a"))).toBe(true);
    expect(refs.get(claimRefOf(merge))!.revision).not.toBe(revision);
    expect(a.lost).toEqual([]);
    await a.close();
  });

  it("keeps a healthy run at work over a slow connection, with few writes", async () => {
    const claims = jobClaims(sharedRefs().store, "host_a");
    let writes = 0;
    async function slowly<T>(answer: Promise<T>): Promise<T> {
      writes += 1;
      await new Promise((resolve) => setTimeout(resolve, 130_000));
      return answer;
    }
    const a = host({
      ...claims,
      take: (item, generation) => slowly(claims.take(item, generation)),
      renew: (item, generation) => slowly(claims.renew(item, generation)),
    });
    const taken = a.take(claimOf("run-a"));
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    await taken;
    let unsure = 0;
    for (let minute = 0; minute < 6 * 60; minute += 1) {
      await vi.advanceTimersByTimeAsync(MINUTE);
      if (!a.isSure(claimOf("run-a"))) unsure += 1;
    }
    expect({ unsure, lost: a.lost }).toEqual({ unsure: 0, lost: [] });
    expect(writes).toBeLessThan(10);
    await a.close();
  });

  it("tries again soon after a gap, and then less often", async () => {
    const a = hostWithClock(sharedRefs().store, "host_a");
    await a.take(claimOf("run-a"));
    // The computer wakes, and its network comes back a little later.
    a.aheadMs = 10 * MINUTE;
    a.online = false;
    expect(a.isSure(claimOf("run-a"))).toBe(false);
    await vi.advanceTimersByTimeAsync(MINUTE);
    a.online = true;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(a.isSure(claimOf("run-a"))).toBe(true);

    a.problems.length = 0;
    a.aheadMs = 20 * MINUTE;
    a.online = false;
    expect(a.isSure(claimOf("run-a"))).toBe(false);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(a.problems.length).toBeLessThan(12);
    await a.close();
  });

  it("takes a clock that was set back for a gap", async () => {
    const { refs, store } = sharedRefs();
    const a = hostWithClock(store, "host_a");
    await a.take(claimOf("run-a"));
    const { revision } = refs.get(claimRefOf(merge))!;
    a.aheadMs = -10 * MINUTE;
    expect(a.isSure(claimOf("run-a"))).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(a.isSure(claimOf("run-a"))).toBe(true);
    expect(refs.get(claimRefOf(merge))!.revision).not.toBe(revision);
    await a.close();
  });

  it("does not trust a renewal that was under way during a gap", async () => {
    const claims = jobClaims(sharedRefs().store, "host_a");
    let answer = () => {};
    let late = true;
    let aheadMs = 0;
    const onSureAgain = vi.fn();
    const a = host(
      {
        ...claims,
        async renew(item, generation) {
          const verdict = await claims.renew(item, generation);
          if (late) await new Promise<void>((resolve) => (answer = resolve));
          return verdict;
        },
      },
      { now: () => new Date(Date.now() + aheadMs), onSureAgain },
    );
    await a.take(claimOf("run-a"));
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS / 2);
    late = false;
    aheadMs = 30 * MINUTE;
    // The claim was written before the computer stood still. Only a second renewal is new enough.
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(onSureAgain.mock.calls).toEqual([[claimOf("run-a")]]);
    expect(a.isSure(claimOf("run-a"))).toBe(true);
    await a.close();
  });

  it("ends a hold after a sleep that its timers and the other clock left out", async () => {
    const a = hostWithClock(sharedRefs().store, "host_a");
    await a.take(claimOf("run-a"));
    a.aheadMs = CLAIM_TTL_MS;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(a.lost).toEqual([claimOf("run-a")]);
  });

  it("does nothing more on a claim once the run was told that it is lost", async () => {
    const { refs, store } = sharedRefs();
    // Its hold ends with the clock nobody can set, and the claim on GitHub still looks live.
    const a = hostWithClock(store, "host_a");
    await a.take(claimOf("run-a"));
    a.online = false;
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS);
    expect(a.lost).toEqual([claimOf("run-a")]);
    a.online = true;
    a.aheadMs = -CLAIM_TTL_MS;
    const { revision } = refs.get(claimRefOf(merge))!;
    const effect = vi.fn(async () => {});
    expect(await a.actWhileHeld(claimOf("run-a"), effect)).toEqual({ kind: "lost" });
    expect(effect).not.toHaveBeenCalled();
    expect(refs.get(claimRefOf(merge))!.revision).toBe(revision);
  });

  it("does not take a live claim because its own clock was set forward", async () => {
    const { store } = sharedRefs();
    const a = hostWithClock(store, "host_a");
    const b = hostWithClock(store, "host_b");
    await a.take(claimOf("run-a"));
    b.aheadMs = -10 * 24 * 60 * MINUTE;
    expect(await b.take(claimOf("run-b"))).toMatchObject({ kind: "elsewhere" });
    b.aheadMs = -4 * 60 * MINUTE;
    expect(await b.take(claimOf("run-b"))).toMatchObject({ kind: "elsewhere" });
    await a.close();
  });

  it("gives back a claim its Host wrote with a fast clock", async () => {
    const { store } = sharedRefs();
    const a = hostWithClock(store, "host_a");
    a.aheadMs = 3 * 60 * MINUTE;
    await a.take(claimOf("run-a"));
    a.aheadMs = 0;
    await a.release(claimOf("run-a"));
    const b = hostWithClock(store, "host_b");
    expect(await b.take(claimOf("run-b"))).toMatchObject({ kind: "taken" });
    await b.close();
  });

  it("does not spin on a claim that ends further off than a timer can wait", async () => {
    const a = hostWithClock(sharedRefs().store, "host_a");
    a.aheadMs = 30 * 24 * 60 * MINUTE;
    await a.take(claimOf("run-a"));
    a.aheadMs = 0;
    a.online = false;
    a.clockReads = 0;
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS + MINUTE);
    expect(a.clockReads).toBeLessThan(2000);
    await a.close();
  });

  it.each(["resume", "take"] as const)(
    "believes a claim after a restart only once it was written anew, by %s",
    async (again) => {
      const { store } = sharedRefs();
      const first = hostWithClock(store, "host_a");
      const b = hostWithClock(store, "host_b");
      first.aheadMs = 4 * 60 * MINUTE;
      await first.take(claimOf("run-a"));
      await first.close();
      expect(await b.take(claimOf("run-b"))).toMatchObject({ kind: "elsewhere" });
      await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS - 5 * MINUTE);

      // By its date the claim has hours to go. Host B may take it in five minutes.
      const next = hostWithClock(store, "host_a");
      await next[again](claimOf("run-a"));
      next.online = false;
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(await b.take(claimOf("run-b"))).toMatchObject({ kind: "elsewhere" });
      await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS);
      expect(next.lost).toEqual([claimOf("run-a")]);
      expect(await b.take(claimOf("run-b"))).toMatchObject({ kind: "taken" });
      await b.close();
    },
  );

  it("reports a lost claim although its renewal never answers", async () => {
    const claims = jobClaims(sharedRefs().store, "host_a");
    const a = host({ ...claims, renew: () => new Promise(() => {}) });
    await a.take(claimOf("run-a"));
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS - MINUTE);
    expect(a.lost).toEqual([]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(a.lost).toEqual([claimOf("run-a")]);
  });

  it("goes on renewing when the listener for problems throws", async () => {
    const shared = sharedRefs();
    const onProblem = vi.fn(() => {
      throw new Error("The listener failed.");
    });
    const a = host(jobClaims(shared.store, "host_a"), { onProblem });
    await a.take(claimOf("run-a"));
    shared.setOnline(false);
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS / 2 + MINUTE);
    expect(onProblem).toHaveBeenCalled();
    shared.setOnline(true);
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS);
    expect(await a.resume(claimOf("run-a"))).toBe(true);
    expect(a.lost).toEqual([]);
  });

  it("does not report a loss again after resume has said so", async () => {
    const { refs, store } = sharedRefs();
    const a = host(jobClaims(store, "host_a"));
    await a.take(claimOf("run-a"));
    refs.clear();
    expect(await a.resume(claimOf("run-a"))).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * CLAIM_TTL_MS);
    expect(a.lost).toEqual([]);
  });

  it("renews a claim about to run out before it acts on it", async () => {
    const { refs, store } = sharedRefs();
    const a = host(jobClaims(store, "host_a"));
    await a.take(claimOf("run-a"));
    await a.close();
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS - MINUTE);
    const endsAt = () => JSON.parse(refs.get(claimRefOf(merge))!.body).record.expiresAt * 1000;
    const left = await a.actWhileHeld(claimOf("run-a"), async () => endsAt() - Date.now());
    expect(left).toEqual({ kind: "done", value: CLAIM_TTL_MS });
  });

  it("keeps or releases a claim that its own late renewal changed", async () => {
    const { store } = sharedRefs();
    const generation = "0b9a3c52-8a0e-4d6b-9c1f-2f7a4f0c9e11";
    let late = false;
    const claims = jobClaims(
      {
        ...store,
        async compareAndSwap(item, expected, body) {
          if (late) {
            late = false;
            await jobClaims(store, "host_a").renew(item, generation);
          }
          return store.compareAndSwap(item, expected, body);
        },
      },
      "host_a",
    );
    await claims.take(merge, generation);
    late = true;
    expect(await claims.renew(merge, generation)).toMatchObject({ kind: "held" });
    late = true;
    await claims.release(merge, generation);
    const next = host(jobClaims(store, "host_b"));
    expect(await next.take(claimOf("run-b"))).toMatchObject({ kind: "taken" });
    await next.close();
  });

  it("goes by the duration a claim states, and keeps facts it does not know", async () => {
    const { refs, store } = sharedRefs();
    const ref = claimRefOf(merge);
    const generation = "0b9a3c52-8a0e-4d6b-9c1f-2f7a4f0c9e11";
    const nonce = "6b1f3c52-8a0e-4d6b-9c1f-2f7a4f0c9e11";
    const fourHours = 4 * 60 * 60;
    const expiresAt = Date.now() / 1000 + fourHours;
    // Written out in full: no job claim exists yet, and from the first one on this must not change.
    const files = `{"files":["a.ts"]}`;
    const bytes = `["vorteo/lock/job/v1","owner/repo","merge","host_a","${generation}","${nonce}",${fourHours},${expiresAt},false,${files}]`;
    const body = `{"kind":"signed-job","repository":"owner/repo","job":"merge","record":{"version":1,"installation":"host_a","generation":"${generation}","nonce":"${nonce}","durationSeconds":${fourHours},"expiresAt":${expiresAt},"released":false,"extensions":${files}},"signature":"${seal(Buffer.from(bytes))}"}`;
    refs.set(ref, { revision: "first", body });

    const other = host(jobClaims(store, "host_b", testKeys));
    vi.advanceTimersByTime((fourHours - 60) * 1000);
    expect(await other.take(claimOf("run-b"))).toMatchObject({ kind: "elsewhere" });
    // Run out, and seen unchanged for longer than this Host's own claims last. Not for four hours.
    vi.advanceTimersByTime(CLAIM_TTL_MS + 2 * MINUTE);
    expect(await other.take(claimOf("run-b"))).toMatchObject({ kind: "elsewhere" });
    vi.advanceTimersByTime(CLAIM_TTL_MS);
    expect(await other.take(claimOf("run-b"))).toMatchObject({ kind: "taken" });
    await other.close();

    vi.setSystemTime(expiresAt * 1000 - MINUTE);
    refs.set(ref, { revision: "first", body });
    const holder = jobClaims(
      {
        ...store,
        compareAndSwapWork: (item, expected, next) => store.compareAndSwap(item, expected, next),
      },
      "host_a",
      testKeys,
    );
    // A push keeps the claim's end, so it must keep the duration that end came from.
    const work = { ref: "refs/heads/main", expectedHead: null, head: "a".repeat(40) };
    expect(await holder.push(merge, generation, work)).toBe("pushed");
    expect(JSON.parse(refs.get(ref)!.body).record).toMatchObject({
      durationSeconds: fourHours,
      expiresAt,
    });
    expect(await holder.renew(merge, generation)).toMatchObject({ kind: "held" });
    expect(JSON.parse(refs.get(ref)!.body).record.extensions).toEqual({ files: ["a.ts"] });
    refs.set(ref, { revision: "first", body: body.replace("a.ts", "b.ts") });
    await expect(holder.check(merge, generation)).rejects.toThrow("signature is invalid");
  });

  it("holds an issue for one run through Factory's own claim", async () => {
    const { refs, store } = sharedRefs();
    const base = "a".repeat(40);
    const item = { kind: "issue", repository, number: 3 } as const;
    let head: string | null = null;
    let afterPush = () => {};
    const port = createUnsignedHostLeasePort({
      repository,
      installation: "host_a",
      refs: {
        read: (number) => store.read({ ...item, number }),
        compareAndSwap: (number, expected, body) =>
          store.compareAndSwap({ ...item, number }, expected, body),
        async compareAndSwapWork(number, expected, body, work) {
          await work.authorize();
          if (head !== work.expectedHead) return false;
          if (!(await store.compareAndSwap({ ...item, number }, expected, body))) return false;
          head = work.head;
          afterPush();
          return true;
        },
      },
      now,
      prepare: async () => ({ brief: "Issue brief", checkedHeadSha: null, workBase: base }),
      verifyWorkBase: async () => true,
      readWorkHead: async () => head,
      ensureWorkBranch: async () => {},
      pushSavedWork: async () => base,
      isPrimary: () => true,
    });
    const a = host(createIssueWorkClaims({ repository, installation: "host_a", port, now }));
    const claim: RunClaim = { runId: "run-a", item };
    const work = {
      ref: "refs/heads/factory/issue-3",
      expectedHead: base,
      head: "b".repeat(40),
      builderProviderType: "codex",
    };
    expect(await a.take(claim)).toMatchObject({ kind: "taken", continueFrom: null });
    expect(await a.take({ ...claim, runId: "run-b" })).toMatchObject({ kind: "elsewhere" });
    // Taken again by the same run, it is written anew: how old it was is not known after a crash.
    const { revision } = refs.get(claimRefOf(item))!;
    expect(await a.take(claim)).toMatchObject({ kind: "taken" });
    expect(refs.get(claimRefOf(item))!.revision).not.toBe(revision);
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS + MINUTE);
    expect(await a.push({ ...claim, runId: "run-b" }, work)).toBe("lost");
    expect(await a.push(claim, work)).toBe("pushed");
    expect(head).toBe(work.head);

    // The claim runs out after the push landed and before it was confirmed.
    const next = { ...work, expectedHead: work.head, head: "c".repeat(40) };
    const before = refs.get(claimRefOf(item))!;
    const pushedAt = Date.now();
    afterPush = () => vi.setSystemTime(pushedAt + CLAIM_TTL_MS);
    await expect(a.push(claim, next)).rejects.toThrow("Could not confirm the push");
    expect(head).toBe(next.head);
    expect(a.lost).toEqual([claim]);
    afterPush = () => {};
    vi.setSystemTime(pushedAt);
    refs.set(claimRefOf(item), before);
    expect(await a.resume(claim)).toBe(true);

    // Somebody else's claim is in its place. The run learns of it at its next renewal.
    refs.delete(claimRefOf(item));
    await vi.advanceTimersByTimeAsync(CLAIM_TTL_MS);
    expect(a.lost).toEqual([claim, claim]);
  });
});

it("keeps Lean Factory and a run off the same issue on one Host", () => {
  const issue = { kind: "issue", repository, number: 3 } as const;
  expect(whyRunMayNotClaim(issue, true)).not.toBeNull();
  expect(whyRunMayNotClaim(issue, false)).toBeNull();
  expect(whyRunMayNotClaim(merge, true)).toBeNull();

  const elsewhere = { ...issue, repository: "owner/other" };
  // GitHub does not tell capital letters apart in a repository's name.
  expect(whyLeanMayNotTurnOn("Owner/Repo", [merge, elsewhere, issue])).not.toBeNull();
  expect(whyLeanMayNotTurnOn("Owner/Repo", [merge, elsewhere])).toBeNull();
});

it("serializes Host claims with Lean Factory mutual exclusion and caches one store per repo", async () => {
  const issue = { kind: "issue", repository, number: 9 } as const;
  let leanOn = false;
  let createdStores = 0;
  const takeStarted = Promise.withResolvers<void>();
  const finishTake = Promise.withResolvers<void>();
  const released: string[] = [];
  const expiresAtMs = Date.parse("2026-01-02T05:00:00.000Z");

  const hostClaims = createHostWorkClaims({
    isLeanOn: () => leanOn,
    now: () => new Date("2026-01-02T03:00:00.000Z"),
    claimsFor() {
      createdStores += 1;
      return {
        async take() {
          takeStarted.resolve();
          await finishTake.promise;
          return { kind: "taken", expiresAtMs, continueFrom: null };
        },
        renew: async () => ({ kind: "held", expiresAtMs }),
        check: async () => ({ kind: "held", expiresAtMs }),
        push: async () => "pushed",
        async release(item, generation) {
          released.push(
            `${item.repository}#${item.kind === "issue" ? item.number : item.name}:${generation}`,
          );
        },
      };
    },
  });

  const issueClaims = hostClaims.claimsFor(issue);
  expect(issueClaims).not.toBeNull();
  expect(hostClaims.claimsFor({ ...issue, repository: "OWNER/REPO" })).toBe(issueClaims);
  expect(createdStores).toBe(1);

  // While a run is mid-take, Lean cannot turn on for the same repository.
  const taking = issueClaims!.take(issue, "gen-1");
  await takeStarted.promise;
  let leanTurnedOn = false;
  const refusedWhileTaking = await hostClaims.guardLeanTurnOn("Owner/Repo", async () => {
    leanTurnedOn = true;
  });
  expect(refusedWhileTaking.kind).toBe("refused");
  expect(leanTurnedOn).toBe(false);
  finishTake.resolve();
  expect((await taking).kind).toBe("taken");
  expect(await hostClaims.heldWorkItems()).toEqual([issue]);

  // Even if Lean were forced on out of band, release still works and clears the hold.
  leanOn = true;
  expect((await issueClaims!.renew(issue, "gen-1")).kind).toBe("lost");
  expect(
    await issueClaims!.push(issue, "gen-1", {
      ref: "refs/heads/x",
      expectedHead: null,
      head: "a".repeat(40),
    }),
  ).toBe("lost");
  await issueClaims!.release(issue, "gen-1");
  expect(released).toEqual(["owner/repo#9:gen-1"]);
  expect(await hostClaims.heldWorkItems()).toEqual([]);

  // With Lean on, a new issue take is refused while a job take still proceeds.
  expect((await issueClaims!.take(issue, "gen-2")).kind).toBe("refused");
  const mergeClaims = hostClaims.claimsFor(merge);
  finishTake.resolve();
  expect((await mergeClaims!.take(merge, "gen-job")).kind).toBe("taken");

  // Once the issue hold is released, Lean can turn on cleanly.
  leanOn = false;
  const allowed = await hostClaims.guardLeanTurnOn("Owner/Repo", async () => {
    leanOn = true;
    return "enabled";
  });
  expect(allowed).toEqual({ kind: "allowed", value: "enabled" });
  expect((await issueClaims!.take(issue, "gen-3")).kind).toBe("refused");
});

it("keeps in-flight issue takes blocking Lean past CLAIM_TTL_MS and releases if Lean became active", async () => {
  const issue = { kind: "issue", repository, number: 11 } as const;
  let nowMs = Date.parse("2026-01-02T03:00:00.000Z");
  let leanOn = false;
  const takeStarted = Promise.withResolvers<void>();
  const finishTake = Promise.withResolvers<void>();
  const released: string[] = [];

  const hostClaims = createHostWorkClaims({
    isLeanOn: () => leanOn,
    now: () => new Date(nowMs),
    claimsFor: () => ({
      async take() {
        takeStarted.resolve();
        await finishTake.promise;
        return { kind: "taken", expiresAtMs: nowMs + CLAIM_TTL_MS, continueFrom: null };
      },
      renew: async () => ({ kind: "held", expiresAtMs: nowMs + CLAIM_TTL_MS }),
      check: async () => ({ kind: "held", expiresAtMs: nowMs + CLAIM_TTL_MS }),
      push: async () => "pushed",
      async release(item, generation) {
        released.push(
          `${item.repository}#${item.kind === "issue" ? item.number : item.name}:${generation}`,
        );
      },
    }),
  });

  const issueClaims = hostClaims.claimsFor(issue)!;
  const taking = issueClaims.take(issue, "gen-slow");
  await takeStarted.promise;

  // Even past CLAIM_TTL_MS while base.take() is still pending, Lean must still be refused.
  nowMs += CLAIM_TTL_MS + MINUTE;
  let turnedOn = false;
  const refusedPastTtl = await hostClaims.guardLeanTurnOn("Owner/Repo", async () => {
    turnedOn = true;
  });
  expect(refusedPastTtl.kind).toBe("refused");
  expect(turnedOn).toBe(false);

  // If Lean somehow became active before base.take() resolved, the late claim is released and refused.
  leanOn = true;
  finishTake.resolve();
  expect((await taking).kind).toBe("refused");
  expect(released).toEqual(["owner/repo#11:gen-slow"]);
  expect(await hostClaims.heldWorkItems()).toEqual([]);
});

// The proof that a push cannot outlive its claim has to come from Git itself. The hook is a shell
// script, so this does not run on Windows.
it.skipIf(process.platform === "win32")(
  "refuses a push from a Host that lost the job while it was about to push",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "vorteo-job-claim-"));
    const remote = join(directory, "remote");
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
        {
          encoding: "utf8",
          input: "",
        },
      ).trim();
    let ahead = 0;
    function gitHost(installation: string, clock = now, elapsed = elapsedMs) {
      const cwd = join(directory, installation);
      git("init", "--quiet", "--bare", cwd);
      git("-C", cwd, "remote", "add", "origin", remote);
      const store = createWorkItemStore({
        cwd,
        repository,
        localRemote: remote,
        chargeMutation: async () => {},
      });
      const options = { repository, installation, store, now: clock, elapsedMs: elapsed };
      const claims = createJobClaims({ ...options, keys: null });
      return host(claims, { now: clock, elapsedMs: elapsed });
    }
    try {
      git("init", "--quiet", "--bare", remote);
      const a = gitHost("host_a");
      const b = gitHost(
        "host_b",
        () => new Date(Date.now() + ahead),
        () => performance.now() + ahead,
      );
      const source = join(directory, "host_a");
      const tree = git("-C", source, "mktree");
      const commit = (message: string, ...parents: string[]) =>
        git("-C", source, "commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message);
      const base = commit("base");
      const next = commit("next", base);
      git("-C", source, "push", "--quiet", "origin", `${base}:refs/heads/main`);
      const main = () => git("-C", remote, "rev-parse", "refs/heads/main");
      const work = { ref: "refs/heads/main", expectedHead: base, sourceGitDirectory: source };

      await a.take(claimOf("run-a"));
      await expect(
        a.push(claimOf("run-a"), { ...work, head: commit("rewritten") }),
      ).rejects.toThrow("drop commits");
      await b.take(claimOf("run-b"));
      const stale = a.push(claimOf("run-a"), {
        ...work,
        head: next,
        async authorize() {
          // The holder has passed every check. Its clock stands still while another Host's moves on.
          ahead = CLAIM_TTL_MS + MINUTE;
          expect(await b.take(claimOf("run-b"))).toMatchObject({ kind: "taken" });
        },
      });
      expect(await stale).toBe("lost");
      expect(a.lost).toEqual([claimOf("run-a")]);
      expect(main()).toBe(base);

      expect(await b.push(claimOf("run-b"), { ...work, head: next })).toBe("pushed");
      expect(main()).toBe(next);

      // Another commit lands on the branch before the push can be confirmed. It landed all the same.
      const landed = commit("landed", next);
      const followed = commit("followed", landed);
      git("-C", source, "push", "--quiet", "origin", `${followed}:refs/heads/other`);
      writeFileSync(
        join(remote, "hooks", "post-receive"),
        `#!/bin/sh\ngit update-ref refs/heads/main ${followed} ${landed}\n`,
        { mode: 0o700 },
      );
      const last = { ...work, expectedHead: next, head: landed };
      expect(await b.push(claimOf("run-b"), last)).toBe("pushed");
      expect(main()).toBe(followed);
      await Promise.all([a.close(), b.close()]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    // Git is slow to start on a busy machine.
  },
  60_000,
);
