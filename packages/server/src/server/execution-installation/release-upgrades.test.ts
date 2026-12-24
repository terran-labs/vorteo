import { InstallationManagement } from "./management.js";
import { changeMaintenanceDelegation, maintenanceDelegationStatus } from "./owner-delegation.js";
import { ReleaseUpdates } from "./release-updates.js";
import { InstallationRestarts, type RestartExecutor, type RestartJournal } from "./restarts.js";
import { createInstallationSnapshots } from "./snapshots.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { HandoffOutcome } from "./coordinator-handoff.js";
import { memoryDelegationEvidence } from "./delegated-admission.js";
import {
  CoordinatorFollow,
  createCoordinatorFollowJournal,
  createUpgradeJournal,
  InstallationUpgrades,
  InstallerNotStarted,
  SourceUpgrades,
  type CoordinatorFollowPorts,
  type SourceFacts,
  type SourceUpgradePorts,
  type AdoptionOutcome,
  type UpgradeJournal,
  type UpgradePorts,
} from "./release-upgrades.js";

const RELEASE_COMMIT = "b".repeat(40);
const INSTALLED_COMMIT = "a".repeat(40);

let directory: string;
let journal: UpgradeJournal;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "release-upgrades-"));
  journal = createUpgradeJournal(directory);
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

/** Records every effect in order. Defaults describe a healthy upgrade. */
function fakePorts(changes: Partial<UpgradePorts> = {}) {
  const calls: string[] = [];
  let clock = Date.parse("2026-10-30T12:00:00Z");
  let hostJob: "running" | "succeeded" | "failed" = "running";
  let outcome: HandoffOutcome | null = null;
  let devImage = "sha256:old";
  let devRelease = "none";
  let adoption: AdoptionOutcome | null = null;
  const ports: UpgradePorts = {
    now: () => new Date(clock),
    conflict: () => null,
    adoptionRequired: false,
    launchAdoption: () => {
      calls.push("adopt");
    },
    adoptionOutcome: () => adoption,
    adoptionDeadlineMs: 60_000,
    hasContainer: true,
    coordinatorReplacement: null,
    currentCommit: () => INSTALLED_COMMIT,
    automaticAllowed: () => true,
    directHost: false,
    installerTurns: {
      holdInstallerTurns: async () => true,
      stopInstallerTurns: async () => false,
      releaseInstallerTurns: async () => true,
    },
    directHostBuild: false,
    launchHostBuild: () => {
      calls.push("host-build");
    },
    hostBuild: () => ({ status: "succeeded", detail: "Built" }),
    devOnline: async () => true,
    snapshotBeforeDev: async () => {
      calls.push("dev-snapshot");
    },
    busy: async () => null,
    resolveRelease: async () => RELEASE_COMMIT,
    snapshot: async () => {
      calls.push("snapshot");
      return "20261030T120000000Z";
    },
    fetchRelease: async () => {
      calls.push("fetch");
    },
    requestHostUpdate: async () => {
      calls.push("host-request");
      return "00000000-0000-4000-8000-00000000000a";
    },
    hostUpdate: () => ({ status: hostJob, detail: `Host job ${hostJob}` }),
    cancelHostUpdate: () => "queued",
    releaseHostHold: async () => true,
    hostRelease: () => "/releases/new",
    runningRelease: () => "/releases/old",
    coordinatorRelease: () => "/releases/old",
    launchCoordinatorSwap: (_upgrade, next, previous) => {
      calls.push(`swap ${previous} -> ${next}`);
    },
    coordinatorOutcome: () => outcome,
    coordinatorDeadlineMs: 60_000,
    prepareDev: async () => "image",
    devUpgradeMode: async () => "image",
    refreshDevScripts: async () => {
      calls.push("dev-refresh");
    },
    hasDevImage: async () => true,
    hostBuildDeadlineMs: 60_000,
    devRelease: async () => devRelease,
    buildDevRelease: async () => {
      calls.push("dev-release-build");
    },
    selectDevRelease: async (release) => {
      calls.push(`dev-select ${release}`);
      devRelease = release;
    },
    pruneDevReleases: async () => {
      calls.push("dev-prune");
    },
    devImage: async () => devImage,
    buildDevImage: async () => {
      calls.push("dev-build");
      return "sha256:new";
    },
    replaceDevImage: async (image) => {
      calls.push(`dev-replace ${image}`);
      devImage = image;
    },
    verifyDev: async () => {
      calls.push("dev-verify");
    },
    ...changes,
  };
  return {
    ports,
    calls,
    finishHost: (status: "succeeded" | "failed") => {
      hostJob = status;
    },
    reportCoordinator: (status: HandoffOutcome["status"]) => {
      outcome = {
        id: "00000000-0000-4000-8000-000000000000",
        status,
        detail: `Coordinator ${status}`,
        finishedAt: new Date(clock).toISOString(),
      };
    },
    advanceClock: (ms: number) => {
      clock += ms;
    },
    setDevImage: (image: string) => {
      devImage = image;
    },
    reportAdoption: (status: AdoptionOutcome["status"]) => {
      adoption = { status, detail: `Adoption ${status}` };
    },
  };
}

async function approved(upgrades: InstallationUpgrades) {
  const pending = await upgrades.request("release-26.10.3000");
  expect(pending).toMatchObject({ status: "pending", sourceCommit: RELEASE_COMMIT });
  return upgrades.decide(pending.id, pending.revision, "approve");
}

function statuses(upgrades: InstallationUpgrades) {
  const [upgrade] = upgrades.list();
  return { status: upgrade.status, steps: upgrade.steps.map((step) => step.status) };
}

test("finishes offline, then catches Dev up once after reconnect and idle across coordinator restarts", async () => {
  let online = false;
  let working = true;
  let installed = INSTALLED_COMMIT;
  const fake = fakePorts({
    directHost: true,
    directHostBuild: true,
    currentCommit: () => installed,
    devOnline: async () => online,
    busy: async (target) => (target === "container-daemon" && working ? "busy" : null),
  });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  fake.finishHost("succeeded");
  for (let i = 0; i < 4; i++) await upgrades.drain();
  fake.reportCoordinator("succeeded");
  installed = RELEASE_COMMIT;
  await upgrades.drain();
  expect(statuses(upgrades)).toEqual({
    status: "succeeded",
    steps: ["succeeded", "succeeded", "succeeded", "succeeded", "skipped"],
  });
  expect(upgrades.dispatching()).toBe(false);
  const resumed = new InstallationUpgrades(journal, fake.ports);
  await resumed.drain();
  online = true;
  await new InstallationUpgrades(journal, fake.ports).drain();
  expect(fake.calls.some((call) => call.startsWith("dev-"))).toBe(false);
  working = false;
  installed = INSTALLED_COMMIT;
  await new InstallationUpgrades(journal, fake.ports).drain();
  expect(fake.calls).not.toContain("dev-snapshot");
  installed = RELEASE_COMMIT;
  const ready = new InstallationUpgrades(journal, fake.ports);
  await ready.drain();
  await new InstallationUpgrades(journal, fake.ports).drain();
  expect(statuses(ready).steps.at(-1)).toBe("succeeded");
  expect(fake.calls.find((call) => call.startsWith("dev-"))).toBe("dev-snapshot");
  expect(fake.calls.filter((call) => call === "host-request")).toHaveLength(1);
  expect(fake.calls.filter((call) => call === "dev-verify")).toHaveLength(1);
});

test("releases an existing Dev wait after disconnection without a replacement", async () => {
  const fake = fakePorts({
    busy: async (target) => (target === "container-daemon" ? "unknown" : null),
  });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  const pending = await upgrades.request("release-26.10.3000");
  upgrades.decide(pending.id, pending.revision, "approve-after-work");
  fake.finishHost("succeeded");
  await upgrades.drain();
  fake.reportCoordinator("succeeded");
  await upgrades.drain();
  await upgrades.drain();
  expect(statuses(upgrades).steps.at(-1)).toBe("running");
  const restarted = new InstallationUpgrades(journal, {
    ...fake.ports,
    devOnline: async () => false,
  });
  await restarted.drain();
  expect(statuses(restarted).status).toBe("succeeded");
  expect(statuses(restarted).steps.at(-1)).toBe("skipped");
  expect(fake.calls).not.toContain("dev-replace sha256:new");
});

test("updates Dev from the records an installer upgrade leaves for an offline Dev", async () => {
  // The shapes scripts/installer/upgrade.mjs writes while no coordinator runs: the waiting
  // upgrade it replaced (supersedeIn) and its own upgrade (recordDeferredDev). Keep them in step.
  const at = "2026-10-30T11:00:00.000Z";
  const done = (name: string) => ({
    name,
    status: "succeeded",
    detail: "",
    startedAt: at,
    finishedAt: at,
  });
  const finished = ["snapshot", "fetch", "host", "coordinator"].map(done);
  const upgrade = {
    createdAt: at,
    approvedAt: at,
    snapshotId: "20261030T110000000Z",
    detail: "",
  };
  writeFileSync(
    path.join(directory, "journal.json"),
    JSON.stringify({
      version: 1,
      upgrades: [
        {
          ...upgrade,
          id: "00000000-0000-4000-8000-0000000000b1",
          revision: "00000000-0000-4000-8000-0000000000c1",
          release: "release-26.10.2999",
          sourceCommit: INSTALLED_COMMIT,
          previousCommit: null,
          status: "cancelled",
          steps: [...finished, { name: "dev", status: "skipped", detail: "", startedAt: at }],
          origin: "update-check",
          automatic: true,
          restart: "after-work",
          private: {
            hostJobId: "00000000-0000-4000-8000-00000000000a",
            coordinatorNext: "/releases/old",
            coordinatorPrevious: "/releases/older",
            coordinatorLaunchedAt: at,
            devPreviousImage: "sha256:old",
            devImage: "sha256:built",
            devMode: "image",
          },
        },
        {
          ...upgrade,
          id: "00000000-0000-4000-8000-0000000000b2",
          revision: "00000000-0000-4000-8000-0000000000c2",
          release: "release-26.10.3000",
          sourceCommit: RELEASE_COMMIT,
          previousCommit: INSTALLED_COMMIT,
          status: "succeeded",
          steps: [...finished, { name: "dev", status: "skipped", detail: "", finishedAt: at }],
          origin: "owner",
          private: {},
          deferredDev: "offline",
        },
      ],
    }),
  );
  const fake = fakePorts({ currentCommit: () => RELEASE_COMMIT });
  const upgrades = new InstallationUpgrades(createUpgradeJournal(directory), fake.ports);
  for (let i = 0; i < 3; i++) await upgrades.drain();
  expect(statuses(upgrades)).toEqual({
    status: "succeeded",
    steps: ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded"],
  });
  expect(fake.calls.filter((call) => !call.startsWith("dev-"))).toEqual([]);
  expect(fake.calls).toContain("dev-replace sha256:new");
  expect(fake.calls.at(-1)).toBe("dev-verify");
  expect(upgrades.list().map((job) => job.status)).toEqual(["succeeded", "cancelled"]);
});

async function deferredUpgrade() {
  const fake = fakePorts({ devOnline: async () => false });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  const job = await approved(upgrades);
  fake.finishHost("succeeded");
  await upgrades.drain();
  fake.reportCoordinator("succeeded");
  await upgrades.drain();
  await upgrades.drain();
  expect(statuses(upgrades).steps.at(-1)).toBe("skipped");
  fake.ports.devOnline = async () => true;
  fake.ports.currentCommit = () => RELEASE_COMMIT;
  return { ...fake, upgrades, id: job.id };
}

test("retries deferred Dev after a concurrent snapshot finishes", async () => {
  const { ports, calls, upgrades } = await deferredUpgrade();
  // Keep the owner's capture inside the snapshot lock until the first drain returns.
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const service = createInstallationSnapshots({
    root: path.join(directory, "snapshots"),
    sources: () => [
      { type: "docker", kind: "dev-home", docker: "/unused", container: "dev", path: "/home" },
    ],
    ports: {
      now: ports.now,
      exportDocker: async (_source, file) => {
        entered.resolve();
        await release.promise;
        writeFileSync(file, "fixture");
      },
      importDocker: async () => undefined,
    },
  });
  ports.snapshotBeforeDev = async () => {
    await service.take({ reason: "upgrade" });
  };
  const first = service.take({ reason: "owner" });
  try {
    await Promise.race([entered.promise, first]);
    await upgrades.drain();
    expect(calls).not.toContain("dev-build");
    expect(upgrades.active()?.status).toBe("running");
  } finally {
    release.resolve();
    await first;
  }
  const recovered = new InstallationUpgrades(journal, ports);
  await recovered.drain();
  await new InstallationUpgrades(journal, ports).drain();
  expect(calls.filter((call) => call === "dev-build")).toHaveLength(1);
  expect(statuses(recovered).steps.at(-1)).toBe("succeeded");
  expect(calls.filter((call) => call === "dev-verify")).toHaveLength(1);
});

async function deferredWithRejections() {
  const fake = await deferredUpgrade();
  const { ports, upgrades } = fake;
  ports.resolveRelease = async () => "c".repeat(40);
  for (let i = 0; i < 21; i++) {
    const offer = await upgrades.request("release-26.10.3001");
    upgrades.decide(offer.id, offer.revision, "reject");
  }
  let probes = 0;
  ports.busy = async () => (++probes === 2 ? "busy" : null);
  expect(journal.read()).toHaveLength(20);
  return fake;
}

test("keeps an expired catch-up retry across pruning and restart", async () => {
  const { ports, calls, upgrades, id, advanceClock } = await deferredWithRejections();
  // Keep all requests in memory until expiry. Reloading earlier masks eviction.
  await upgrades.drain();
  expect(upgrades.active()?.safeWait?.step).toBe("dev");
  advanceClock(25 * 3600000);
  await upgrades.drain();
  expect(upgrades.active()).toBeNull();
  expect(journal.read()).toHaveLength(20);
  const recovered = new InstallationUpgrades(journal, ports);
  const failed = recovered.list().find((job) => job.id === id);
  expect(failed?.status).toBe("failed");
  recovered.decide(id, failed!.revision, "retry-wait");
  await recovered.drain();
  await new InstallationUpgrades(journal, ports).drain();
  expect(calls.filter((call) => call.startsWith("dev-replace"))).toHaveLength(1);
  expect(calls.filter((call) => call === "dev-verify")).toHaveLength(1);
});

test("retains deferred and running Dev across twenty later rejected requests and reloads", async () => {
  const { ports, calls, id } = await deferredWithRejections();
  const resumed = new InstallationUpgrades(journal, ports);
  await resumed.drain();
  expect(resumed.active()?.id).toBe(id);
  const ready = new InstallationUpgrades(journal, ports);
  await ready.drain();
  expect(
    ready
      .list()
      .find((item) => item.id === id)
      ?.steps.at(-1)?.status,
  ).toBe("succeeded");
  expect(calls.filter((call) => call === "dev-verify")).toHaveLength(1);
});

test.each(["image", "release"] as const)(
  "does not swap a stale %s after waiting for idle",
  async (mode) => {
    const { ports, calls, upgrades } = await deferredUpgrade();
    ports.prepareDev = async () => mode;
    let probes = 0;
    ports.busy = async () => {
      if (++probes === 2) return "busy";
      if (probes === 3) ports.currentCommit = () => INSTALLED_COMMIT;
      return null;
    };
    await upgrades.drain();
    expect(upgrades.active()?.status).toBe("running");
    const resumed = new InstallationUpgrades(journal, ports);
    await resumed.drain();
    expect(
      calls.some((call) => call.startsWith("dev-replace") || call.startsWith("dev-select")),
    ).toBe(false);
    expect(statuses(resumed).steps.at(-1)).toBe("skipped");
  },
);

test.each(["snapshot", "idle"] as const)(
  "retries after an unreadable Host revision following the %s check",
  async (phase) => {
    const { ports, calls, upgrades } = await deferredUpgrade();
    let readable = true;
    let probes = 0;
    ports.currentCommit = () => (readable ? RELEASE_COMMIT : null);
    ports.prepareDev = async () => (phase === "snapshot" ? "image" : "release");
    ports.snapshotBeforeDev = async () => {
      calls.push("dev-snapshot");
      if (phase === "snapshot") readable = false;
    };
    ports.busy = async () => {
      if (++probes === 2 && phase === "idle") readable = false;
      return null;
    };
    await upgrades.drain();
    const resumed = new InstallationUpgrades(journal, ports);
    await resumed.drain();
    expect(resumed.active()?.status).toBe("running");
    const swaps = () =>
      calls.filter((call) => call.startsWith("dev-replace") || call.startsWith("dev-select"));
    expect(swaps()).toHaveLength(0);
    expect(calls).not.toContain("dev-verify");
    readable = true;
    await resumed.drain();
    await resumed.drain();
    expect(statuses(resumed).steps.at(-1)).toBe("succeeded");
    expect(swaps()).toHaveLength(1);
    expect(calls.filter((call) => call === "dev-verify")).toHaveLength(1);
    expect(calls.filter((call) => call === "dev-snapshot")).toHaveLength(1);
  },
);

test("abandons catch-up before building if the Host changes during the snapshot", async () => {
  const { ports, calls, upgrades } = await deferredUpgrade();
  ports.snapshotBeforeDev = async () => {
    ports.currentCommit = () => INSTALLED_COMMIT;
  };
  await upgrades.drain();
  expect(calls).not.toContain("dev-build");
  expect(statuses(upgrades).steps.at(-1)).toBe("skipped");
});

test("keeps an installer-built Host job and requests it only once", async () => {
  // Installer-made Hosts return `installer-<upgrade id>`. The journal once refused that ID,
  // so every tick relaunched the Host build and the upgrade stayed running forever.
  const fake = fakePorts({
    requestHostUpdate: async (upgrade) => {
      fake.calls.push("host-request");
      return `installer-${upgrade.id}`;
    },
  });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  await upgrades.drain();
  await upgrades.drain();
  expect(fake.calls.filter((call) => call === "host-request")).toHaveLength(1);
  fake.finishHost("failed");
  await upgrades.drain();
  expect(statuses(upgrades).status).toBe("failed");
});

test.each(["failed", "succeeded"] as const)(
  "a detached installer retains admission until its late %s outcome across recovery",
  async (outcome) => {
    const fake = fakePorts({
      directHost: true,
      verifyRunningHost: async () => {
        if (outcome !== "succeeded") throw new Error("Unknown worker");
      },
      requestHostUpdate: async (upgrade) => {
        fake.calls.push("host-request");
        return `installer-${upgrade.id}`;
      },
    });
    const upgrades = new InstallationUpgrades(journal, fake.ports);
    const release = vi.spyOn(fake.ports.installerTurns, "releaseInstallerTurns");
    const request = await upgrades.request("release-26.10.3000");
    upgrades.decide(request.id, request.revision, "approve-after-work");
    await upgrades.drain();
    const hold = journal.read()[0]?.installerHold;
    expect(hold).toBeDefined();
    fake.advanceClock(fake.ports.hostBuildDeadlineMs + 5 * 60_000);
    const recovered = new InstallationUpgrades(journal, fake.ports);
    await recovered.drain();
    expect(statuses(recovered).status).toBe("failed");
    expect(release).not.toHaveBeenCalled();
    const reopened = new InstallationUpgrades(journal, fake.ports);
    expect(reopened.dispatching()).toBe(true);
    await expect(reopened.request("release-26.10.3001")).rejects.toThrow("previous Host installer");
    await reopened.drain();
    expect(reopened.dispatching()).toBe(true);
    expect(release).not.toHaveBeenCalled();
    fake.finishHost(outcome);
    await reopened.drain();
    expect(release).toHaveBeenCalledExactlyOnceWith(
      hold!.id,
      outcome === "succeeded" ? "ready" : "cancelled",
    );
    expect(reopened.list()[0].effectiveCommit).toBe(
      outcome === "succeeded" ? RELEASE_COMMIT : undefined,
    );
    expect(statuses(reopened).status).toBe("failed");
    expect(new InstallationUpgrades(journal, fake.ports).dispatching()).toBe(false);
    expect(fake.calls.filter((call) => call === "host-request")).toHaveLength(1);
  },
);

test.each([true, false])(
  "a late installer receipt also needs a verified running Host: %s",
  async (verified) => {
    const verifyRunningHost = vi.fn(async (commit: string) => {
      if (!verified || commit !== RELEASE_COMMIT) throw new Error("Unknown running release");
    });
    const fake = fakePorts({ directHost: true, verifyRunningHost });
    const upgrades = new InstallationUpgrades(journal, fake.ports);
    await approved(upgrades);
    await upgrades.drain();
    fake.advanceClock(fake.ports.hostBuildDeadlineMs + 1);
    fake.finishHost("succeeded");
    const recovered = new InstallationUpgrades(journal, fake.ports);
    await recovered.drain();
    expect(statuses(recovered).steps[2]).toBe(verified ? "succeeded" : "failed");
    expect(verifyRunningHost).toHaveBeenCalledWith(RELEASE_COMMIT);
    expect(fake.calls.filter((call) => call === "host-request")).toHaveLength(1);
  },
);

test("waits for a running Host release cleanup before restarting the coordinator", async () => {
  // The Host step starts a cleanup; restarting the coordinator under it cut one part way.
  let cleaning = true;
  const fake = fakePorts({ hostReleaseCleanupRunning: () => cleaning });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  await upgrades.drain();
  fake.finishHost("succeeded");
  await upgrades.drain();
  await upgrades.drain();
  expect(fake.calls.some((call) => call.startsWith("swap"))).toBe(false);
  expect(upgrades.list()[0]!.steps[3]).toMatchObject({
    status: "running",
    detail: expect.stringContaining("Waiting for Host release cleanup to finish"),
  });
  cleaning = false;
  await upgrades.drain();
  expect(fake.calls.at(-1)).toBe("swap /releases/old -> /releases/new");
});

test("restarts the coordinator after 30 minutes even if a Host release cleanup still runs", async () => {
  // A cleanup cut by a restart is safe; the bound keeps an upgrade from waiting forever.
  const fake = fakePorts({ hostReleaseCleanupRunning: () => true });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  await upgrades.drain();
  fake.finishHost("succeeded");
  await upgrades.drain();
  fake.advanceClock(30 * 60_000 - 1);
  await upgrades.drain();
  expect(fake.calls.some((call) => call.startsWith("swap"))).toBe(false);
  fake.advanceClock(1);
  await upgrades.drain();
  expect(fake.calls.at(-1)).toBe("swap /releases/old -> /releases/new");
});

test("runs every step in order and records each one", async () => {
  const fake = fakePorts();
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  await upgrades.drain();
  expect(fake.calls).toEqual(["snapshot", "fetch", "host-request"]);
  expect(statuses(upgrades).steps).toEqual([
    "succeeded",
    "succeeded",
    "running",
    "pending",
    "pending",
  ]);
  fake.finishHost("succeeded");
  await upgrades.drain();
  expect(fake.calls.at(-1)).toBe("swap /releases/old -> /releases/new");
  fake.reportCoordinator("succeeded");
  await upgrades.drain();
  expect(fake.calls.slice(-3)).toEqual(["dev-build", "dev-replace sha256:new", "dev-verify"]);
  expect(statuses(upgrades)).toEqual({
    status: "succeeded",
    steps: ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded"],
  });
  expect(upgrades.list()[0].snapshotId).toBe("20261030T120000000Z");
});

async function pausedDev() {
  const fake = fakePorts({ busy: async () => "agents working" });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  const pending = await upgrades.request("release-26.10.3000");
  upgrades.decide(pending.id, pending.revision, "approve-after-work");
  fake.finishHost("succeeded");
  await upgrades.drain();
  fake.reportCoordinator("succeeded");
  await upgrades.drain();
  await upgrades.drain();
  fake.ports.currentCommit = () => RELEASE_COMMIT;
  const job = upgrades.active()!;
  expect(job.safeWait?.step).toBe("dev");
  return { ...fake, upgrades, job };
}

test.each(["cancel-remaining", "defer-dev"] as const)(
  "owner can %s only between safe polls",
  async (action) => {
    const { ports, upgrades, calls, job } = await pausedDev();
    const poll = upgrades.drain();
    expect(() => upgrades.decide(job.id, job.revision, action)).toThrow();
    await poll;
    const done = upgrades.decide(job.id, job.revision, action);
    expect(done.steps.slice(0, 4)).toEqual(job.steps.slice(0, 4));
    expect(done.status).toBe(action === "defer-dev" ? "succeeded" : "cancelled");
    expect(done.safeWait).toBeUndefined();
    expect(calls).not.toContain("dev-verify");
    expect(() => upgrades.decide(job.id, job.revision, action)).toThrow();
    ports.busy = async () => null;
    await new InstallationUpgrades(journal, ports).drain();
    expect(calls.filter((call) => call === "dev-verify")).toHaveLength(
      action === "defer-dev" ? 1 : 0,
    );
  },
);

/**
 * An upgrade whose Host step runs through a real restart queue, with one Host turn still
 * running. `install` stands in for the Host installer once the job is dispatched.
 */
function queuedHost(install: NonNullable<RestartExecutor["installUpdate"]>) {
  let saved: ReturnType<RestartJournal["read"]> = [];
  const release = vi.fn(async () => true);
  const installUpdate = vi.fn(install);
  const restarts = new InstallationRestarts(
    {
      read: () => structuredClone(saved),
      write: (jobs) => {
        saved = structuredClone(jobs);
      },
    },
    {
      restart: async () => "ready",
      restartWhenIdle: async () => "ready",
      inspect: async () => ({
        target: "host",
        checkedAt: new Date().toISOString(),
        agents: [{ id: "task", title: "A running turn", status: "running" }],
        pendingStarts: 0,
        idleRestartSupported: true,
        error: null,
      }),
      holdCurrentTurns: async () => {},
      releaseCurrentTurns: async () => {},
      captureRestartContinuation: async () => {},
      releaseRestartContinuation: release,
      prepareInstallation: async () => {},
      installUpdate,
      verifyLateHostUpdate: async () => {
        throw new Error("The Host does not answer");
      },
    } as RestartExecutor,
  );
  const update = {
    sourceCommit: RELEASE_COMMIT,
    baseCommit: INSTALLED_COMMIT,
    sha256: "c".repeat(64),
    bytes: 12,
  };
  const fake = fakePorts({
    requestHostUpdate: async (upgrade) => {
      const job = restarts.request(
        { target: "host", reason: `Upgrade (${upgrade.id})` },
        "owner",
        update,
      );
      const decision = upgrade.restart === "after-work" ? "finish-current-turns" : "approve";
      return restarts.decide(job.id, job.revision, decision, update.sha256).id;
    },
    hostUpdate: (id) => {
      const job = restarts.list().find((item) => item.id === id);
      if (job?.status === "succeeded") return { status: "succeeded", detail: job.detail };
      const over = !job || job.status === "failed" || job.status === "rejected";
      return { status: over ? "failed" : "running", detail: job?.detail ?? "" };
    },
    cancelHostUpdate: (id) => restarts.cancelForUpgrade(id),
    releaseHostHold: (id) => restarts.releaseHoldNow(id),
    hostHoldPending: (id) => restarts.holdPending(id),
  });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  return { upgrades, restarts, release, installUpdate, hostJob: () => restarts.list()[0] };
}

const CANCELLED_AT_HOST = {
  status: "cancelled",
  steps: ["succeeded", "succeeded", "skipped", "skipped", "skipped"],
};

test("Cancel install ends a Host job that still waits for turns and releases its hold at once", async () => {
  const { upgrades, restarts, release, installUpdate, hostJob } = queuedHost(async () => "unused");
  const pending = await upgrades.request("release-26.10.3000");
  // Nothing is installing yet, so there is nothing for Cancel install to end.
  await expect(upgrades.cancelRunning(pending.id, "the owner")).rejects.toThrow("not installing");
  upgrades.decide(pending.id, pending.revision, "approve-after-work");
  await upgrades.drain();
  // The queue builds, then holds new messages while the running turn finishes.
  await restarts.drain();
  expect(hostJob()).toMatchObject({ status: "approved", continuationCaptureRequested: true });

  const done = await upgrades.cancelRunning(pending.id, "the owner");
  expect(done.detail).toContain("the owner");
  expect(done.detail).not.toContain("half done");
  expect(statuses(upgrades)).toEqual(CANCELLED_AT_HOST);
  // Released by the cancel itself, before any later queue tick.
  expect(hostJob()).toMatchObject({ status: "rejected", holdReleased: true });
  expect(release).toHaveBeenCalledWith("host", hostJob().id, "cancelled");

  await restarts.drain();
  await upgrades.drain();
  expect(installUpdate).not.toHaveBeenCalled();
  expect(upgrades.dispatching()).toBe(false);
  await expect(upgrades.cancelRunning(pending.id, "the owner")).rejects.toThrow("not installing");
});

test("Cancel install on an activating Host job releases the hold and lets the Host finish", async () => {
  const activating = Promise.withResolvers<void>();
  const { upgrades, restarts, release, installUpdate, hostJob } = queuedHost(
    async (_job, options) => {
      // The release link switches here; cancelling now must not skip interface publication.
      options.onPhase?.("readiness");
      await activating.promise;
      const stillOwned = options.onPhase?.("publication");
      stillOwned?.();
      return "Installed";
    },
  );
  const running = await approved(upgrades);
  await upgrades.drain();
  const dispatch = restarts.drain();
  await vi.waitFor(() => expect(installUpdate).toHaveBeenCalled());
  expect(hostJob().status).toBe("running");

  // The Host is restarting and does not confirm the release yet.
  release.mockResolvedValueOnce(false);
  const done = await upgrades.cancelRunning(running.id, "the owner");
  expect(done.detail).toContain("finish on their own");
  expect(done.detail).toContain("has not confirmed");
  expect(statuses(upgrades)).toEqual(CANCELLED_AT_HOST);
  expect(release).toHaveBeenCalledWith("host", hostJob().id, "cancelled");
  expect(hostJob().status).toBe("running");

  // The job is not replayed, publishes, and records its own outcome; the upgrade stays ended.
  activating.resolve();
  await dispatch;
  await restarts.drain();
  await upgrades.drain();
  expect(hostJob()).toMatchObject({ status: "succeeded", holdReleased: true });
  expect(installUpdate).toHaveBeenCalledOnce();
  expect(statuses(upgrades)).toEqual(CANCELLED_AT_HOST);
  // The warning is read from the job, so it goes once the queue's retry released the hold.
  expect(upgrades.list()[0].detail).not.toContain("has not confirmed");
});

test("an upgrade stops waiting for a Host job that outlasts its build and activation deadlines", async () => {
  const ended: string[] = [];
  const fake = fakePorts({
    cancelHostUpdate: (id) => {
      ended.push(`cancel ${id}`);
      return "activating";
    },
    releaseHostHold: async (id) => ended.push(`release ${id}`),
  });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  await upgrades.drain();
  // The fake build deadline is one minute; activation is allowed an hour after it.
  fake.advanceClock(60 * 60_000);
  await upgrades.drain();
  expect(upgrades.active()?.status).toBe("running");
  expect(ended).toEqual([]);
  fake.advanceClock(2 * 60_000);
  await upgrades.drain();
  const job = "00000000-0000-4000-8000-00000000000a";
  expect(ended).toEqual([`cancel ${job}`, `release ${job}`]);
  expect(upgrades.list()[0]).toMatchObject({
    status: "failed",
    detail: expect.stringContaining("released its hold on new messages"),
  });
});

test("a delegated Host agent cancels a paused upgrade through installation management, never mid-poll", async () => {
  if (typeof process.getuid !== "function") return;
  const { ports, upgrades, calls, job } = await pausedDev();
  mkdirSync(path.join(directory, "state"), { mode: 0o700 });
  const stateDir = realpathSync(path.join(directory, "state"));
  changeMaintenanceDelegation(stateDir, {
    expectedRevision: maintenanceDelegationStatus(stateDir).revision,
    enabled: true,
  });
  const management = new InstallationManagement(
    stateDir,
    new InstallationRestarts({ read: () => [], write: () => {} }, {} as RestartExecutor),
    undefined,
    () => ({
      installationId: "inst-upgrade-test",
      hostAgentTokenHash: "a".repeat(64),
      containerAgentTokenHash: "b".repeat(64),
      ownerPasswordHash: "c".repeat(64),
    }),
    {
      follow: () => null,
      settings: {
        list: () => [],
        decide: () => {
          throw new Error("unused");
        },
      },
      releaseUpgrades: () => upgrades,
    },
  );
  const { authority, jobs } = await management.snapshot();
  const entry = jobs.find((item) => item.id === job.id)!;
  const exact = {
    authorityRevision: authority.revision,
    kind: entry.kind,
    id: entry.id,
    revision: entry.revision,
    jobSha256: entry.jobSha256,
  };

  // A poll in flight may be about to build or replace Dev, so nothing stops until it ends.
  const busy = Promise.withResolvers<string>();
  ports.busy = () => busy.promise;
  const poll = upgrades.drain();
  await expect(management.cancel({ ...exact, receiptId: randomUUID() })).rejects.toThrow();
  expect(upgrades.active()?.status).toBe("running");
  busy.resolve("agents working");
  await poll;

  // The same request, by ID, revision and digest, is accepted once the upgrade is paused again.
  const receiptId = randomUUID();
  expect(await management.cancel({ ...exact, receiptId })).toMatchObject({
    actor: "host-agent",
    status: "completed",
    result: { id: job.id, status: "cancelled" },
  });
  expect(management.receipt(receiptId)).toMatchObject({ status: "completed" });
  expect(upgrades.active()).toBeNull();
  expect(upgrades.list()[0].steps.slice(0, 4)).toEqual(job.steps.slice(0, 4));
  expect(calls).not.toContain("dev-verify");
});

test("an expired Dev wait survives restart, releases the queue and retries only by owner decision", async () => {
  const { ports, advanceClock, calls, job, upgrades } = await pausedDev();
  ports.waitLimit = () => "1h";
  advanceClock(59 * 60000);
  await upgrades.drain();
  expect(upgrades.active()?.revision).toBe(job.revision);
  advanceClock(60000);
  ports.busy = async () => null;
  const resumed = new InstallationUpgrades(journal, ports);
  const read = Promise.withResolvers<ReturnType<ReleaseUpdates["policy"]>>();
  const updates = new ReleaseUpdates({ read: () => read.promise, write: async () => {} }, resumed, {
    now: ports.now,
    listReleases: async () => [],
    installedVersion: () => null,
  });
  ports.waitLimit = () => updates.waitLimit();
  const beforeLoad = [...calls];
  const loading = updates.load();
  await resumed.drain();
  expect(resumed.active()?.revision).toBe(job.revision);
  expect(calls).toEqual(beforeLoad);
  read.resolve({ mode: "manual", channel: "stable", waitLimit: "1h" });
  await loading;
  await resumed.drain();
  expect(resumed.active()).toBeNull();
  expect(calls).not.toContain("dev-verify");
  const expired = resumed.list()[0];
  expect(expired.status).toBe("failed");
  expect(expired.safeWait).toEqual(job.safeWait);
  resumed.decide(job.id, expired.revision, "retry-wait");
  await resumed.drain();
  expect(calls.filter((call) => call === "host-request")).toHaveLength(1);
  expect(calls.filter((call) => call === "dev-verify")).toHaveLength(1);
});

test.each(["succeeded", "failed"] as const)(
  "a built installer holds admission through recovery and releases when activation %s",
  async (result) => {
    const events: string[] = [];
    let busy = true;
    let held: string | undefined;
    const fake = fakePorts({
      directHost: true,
      directHostBuild: true,
      hasContainer: false,
      installerTurns: new InstallationRestarts({ read: () => [], write: () => {} }, {
        restart: async () => {
          throw new Error("The installer owns activation");
        },
        releaseCurrentTurns: async () => {},
        async captureRestartContinuation(target, id) {
          expect(target).toBe("host");
          expect(journal.read()[0]?.installerHold?.id).toBe(id);
          events.push("captured");
        },
        async holdCurrentTurns(_target, id, deadline) {
          events.push("held");
          if (held) expect(id).toBe(held);
          held = id;
          expect(deadline).toBe(Date.parse("2026-10-30T12:10:00Z"));
          return true;
        },
        async stopHeldTurns(_target, id) {
          expect(id).toBe(held);
          events.push("stop");
          busy = false;
          return true;
        },
        async releaseRestartContinuation(_target, id, outcome) {
          expect(id).toBe(held);
          events.push(outcome);
          held = undefined;
          return true;
        },
      } as RestartExecutor),
      busy: async (_target, id) => {
        expect(id).toBe(held);
        events.push(held ? "checked" : "unprotected");
        return busy ? "1 agent" : null;
      },
    });
    const pipeline = new InstallationUpgrades(journal, fake.ports);
    const request = await pipeline.request("release-26.10.3000");
    pipeline.decide(request.id, request.revision, "approve-after-work");
    await pipeline.drain();
    expect(events).toEqual([]);
    await pipeline.drain();
    expect(events).toEqual(["captured", "held", "checked"]);
    expect(fake.calls).not.toContain("host-request");
    const recovered = new InstallationUpgrades(journal, fake.ports);
    fake.advanceClock(600_000);
    await recovered.drain();
    expect(events.slice(-3)).toEqual(["held", "checked", "stop"]);
    expect(fake.calls).not.toContain("host-request");
    await recovered.drain();
    expect(fake.calls).toContain("host-request");
    expect(held).toBeTruthy();
    fake.finishHost(result);
    await recovered.drain();
    expect(events.at(-1)).toBe(result === "succeeded" ? "ready" : "cancelled");
    expect(held).toBeUndefined();
  },
);

test.each(["cancel", "nonlaunch"])(
  "an installer %s retries an unconfirmed release after coordinator recovery",
  async (scenario) => {
    const release = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const fake = fakePorts({
      directHost: true,
      busy: async () => (scenario === "cancel" ? "busy" : null),
      requestHostUpdate: async () => {
        throw new InstallerNotStarted("Spawn failed");
      },
    });
    fake.ports.installerTurns.releaseInstallerTurns = release;
    const pipeline = new InstallationUpgrades(journal, fake.ports);
    const request = await pipeline.request("release-26.10.3000");
    pipeline.decide(request.id, request.revision, "approve-after-work");
    await pipeline.drain();
    if (scenario === "cancel") await pipeline.cancelRunning(request.id, "owner");
    else expect(pipeline.list()[0].status).toBe("failed");
    expect(release).toHaveBeenCalledWith(expect.any(String), "cancelled");
    const recovered = new InstallationUpgrades(journal, fake.ports);
    await recovered.drain();
    expect(release).toHaveBeenCalledTimes(2);
    expect(release.mock.calls[0]).toEqual(release.mock.calls[1]);
    expect(recovered.dispatching()).toBe(false);
    expect(fake.calls).not.toContain("host-request");
  },
);

test("cancelling an installer that is still taking its hold releases the Host at once", async () => {
  const saving = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<boolean>();
  const release = vi.fn(async () => {
    // The Host ends an unfinished save when it hears of the cancellation.
    saved.reject(new Error("This restart was cancelled"));
    return true;
  });
  const fake = fakePorts({ directHost: true });
  fake.ports.installerTurns.holdInstallerTurns = () => {
    saving.resolve();
    return saved.promise;
  };
  fake.ports.installerTurns.releaseInstallerTurns = release;
  const pipeline = new InstallationUpgrades(journal, fake.ports);
  const request = await pipeline.request("release-26.10.3000");
  pipeline.decide(request.id, request.revision, "approve-after-work");
  const draining = pipeline.drain();
  await saving.promise;
  await pipeline.cancelRunning(request.id, "owner");
  expect(release).toHaveBeenCalledWith(expect.any(String), "cancelled");
  await draining;
  await pipeline.drain();
  expect(pipeline.list()[0].status).toBe("cancelled");
  expect(journal.read()[0]?.installerHold).toBeUndefined();
  expect(fake.calls).not.toContain("host-request");
});

test("Host wait refuses Dev deferral and requires new approval on expiry", async () => {
  const fake = fakePorts({ directHost: true, busy: async () => "busy", waitLimit: () => "off" });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  const request = await upgrades.request("release-26.10.3000");
  upgrades.decide(request.id, request.revision, "approve-after-work");
  await upgrades.drain();
  fake.advanceClock(60_000);
  await upgrades.drain();
  const job = upgrades.active()!;
  expect(job.safeWait?.step).toBe("host");
  expect(() => upgrades.decide(job.id, job.revision, "defer-dev")).toThrow();
  fake.ports.waitLimit = () => "24h";
  fake.advanceClock(25 * 3600000);
  await upgrades.drain();
  const expired = upgrades.list()[0];
  expect(expired.status).toBe("failed");
  const retried = upgrades.decide(job.id, expired.revision, "retry-wait");
  expect(retried).toMatchObject({ status: "pending", id: job.id });
  expect(retried.revision).not.toBe(expired.revision);
  expect(fake.calls).not.toContain("host-request");
});

test("after current work, the Dev step waits for Dev agents until the owner installs now", async () => {
  let devBusy: string | null = "1 agent still working.";
  const fake = fakePorts({
    busy: async (target) => (target === "container-daemon" ? devBusy : null),
  });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  const pending = await upgrades.request("release-26.10.3000");
  upgrades.decide(pending.id, pending.revision, "approve-after-work");
  fake.finishHost("succeeded");
  await upgrades.drain();
  fake.reportCoordinator("succeeded");
  await upgrades.drain();
  await upgrades.drain();
  expect(fake.calls).not.toContain("dev-replace sha256:new");
  expect(upgrades.list()[0].steps[4]?.detail).toBe(
    "Waiting for current Dev work: 1 agent still working.",
  );
  // Waiting rewrites nothing, so the revision the owner decides on stays valid.
  const waiting = upgrades.list()[0];
  await upgrades.drain();
  expect(upgrades.list()[0].revision).toBe(waiting.revision);
  // Install now stops the wait without another approval.
  upgrades.decide(waiting.id, waiting.revision, "approve");
  devBusy = "still busy";
  await upgrades.drain();
  expect(fake.calls.slice(-2)).toEqual(["dev-replace sha256:new", "dev-verify"]);
  expect(statuses(upgrades).status).toBe("succeeded");
});

test("turning automatic updates off stops an automatic upgrade before the Host restart", async () => {
  const fake = fakePorts({ automaticAllowed: () => false });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  const offer = await upgrades.request("release-26.10.3000", {
    origin: "update-check",
    notes: { summary: "", security: false, charterChanges: [], url: "https://github.com/x" },
  });
  upgrades.approveAutomatically(offer.id);
  await upgrades.drain();
  expect(fake.calls).not.toContain("host-request");
  expect(statuses(upgrades).status).toBe("failed");
});

test("a Dev the installer does not manage is skipped, never rebuilt", async () => {
  const fake = fakePorts({ devUnmanaged: true });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  fake.finishHost("succeeded");
  await upgrades.drain();
  fake.reportCoordinator("succeeded");
  await upgrades.drain();
  await upgrades.drain();
  expect(fake.calls.filter((call) => call.startsWith("dev-"))).toEqual([]);
  expect(upgrades.list()[0]).toMatchObject({ status: "succeeded" });
  expect(upgrades.list()[0].steps[4]).toMatchObject({ status: "skipped" });
});

test("a restarted coordinator resumes from the journal without repeating finished effects", async () => {
  const first = fakePorts();
  const upgrades = new InstallationUpgrades(journal, first.ports);
  await approved(upgrades);
  await upgrades.drain();
  first.finishHost("succeeded");
  await upgrades.drain();
  expect(first.calls.filter((call) => call.startsWith("swap"))).toHaveLength(1);

  // The helper restarted the coordinator onto the new release and reported success.
  const second = fakePorts({ runningRelease: () => "/releases/new" });
  second.finishHost("succeeded");
  second.reportCoordinator("succeeded");
  const resumed = new InstallationUpgrades(journal, second.ports);
  await resumed.drain();
  expect(second.calls).toEqual(["dev-build", "dev-replace sha256:new", "dev-verify"]);
  expect(statuses(resumed).status).toBe("succeeded");
});

test("a coordinator rollback fails the upgrade and leaves Dev untouched", async () => {
  const fake = fakePorts();
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  fake.finishHost("succeeded");
  await upgrades.drain();
  await upgrades.drain();
  fake.reportCoordinator("rolled-back");
  await upgrades.drain();
  expect(statuses(upgrades)).toEqual({
    status: "failed",
    steps: ["succeeded", "succeeded", "succeeded", "rolled-back", "skipped"],
  });
  expect(fake.calls).not.toContain("dev-build");
});

test("a silent coordinator helper is judged by the running release after its deadline", async () => {
  const fake = fakePorts();
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  fake.finishHost("succeeded");
  await upgrades.drain();
  await upgrades.drain();
  expect(statuses(upgrades).steps[3]).toBe("running");
  fake.advanceClock(61_000);
  await upgrades.drain();
  expect(statuses(upgrades)).toMatchObject({ status: "failed" });
  expect(upgrades.list()[0].steps[3].detail).toContain("did not report");
});

test("an unhealthy Dev image rolls back to the previous image", async () => {
  const fake = fakePorts();
  fake.ports.verifyDev = async () => {
    fake.calls.push("dev-verify");
    throw new Error("Dev did not answer");
  };
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  fake.finishHost("succeeded");
  await upgrades.drain();
  await upgrades.drain();
  fake.reportCoordinator("succeeded");
  await upgrades.drain();
  expect(fake.calls.slice(-4)).toEqual([
    "dev-build",
    "dev-replace sha256:new",
    "dev-verify",
    "dev-replace sha256:old",
  ]);
  expect(statuses(upgrades)).toEqual({
    status: "failed",
    steps: ["succeeded", "succeeded", "succeeded", "succeeded", "rolled-back"],
  });
  expect(upgrades.list()[0].detail).toContain("previous image");
});

test.each(["observer failed", "observation exceeded 30 seconds"])(
  "keeps the verified Dev upgrade successful when the detached topology %s",
  async (reason) => {
    const started = Promise.withResolvers<void>();
    const observation = Promise.withResolvers<void>();
    const warning = Promise.withResolvers<string>();
    let observations = 0;
    const fake = fakePorts({
      async refreshDevTopology(assertCurrent) {
        observations++;
        assertCurrent();
        expect(journal.read()[0].status).toBe("succeeded");
        started.resolve();
        return observation.promise;
      },
      logDevTopologyWarning(detail) {
        warning.resolve(detail);
        if (reason === "observer failed") throw new Error("Coordinator logger failed");
      },
    });
    const upgrades = new InstallationUpgrades(journal, fake.ports);
    await approved(upgrades);
    fake.finishHost("succeeded");
    await upgrades.drain();
    await upgrades.drain();
    fake.reportCoordinator("succeeded");
    await upgrades.drain();
    expect(statuses(upgrades).status).toBe("succeeded");
    await started.promise;
    await upgrades.drain();
    await new InstallationUpgrades(journal, fake.ports).drain();
    observation.reject(new Error(`${reason}\nPrivate stack details`));
    const detail = await warning.promise;
    const reopened = new InstallationUpgrades(journal, fake.ports);
    await upgrades.drain();
    await reopened.drain();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(observations).toBe(1);
    const [saved] = reopened.list();
    expect(detail).toContain(reason);
    expect(detail).not.toContain("Private stack details");
    expect(saved.status).toBe("succeeded");
    expect(saved.detail).toContain(detail);
    expect(saved.detail.split(detail)).toHaveLength(2);
    expect(saved.steps.at(-1)).toMatchObject({
      name: "dev",
      status: "succeeded",
      detail: expect.stringContaining(detail),
    });
    expect(fake.calls.filter((call) => call.startsWith("dev-replace"))).toEqual([
      "dev-replace sha256:new",
    ]);
  },
);

test("a Dev release swap keeps the image and rolls back to the previous release", async () => {
  const fake = fakePorts({ prepareDev: async () => "release" });
  let healthy = true;
  fake.ports.verifyDev = async () => {
    fake.calls.push("dev-verify");
    if (!healthy) throw new Error("Dev did not answer");
  };
  await fake.ports.selectDevRelease("a".repeat(40));
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  fake.finishHost("succeeded");
  await upgrades.drain();
  await upgrades.drain();
  healthy = false;
  fake.reportCoordinator("succeeded");
  await upgrades.drain();
  expect(fake.calls.slice(-4)).toEqual([
    "dev-release-build",
    `dev-select ${RELEASE_COMMIT}`,
    "dev-verify",
    `dev-select ${"a".repeat(40)}`,
  ]);
  expect(fake.calls).not.toContain("dev-build");
  expect(statuses(upgrades).steps.at(-1)).toBe("rolled-back");
  expect(upgrades.list()[0].detail).toContain(`release ${"a".repeat(40)} again`);
  // Release-mode keys are dropped so an older coordinator can still read the journal.
  expect(journal.read()[0].private).not.toHaveProperty("devMode");
});

test.each([
  ["builds Host and Dev before the first restart", true],
  ["fails without restarting anything when Dev's build fails", false],
])("an upgrade %s", async (_name, devBuilds) => {
  const fake = fakePorts({
    directHost: true,
    directHostBuild: true,
    devUpgradeMode: async () => "release",
    hostUpdate: () => ({ status: "succeeded", detail: "Host restarted" }),
  });
  fake.ports.buildDevRelease = async () => {
    fake.calls.push("dev-release-build");
    if (!devBuilds) throw new Error("docker build failed");
  };
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  await upgrades.drain();
  await upgrades.drain();
  if (devBuilds) {
    expect(fake.calls).toEqual([
      "snapshot",
      "fetch",
      "host-build",
      "dev-release-build",
      "host-request",
    ]);
  } else {
    expect(fake.calls).not.toContain("host-request");
    expect(statuses(upgrades).status).toBe("failed");
    expect(upgrades.list()[0].detail).toMatch(/Nothing was restarted/);
    expect(journal.read()[0].private).not.toHaveProperty("devMode");
  }
});

test("a coordinator that restarted while Dev was recreated verifies before replacing again", async () => {
  const fake = fakePorts();
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  fake.finishHost("succeeded");
  await upgrades.drain();
  await upgrades.drain();
  fake.reportCoordinator("succeeded");
  // Crash inside replaceDevImage after Dev already runs the new image.
  fake.ports.replaceDevImage = async (image) => {
    fake.setDevImage(image);
    throw new Error("coordinator stopped");
  };
  fake.ports.devImage = async () => "sha256:old";
  await upgrades.drain().catch(() => undefined);
  const record = journal.read()[0];
  expect(record.private.devImage).toBe("sha256:new");

  const second = fakePorts({ runningRelease: () => "/releases/new" });
  second.setDevImage("sha256:new");
  // Rebuild the journal state as it was persisted just before the crash.
  journal.write([
    {
      ...record,
      status: "running",
      steps: record.steps.map((step, index) =>
        index === 4 ? { ...step, status: "running", detail: "" } : step,
      ),
      deferredDev: "prepared",
      private: { ...record.private, devReplacing: true },
    },
  ]);
  const resumed = new InstallationUpgrades(journal, second.ports);
  await resumed.drain();
  expect(second.calls).toEqual(["dev-verify"]);
  expect(statuses(resumed).status).toBe("succeeded");
});

test("a Host-only installation skips the Dev step", async () => {
  const fake = fakePorts({ hasContainer: false });
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  fake.finishHost("succeeded");
  await upgrades.drain();
  await upgrades.drain();
  fake.reportCoordinator("succeeded");
  await upgrades.drain();
  expect(statuses(upgrades)).toEqual({
    status: "succeeded",
    steps: ["succeeded", "succeeded", "succeeded", "succeeded", "skipped"],
  });
});

test("a failed Host build stops before the coordinator and Dev", async () => {
  const fake = fakePorts();
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  await approved(upgrades);
  await upgrades.drain();
  fake.finishHost("failed");
  await upgrades.drain();
  expect(statuses(upgrades)).toEqual({
    status: "failed",
    steps: ["succeeded", "succeeded", "failed", "skipped", "skipped"],
  });
  expect(fake.calls).toEqual(["snapshot", "fetch", "host-request"]);
  // #639: the owner can dismiss a failed upgrade that was not automatic; it stays in the list.
  const [failed] = upgrades.list();
  expect(failed.automatic).not.toBe(true);
  expect(upgrades.decide(failed.id, failed.revision, "acknowledge").acknowledgedAt).toBeDefined();
  expect(upgrades.list()).toHaveLength(1);
});

test("approval names the reviewed revision and only one upgrade is active", async () => {
  const fake = fakePorts();
  const upgrades = new InstallationUpgrades(journal, fake.ports);
  const pending = await upgrades.request("release-26.10.3000");
  await expect(upgrades.request("release-26.10.3001")).rejects.toThrow("already pending");
  expect(() =>
    upgrades.decide(pending.id, "00000000-0000-4000-8000-0000000000ff", "approve"),
  ).toThrow("changed");
  await upgrades.drain();
  expect(fake.calls).toEqual([]);
  const rejected = upgrades.decide(pending.id, pending.revision, "reject");
  expect(rejected.status).toBe("rejected");
  // Only a failure, or a finished automatic upgrade, can be acknowledged.
  expect(() => upgrades.decide(pending.id, rejected.revision, "acknowledge")).toThrow(
    "cannot be changed",
  );
  const current = fakePorts({ currentCommit: () => RELEASE_COMMIT });
  await expect(
    new InstallationUpgrades(journal, current.ports).request("release-26.10.3000"),
  ).rejects.toThrow("already runs");
  expect(JSON.stringify(upgrades.list())).not.toContain("private");
});

const SOURCE_COMMIT = "c".repeat(40);
const PASSING: SourceFacts = {
  onMain: true,
  containsInstalled: true,
  checks: { passed: true, detail: "changes, format, lint, typecheck, scan passed." },
  lastRelease: "release-26.10.3000",
};

/** Release ports plus source admission. Defaults admit SOURCE_COMMIT. */
function fakeSourcePorts(
  facts: Partial<SourceFacts> = {},
  changes: Partial<SourceUpgradePorts> = {},
) {
  const fake = fakePorts();
  const fetched: string[] = [];
  const ports: SourceUpgradePorts = {
    ...fake.ports,
    fetchRelease: async (upgrade) => {
      fake.calls.push("fetch");
      fetched.push(upgrade.sourceCommit);
    },
    inspectSource: async () => ({ ...PASSING, ...facts }),
    lastRelease: async () => "release-26.10.3000",
    rollbackBlocker: () => null,
    installationBlocker: async () => null,
    ...changes,
  };
  return { ...fake, ports, fetched };
}

const SOURCE_REQUEST = { commit: SOURCE_COMMIT, reason: "Hotfix", requestedBy: "Owner" };

test("a rollback to the original Host cannot revive a superseded pre-Host wait", async () => {
  let installed = INSTALLED_COMMIT;
  const fake = fakeSourcePorts(
    {},
    {
      currentCommit: () => installed,
      directHost: true,
      busy: async () => "busy",
      coordinatorReplacement: "Already current",
      hasContainer: false,
    },
  );
  const sources = new SourceUpgrades(journal, fake.ports);
  const first = await sources.request({ ...SOURCE_REQUEST, commit: RELEASE_COMMIT });
  await sources.decide(first.id, first.revision, "approve-after-work");
  await sources.drain();
  fake.advanceClock(25 * 3600000);
  await sources.drain();
  const expired = sources.list()[0];
  expect(expired.safeWait?.step).toBe("host");
  fake.ports.busy = async () => null;
  async function install(job: typeof first) {
    await sources.decide(job.id, job.revision, "approve");
    await sources.drain();
    fake.finishHost("succeeded");
    installed = job.sourceCommit;
    await sources.drain();
    expect(sources.list()[0].status).toBe("succeeded");
  }
  const next = await sources.request(SOURCE_REQUEST);
  await install(next);
  await install(await sources.requestRollback(next.id, "Owner"));
  expect(installed).toBe(INSTALLED_COMMIT);
  const recovered = new SourceUpgrades(journal, fake.ports);
  await expect(recovered.decide(first.id, expired.revision, "retry-wait")).rejects.toThrow();
  expect(recovered.active()).toBeNull();
  expect(recovered.list()[0].rollbackOf).toBe(next.id);
});

test.each([
  { name: "a commit not on main", facts: { onMain: false }, refusal: "not on main" },
  {
    name: "lost installed code",
    facts: { containsInstalled: false, preservationRefusal: "Lost app.ts" },
    refusal: "Lost app.ts",
  },
  { name: "a downgrade", facts: { containsInstalled: false }, refusal: "downgrade" },
  {
    name: "failed required checks",
    facts: { checks: { passed: false, detail: "failed: lint (failure)." } },
    refusal: "lint (failure)",
  },
  {
    name: "unverifiable required checks",
    facts: { checks: { passed: false, detail: "they could not be verified (HTTP 500)." } },
    refusal: "could not be verified",
  },
  {
    name: "a release upgrade already running",
    conflict: "Wait for the release upgrade to finish.",
    refusal: "release upgrade",
  },
  { name: "the installed commit itself", installed: SOURCE_COMMIT, refusal: "already runs" },
  { name: "an unknown installed commit", installed: null, refusal: "unknown" },
] as Array<{
  name: string;
  facts?: Partial<SourceFacts>;
  conflict?: string;
  installed?: string | null;
  refusal: string;
}>)("source upgrade admission refuses $name", async ({ facts, conflict, installed, refusal }) => {
  const fake = fakeSourcePorts(facts, {
    conflict: () => conflict ?? null,
    ...(installed !== undefined ? { currentCommit: () => installed } : {}),
  });
  const sources = new SourceUpgrades(journal, fake.ports);
  await expect(sources.request(SOURCE_REQUEST)).rejects.toThrow(refusal);
  expect(sources.list()).toEqual([]);
});

test("a second source upgrade is refused while one is pending", async () => {
  const sources = new SourceUpgrades(journal, fakeSourcePorts().ports);
  await sources.request(SOURCE_REQUEST);
  await expect(sources.request(SOURCE_REQUEST)).rejects.toThrow("already pending");
});

test("approval binds the reviewed commit and the installed commit it was reviewed against", async () => {
  let installed = INSTALLED_COMMIT;
  const fake = fakeSourcePorts({}, { currentCommit: () => installed });
  const sources = new SourceUpgrades(journal, fake.ports);
  const pending = await sources.request(SOURCE_REQUEST);
  expect(pending).toMatchObject({
    kind: "source-upgrade",
    status: "pending",
    sourceCommit: SOURCE_COMMIT,
    previousCommit: INSTALLED_COMMIT,
    lastRelease: "release-26.10.3000",
  });
  await expect(
    sources.decide(pending.id, "00000000-0000-4000-8000-0000000000ff", "approve"),
  ).rejects.toThrow("changed");
  installed = "d".repeat(40);
  await expect(sources.decide(pending.id, pending.revision, "approve")).rejects.toThrow(
    "Request it again",
  );
  expect(sources.list()[0]).toMatchObject({ status: "cancelled" });
  await sources.drain();
  expect(fake.calls).toEqual([]);
});

test("approval repeats admission and leaves the request pending when checks no longer pass", async () => {
  let facts: Partial<SourceFacts> = {};
  const fake = fakeSourcePorts({}, { inspectSource: async () => ({ ...PASSING, ...facts }) });
  const sources = new SourceUpgrades(journal, fake.ports);
  const pending = await sources.request(SOURCE_REQUEST);
  facts = { checks: { passed: false, detail: "missing or still running: scan." } };
  await expect(sources.decide(pending.id, pending.revision, "approve")).rejects.toThrow("scan");
  expect(sources.list()[0].status).toBe("pending");
  facts = {};
  await expect(sources.decide(pending.id, pending.revision, "approve")).resolves.toMatchObject({
    status: "approved",
  });
});

test("a Host change after approval fails the source upgrade before anything restarts", async () => {
  let installed = INSTALLED_COMMIT;
  const fake = fakeSourcePorts({}, { currentCommit: () => installed });
  const sources = new SourceUpgrades(journal, fake.ports);
  const pending = await sources.request(SOURCE_REQUEST);
  await sources.decide(pending.id, pending.revision, "approve-after-work");
  // A Host source update landed while the approved upgrade waited.
  installed = "d".repeat(40);
  await sources.drain();
  expect(fake.calls).toEqual(["snapshot", "fetch"]);
  expect(sources.list()[0]).toMatchObject({ status: "failed" });
  expect(sources.list()[0].detail).toContain("Host changed after");
});

test.each(["delegated", "revoked", "owner"] as const)(
  "a Host agent's source upgrade under the full grant: %s",
  async (outcome) => {
    let time = Date.parse("2026-11-08T12:00:00Z");
    let grant: { policyActivatedAt: string; authoritySha256: string } | null = {
      policyActivatedAt: "2026-11-01T00:00:00.000Z",
      authoritySha256: "a".repeat(64),
    };
    const evidence = memoryDelegationEvidence();
    const fake = fakeSourcePorts(
      {},
      {
        now: () => new Date(time),
        delegationGrant: () => grant,
        delegationEvidence: evidence,
        cancellationDelayMs: 30_000,
      },
    );
    const written: string[] = [];
    const write = journal.write.bind(journal);
    journal.write = (records) => {
      write(records);
      written.push(...records.map((record) => record.status));
    };
    const sources = new SourceUpgrades(journal, fake.ports);
    const pending = await sources.request({ ...SOURCE_REQUEST, hostAgent: true });
    expect(evidence.get(pending.id)).toBeDefined();
    // The owner sees that it starts on its own unless cancelled; the stored record is unchanged.
    expect(pending.detail).toContain("Starts after");
    expect(sources.list()[0]?.detail).toContain("Starts after");
    expect(sources.list()[0]?.revision).toBe(pending.revision);
    expect(JSON.stringify(createUpgradeJournal(directory).read())).not.toContain("Starts after");
    time += 29_000;
    await sources.drain();
    expect(sources.list()[0]).toMatchObject({ status: "pending" });
    if (outcome === "revoked") {
      grant = null;
      // Revoked: the owner-approval wording returns at once, before any drain.
      expect(sources.list()[0]?.detail).not.toContain("delegation");
    }
    if (outcome === "owner") await sources.decide(pending.id, pending.revision, "cancel");
    time += 1_000;
    await sources.drain();
    if (outcome === "delegated") {
      // Claimed straight from pending to running: no approved record an older coordinator replays.
      expect(written).not.toContain("approved");
      expect(fake.calls[0]).toBe("snapshot");
    } else {
      expect(fake.calls).toEqual([]);
      expect(sources.list()[0]?.status).toBe(outcome === "revoked" ? "pending" : "cancelled");
    }
    expect(evidence.get(pending.id)).toBeUndefined();
  },
);

test("an approved source upgrade resumes from its journal and fetches the reviewed commit", async () => {
  const first = fakeSourcePorts();
  const sources = new SourceUpgrades(journal, first.ports);
  const pending = await sources.request(SOURCE_REQUEST);
  await sources.decide(pending.id, pending.revision, "approve");
  await sources.drain();
  expect(first.calls).toEqual(["snapshot", "fetch", "host-request"]);
  expect(first.fetched).toEqual([SOURCE_COMMIT]);

  // The coordinator restarted while the Host job ran; the next one resumes without repeating.
  const second = fakeSourcePorts({}, { currentCommit: () => SOURCE_COMMIT });
  second.finishHost("succeeded");
  const resumed = new SourceUpgrades(journal, second.ports);
  await resumed.drain();
  second.reportCoordinator("succeeded");
  await resumed.drain();
  expect(second.calls).toEqual([
    "swap /releases/old -> /releases/new",
    "dev-build",
    "dev-replace sha256:new",
    "dev-verify",
  ]);
  expect(resumed.list()[0]).toMatchObject({ status: "succeeded" });
  expect(resumed.list()[0].detail).toContain(SOURCE_COMMIT.slice(0, 12));
  // A release journal in another folder never sees the source record.
  expect(JSON.stringify(resumed.list())).not.toContain("private");
});

test("an installation switched to Lab mid-upgrade stops before the next step restarts anything", async () => {
  let lab: string | null = null;
  const fake = fakeSourcePorts({}, { installationBlocker: async () => lab });
  const sources = new SourceUpgrades(journal, fake.ports);
  const pending = await sources.request(SOURCE_REQUEST);
  await sources.decide(pending.id, pending.revision, "approve");
  await sources.drain();
  expect(fake.calls).toEqual(["snapshot", "fetch", "host-request"]);
  // The Host restart already requested finishes; the owner switches the type meanwhile.
  lab = "The installation became Lab, so the source upgrade stopped.";
  fake.finishHost("succeeded");
  await sources.drain();
  expect(fake.calls).toEqual(["snapshot", "fetch", "host-request"]);
  expect(sources.list()[0]).toMatchObject({ status: "failed" });
  expect(sources.list()[0].steps.map((step) => step.status)).toEqual([
    "succeeded",
    "succeeded",
    "succeeded",
    "failed",
    "skipped",
  ]);
  expect(sources.list()[0].detail).toContain("became Lab");
});

test.each([
  { name: "restarts the Host only after the Host and Dev builds", changed: false },
  { name: "fails without a restart when the Host changed during the Dev build", changed: true },
])("a source upgrade on an installer-built Host $name", async ({ changed }) => {
  let installed = INSTALLED_COMMIT;
  const fake = fakeSourcePorts(
    {},
    {
      directHost: true,
      directHostBuild: true,
      currentCommit: () => installed,
      buildDevImage: async () => {
        fake.calls.push("dev-build");
        if (changed) installed = "d".repeat(40);
        return "sha256:new";
      },
    },
  );
  const sources = new SourceUpgrades(journal, fake.ports);
  const pending = await sources.request(SOURCE_REQUEST);
  await sources.decide(pending.id, pending.revision, "approve");
  await sources.drain();
  await sources.drain();
  if (changed) {
    expect(fake.calls).toEqual(["snapshot", "fetch", "host-build", "dev-build"]);
    expect(sources.list()[0]).toMatchObject({ status: "failed" });
    expect(sources.list()[0].detail).toContain("Host changed after");
  } else {
    expect(fake.calls).toEqual(["snapshot", "fetch", "host-build", "dev-build", "host-request"]);
    expect(sources.list()[0].status).toBe("running");
  }
});

/** A source upgrade whose Host step moved the Host, then whose coordinator rolled back. */
async function movedHost() {
  let installed = INSTALLED_COMMIT;
  const fake = fakeSourcePorts({}, { currentCommit: () => installed });
  const sources = new SourceUpgrades(journal, fake.ports);
  const pending = await sources.request(SOURCE_REQUEST);
  await sources.decide(pending.id, pending.revision, "approve");
  await sources.drain();
  fake.finishHost("succeeded");
  installed = SOURCE_COMMIT;
  await sources.drain();
  fake.reportCoordinator("rolled-back");
  await sources.drain();
  return { fake, sources, upgrade: sources.list()[0] };
}

test("a tracked Host commit identifies the reviewed upgrade without changing its journal", async () => {
  const { fake, sources, upgrade } = await movedHost();
  const effective = "d".repeat(40);
  fake.ports.currentCommit = () => effective;
  fake.ports.effectiveCommit = (id) => (id === upgrade.id ? effective : null);
  expect(sources.rollbackOffer().available).toBe(true);
  expect(sources.list()[0]).toMatchObject({
    sourceCommit: SOURCE_COMMIT,
    effectiveCommit: effective,
  });
  expect(readFileSync(path.join(directory, "journal.json"), "utf8")).not.toContain(
    "effectiveCommit",
  );
  fake.ports.installedReviewedCommit = (commit) => (commit === effective ? SOURCE_COMMIT : null);
  await expect(sources.request(SOURCE_REQUEST)).rejects.toThrow(
    "The Host already runs this commit.",
  );
  fake.ports.currentCommit = () => INSTALLED_COMMIT;
  expect(sources.rollbackOffer().available).toBe(false);
});

test("the owner can roll the Host back for 24 hours, even after a later step failed", async () => {
  const { fake, sources, upgrade } = await movedHost();
  expect(upgrade.status).toBe("failed");
  expect(sources.rollbackOffer()).toMatchObject({
    available: true,
    upgradeId: upgrade.id,
    commit: INSTALLED_COMMIT,
  });
  const rollback = await sources.requestRollback(upgrade.id, "Owner");
  expect(rollback).toMatchObject({
    status: "pending",
    rollbackOf: upgrade.id,
    sourceCommit: INSTALLED_COMMIT,
    previousCommit: SOURCE_COMMIT,
    rollbackUntil: sources.rollbackOffer().until,
  });
  // The window ends before the owner answers: approval refuses and cancels the rollback.
  fake.advanceClock(24 * 60 * 60_000);
  await expect(sources.decide(rollback.id, rollback.revision, "approve")).rejects.toThrow(
    "24-hour",
  );
  expect(sources.list()[0].status).toBe("cancelled");
  expect(sources.rollbackOffer()).toMatchObject({ available: false });
  await expect(sources.requestRollback(upgrade.id, "Owner")).rejects.toThrow("24-hour");
});

test("an approved rollback whose window ends before it runs fails at the fetch step", async () => {
  const { fake, sources, upgrade } = await movedHost();
  const rollback = await sources.requestRollback(upgrade.id, "Owner");
  await sources.decide(rollback.id, rollback.revision, "approve");
  const before = fake.calls.length;
  fake.advanceClock(24 * 60 * 60_000);
  await sources.drain();
  expect(sources.list()[0]).toMatchObject({ status: "failed" });
  expect(sources.list()[0].steps.map((step) => step.status)).toEqual([
    "succeeded",
    "failed",
    "skipped",
    "skipped",
    "skipped",
  ]);
  expect(fake.calls.slice(before)).toEqual(["snapshot"]);
});

test("an installation from before the installer adopts its layout before the snapshot", async () => {
  const legacy = fakePorts({ adoptionRequired: true });
  const upgrades = new InstallationUpgrades(journal, legacy.ports);
  await approved(upgrades);
  await upgrades.drain();
  await upgrades.drain();
  // Launched once, then waiting: the engine restarts this coordinator when it is done.
  expect(legacy.calls).toEqual(["adopt"]);
  expect(statuses(upgrades).steps[0]).toBe("running");
  expect(upgrades.list()[0].steps[0].detail).toContain("installer layout");

  // The restarted coordinator has the deployment block and finds the engine's outcome.
  const adopted = fakePorts();
  const resumed = new InstallationUpgrades(journal, adopted.ports);
  await resumed.drain();
  expect(adopted.calls).toEqual([]);
  adopted.reportAdoption("succeeded");
  await resumed.drain();
  expect(adopted.calls).toEqual(["snapshot", "fetch", "host-request"]);
});

test("a failed adoption fails the upgrade before any snapshot or Host change", async () => {
  const legacy = fakePorts({ adoptionRequired: true });
  const upgrades = new InstallationUpgrades(journal, legacy.ports);
  await approved(upgrades);
  await upgrades.drain();
  legacy.reportAdoption("failed");
  await upgrades.drain();
  expect(statuses(upgrades)).toEqual({
    status: "failed",
    steps: ["failed", "skipped", "skipped", "skipped", "skipped"],
  });
  expect(upgrades.list()[0].detail).toContain("Adoption failed");
  expect(legacy.calls).toEqual(["adopt"]);
});

test("an adoption that never reports fails after its deadline", async () => {
  const legacy = fakePorts({ adoptionRequired: true });
  const upgrades = new InstallationUpgrades(journal, legacy.ports);
  await approved(upgrades);
  await upgrades.drain();
  legacy.advanceClock(60_001);
  await upgrades.drain();
  expect(statuses(upgrades).status).toBe("failed");
  expect(upgrades.list()[0].detail).toContain("did not report");
});

/** A coordinator whose link and process are on /releases/old while the Host runs /releases/new. */
function followPorts(changes: Partial<CoordinatorFollowPorts> = {}) {
  const calls: string[] = [];
  let clock = Date.parse("2026-11-05T12:00:00Z");
  let outcome: HandoffOutcome | null = null;
  const ports: CoordinatorFollowPorts = {
    now: () => new Date(clock),
    replacement: null,
    conflict: () => null,
    hostRelease: () => "/releases/new",
    runningRelease: () => "/releases/old",
    coordinatorRelease: () => "/releases/old",
    coordinatorDeadlineMs: 60_000,
    hasCoordinator: () => true,
    launchSwap: (job, next, previous) => {
      // The helper restarts this process, so the launch must already be in the journal.
      const recorded = createCoordinatorFollowJournal(directory).read();
      calls.push(`swap ${previous} -> ${next} ${recorded.at(-1)?.status}`);
    },
    swapOutcome: () => outcome,
    ...changes,
  };
  return {
    ports,
    calls,
    report: (status: HandoffOutcome["status"]) => {
      outcome = {
        id: "00000000-0000-4000-8000-000000000000",
        status,
        detail: `Coordinator ${status}`,
        finishedAt: new Date(clock).toISOString(),
      };
    },
    advanceClock: (ms: number) => {
      clock += ms;
    },
  };
}

function approvedFollow(follow: CoordinatorFollow) {
  const pending = follow.request("/releases/new");
  return follow.decide(pending.id, pending.revision, "approve");
}

test.each([
  {
    name: "is unavailable when the coordinator already runs the Host release",
    run: () => {
      const fake = followPorts({
        coordinatorRelease: () => "/releases/new",
        runningRelease: () => "/releases/new",
      });
      const follow = new CoordinatorFollow(createCoordinatorFollowJournal(directory), fake.ports);
      expect(follow.status()).toMatchObject({ available: false, job: null });
      expect(() => follow.request("/releases/new")).toThrow("already runs");
    },
  },
  {
    name: "launches the swap once, after recording it",
    run: () => {
      const fake = followPorts();
      const follow = new CoordinatorFollow(createCoordinatorFollowJournal(directory), fake.ports);
      approvedFollow(follow);
      follow.drain();
      follow.drain();
      expect(fake.calls).toEqual(["swap /releases/old -> /releases/new running"]);
    },
  },
  {
    name: "a restarted coordinator resumes and reads the helper's outcome",
    run: () => {
      const first = followPorts();
      approvedFollow(new CoordinatorFollow(createCoordinatorFollowJournal(directory), first.ports));
      new CoordinatorFollow(createCoordinatorFollowJournal(directory), first.ports).drain();
      const second = followPorts({ runningRelease: () => "/releases/new" });
      const resumed = new CoordinatorFollow(
        createCoordinatorFollowJournal(directory),
        second.ports,
      );
      resumed.drain();
      expect(resumed.status().job?.status).toBe("running");
      second.report("rolled-back");
      resumed.drain();
      expect(resumed.status().job?.status).toBe("rolled-back");
      expect(second.calls).toEqual([]);
    },
  },
  {
    name: "a reported success fails while the coordinator still runs its previous release",
    run: () => {
      // A service pinned to a release restarts on it however the link moves.
      const fake = followPorts();
      const follow = new CoordinatorFollow(createCoordinatorFollowJournal(directory), fake.ports);
      approvedFollow(follow);
      follow.drain();
      fake.report("succeeded");
      follow.drain();
      expect(follow.status().job).toMatchObject({ status: "failed" });
      expect(follow.status().job?.detail).toContain("release link");
    },
  },
  {
    name: "a helper that never reports is judged by the running release after the deadline",
    run: () => {
      const fake = followPorts();
      const follow = new CoordinatorFollow(createCoordinatorFollowJournal(directory), fake.ports);
      approvedFollow(follow);
      follow.drain();
      fake.advanceClock(60_001);
      follow.drain();
      expect(follow.status().job).toMatchObject({ status: "failed" });
    },
  },
  {
    name: "refuses approval when the Host release changed after review",
    run: () => {
      let host = "/releases/new";
      const fake = followPorts({ hostRelease: () => host });
      const follow = new CoordinatorFollow(createCoordinatorFollowJournal(directory), fake.ports);
      const pending = follow.request("/releases/new");
      host = "/releases/newer";
      expect(() => follow.decide(pending.id, pending.revision, "approve")).toThrow("changed");
      follow.drain();
      expect(fake.calls).toEqual([]);
      expect(follow.status().job?.status).toBe("cancelled");
    },
  },
  {
    name: "leaves a Host-agent request pending for the owner without the full grant",
    run: () => {
      const fake = followPorts({ delegationGrant: () => null });
      const follow = new CoordinatorFollow(createCoordinatorFollowJournal(directory), fake.ports);
      follow.request("/releases/new", { requestedBy: "host-agent", requester: "Builds" });
      fake.advanceClock(60_000);
      follow.drain();
      expect(follow.status().job).toMatchObject({ status: "pending", requester: "Builds" });
      expect(follow.status().job?.delegatedApproval).toBeUndefined();
      expect(fake.calls).toEqual([]);
    },
  },
  {
    name: "starts a Host-agent request under the full grant only after the cancellation window",
    run: () => {
      const grant = {
        policyActivatedAt: "2026-11-01T00:00:00.000Z",
        authoritySha256: "a".repeat(64),
      };
      const fake = followPorts({ delegationGrant: () => grant, cancellationDelayMs: 30_000 });
      const follow = new CoordinatorFollow(createCoordinatorFollowJournal(directory), fake.ports);
      follow.request("/releases/new", { requestedBy: "host-agent" });
      follow.drain();
      const held = follow.status().job;
      expect(held).toMatchObject({
        status: "pending",
        delegatedApproval: { requestRevision: held?.revision },
      });
      fake.advanceClock(29_000);
      follow.drain();
      expect(fake.calls).toEqual([]);
      fake.advanceClock(1_000);
      follow.drain();
      expect(fake.calls).toEqual(["swap /releases/old -> /releases/new running"]);
    },
  },
  {
    name: "cancels a delegated request when the grant or the Host release changes before dispatch",
    run: () => {
      for (const change of ["revoked", "rotated", "release"] as const) {
        let grant: { policyActivatedAt: string; authoritySha256: string } | null = {
          policyActivatedAt: "2026-11-01T00:00:00.000Z",
          authoritySha256: "a".repeat(64),
        };
        let host = "/releases/new";
        const fake = followPorts({ delegationGrant: () => grant, hostRelease: () => host });
        rmSync(directory, { recursive: true, force: true });
        directory = mkdtempSync(path.join(tmpdir(), "release-upgrades-"));
        const follow = new CoordinatorFollow(createCoordinatorFollowJournal(directory), fake.ports);
        follow.request("/releases/new", { requestedBy: "host-agent" });
        follow.drain();
        if (change === "revoked") grant = null;
        else if (change === "rotated") grant = { ...grant!, authoritySha256: "b".repeat(64) };
        else host = "/releases/newer";
        fake.advanceClock(30_000);
        follow.drain();
        expect(follow.status().job?.status, change).toBe("cancelled");
        expect(fake.calls, change).toEqual([]);
      }
    },
  },
  {
    name: "rechecks the grant for a delegated approval recovered from the journal",
    run: () => {
      const grant = {
        policyActivatedAt: "2026-11-01T00:00:00.000Z",
        authoritySha256: "a".repeat(64),
      };
      const before = followPorts({ delegationGrant: () => grant });
      const followJournal = createCoordinatorFollowJournal(directory);
      const first = new CoordinatorFollow(followJournal, before.ports);
      first.request("/releases/new", { requestedBy: "host-agent" });
      first.drain();
      // The coordinator stopped after recording the approval and before dispatching it.
      followJournal.write([{ ...first.status().job!, status: "approved" }]);
      const after = followPorts({
        delegationGrant: () => ({ ...grant, authoritySha256: "b".repeat(64) }),
      });
      const recovered = new CoordinatorFollow(
        createCoordinatorFollowJournal(directory),
        after.ports,
      );
      recovered.drain();
      expect(recovered.status().job?.status).toBe("cancelled");
      expect(after.calls).toEqual([]);
    },
  },
])("coordinator follow $name", ({ run }) => run());
