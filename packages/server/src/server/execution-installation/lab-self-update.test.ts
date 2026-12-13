import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { InstallationConfig } from "./config.js";
import type { HandoffOutcome } from "./coordinator-handoff.js";
import {
  changeInstallationType,
  installationTypeFile,
  readInstallationType,
  reportedInstallationType,
  UNREADABLE_INSTALLATION_TYPE_REVISION,
} from "./installation-type.js";
import { changeLiveDevMode, readLiveDevMode } from "./live-dev/state.js";
import {
  createLabUpdateJournal,
  LabSelfUpdates,
  type LabHostRestartState,
  type LabUpdatePorts,
} from "./lab-self-update.js";
import { createLabSelfUpdateRuntime, runLogged } from "./lab-self-update-runtime.js";
import { InstallationManagement } from "./management.js";
import { changeMaintenanceDelegation, maintenanceDelegationStatus } from "./owner-delegation.js";
import { InstallationRestarts, type RestartExecutor } from "./restarts.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "lab-self-update-"));
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

test("installation type defaults to Stable and an unreadable record only repairs to Stable", async () => {
  expect(await readInstallationType(directory)).toMatchObject({ type: "stable", revision: "none" });
  const lab = await changeInstallationType(directory, { expectedRevision: "none", type: "lab" });
  expect(lab.type).toBe("lab");
  await expect(
    changeInstallationType(directory, { expectedRevision: "none", type: "stable" }),
  ).rejects.toThrow(/changed elsewhere/);

  writeFileSync(installationTypeFile(directory), "{not json");
  // Never read as Lab, which would auto-approve self-updates.
  expect(await reportedInstallationType(directory)).toMatchObject({
    type: "stable",
    unreadable: true,
  });
  const unreadable = { expectedRevision: UNREADABLE_INSTALLATION_TYPE_REVISION };
  await expect(changeInstallationType(directory, { ...unreadable, type: "lab" })).rejects.toThrow(
    /unreadable/,
  );
  expect((await changeInstallationType(directory, { ...unreadable, type: "stable" })).type).toBe(
    "stable",
  );
});

test("Lab is live development: delivery mode follows the installation type", async () => {
  // A record from before the merge no longer turns live mode on by itself.
  writeFileSync(
    path.join(directory, "live-dev.json"),
    JSON.stringify({ version: 1, mode: "live", changedAt: new Date().toISOString() }),
  );
  expect((await readLiveDevMode(directory)).mode).toBe("reliable");
  await changeInstallationType(directory, { expectedRevision: "none", type: "lab" });
  const live = await readLiveDevMode(directory);
  expect(live.mode).toBe("live");
  // Older interfaces still switch through the delivery mode route, which now changes the type.
  await changeLiveDevMode(directory, { expectedRevision: live.revision, mode: "reliable" });
  expect((await readInstallationType(directory)).type).toBe("stable");
  writeFileSync(installationTypeFile(directory), "{not json");
  await expect(readLiveDevMode(directory)).rejects.toThrow(/unreadable/);
});

/** Records every effect in order. Defaults describe a healthy Lab installation. */
function fakePorts(changes: Partial<LabUpdatePorts> = {}) {
  const calls: string[] = [];
  const state = {
    blocker: null as string | null,
    buildBlocker: null as string | null,
    host: "/releases/old",
    coordinator: "/releases/old",
    restarts: [] as Array<{ id: string; state: LabHostRestartState }>,
    outcome: null as HandoffOutcome | null,
    finishBuild: null as null | ((release: string) => void),
    failBuild: null as null | ((error: Error) => void),
  };
  const ports: LabUpdatePorts = {
    now: () => new Date("2026-11-05T12:00:00Z"),
    blocker: async () => state.blocker,
    buildBlocker: async () => state.buildBlocker,
    conflict: () => null,
    inspectSource: async () => ({
      checkout: "/live/source",
      branch: "live/main",
      head: "c".repeat(40),
      dirty: [{ file: "packages/server/src/a.ts", claimedBy: "Other thread" }],
    }),
    build: (update, signal) =>
      new Promise((resolve, reject) => {
        calls.push("build");
        state.finishBuild = (release) => {
          if (!update.source) throw new Error("Expected a source snapshot");
          resolve({ release, source: update.source });
        };
        state.failBuild = reject;
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    releaseChangeBlocker: async () => null,
    hostRelease: async () => state.host,
    coordinatorRelease: async () => state.coordinator,
    resolveRelease: async (release) => release,
    runningRelease: async () => state.coordinator,
    pointHostLink: async (release) => {
      calls.push(`host-link ${release}`);
      state.host = release;
    },
    requestHostRestart: () => {
      const id = `00000000-0000-4000-8000-00000000000${state.restarts.length}`;
      state.restarts.push({ id, state: { status: "running", detail: "Waiting" } });
      calls.push("host-restart");
      return id;
    },
    hostRestart: (id) => state.restarts.find((item) => item.id === id)!.state,
    restartHostService: async () => {
      calls.push("host-service-restart");
    },
    cancelHostRestart: () => true,
    launchCoordinatorSwap: (_update, next, previous) => {
      calls.push(`swap ${previous} -> ${next}`);
    },
    coordinatorOutcome: () => state.outcome,
    coordinatorDeadlineMs: 60_000,
    prune: async () => {
      calls.push("prune");
    },
    ...changes,
  };
  return { ports, calls, state };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("Stable refuses; Lab approves, builds, restarts Host, then swaps the coordinator", async () => {
  let cleaning = false;
  const { ports, calls, state } = fakePorts({ hostReleaseCleanupRunning: () => cleaning });
  const updates = new LabSelfUpdates(createLabUpdateJournal(directory), ports);
  state.blocker = "Lab self-updates run only when the installation type is Lab.";
  await expect(updates.request({}, "host-agent")).rejects.toThrow(
    /only when the installation type is Lab/,
  );
  state.blocker = null;
  // A live checkout behind the installed build would rebuild the daemon from older code.
  state.buildBlocker = "The live checkout does not contain the installed build.";
  await expect(updates.request({}, "host-agent")).rejects.toThrow(/installed build/);
  state.buildBlocker = null;

  const requested = await updates.request({ requester: "Lab thread" }, "host-agent");
  expect(requested).toMatchObject({
    status: "approved",
    approval: { policy: "lab-installation-type", installationType: "lab" },
  });
  await updates.drain();
  expect((await updates.active())?.source?.dirty).toEqual([
    { file: "packages/server/src/a.ts", claimedBy: "Other thread" },
  ]);
  state.finishBuild!("/releases/lab-new");
  await settle();
  await updates.drain();
  expect(state.host).toBe("/releases/lab-new");
  state.restarts[0].state = { status: "succeeded", detail: "Restarted" };
  // A Host release cleanup the restart started holds the coordinator swap until it ends.
  cleaning = true;
  await updates.drain();
  expect(calls.some((call) => call.startsWith("swap"))).toBe(false);
  cleaning = false;
  await updates.drain();
  // The worker restart alone leaves the supervisor on the old release; the service restarts once,
  // before the coordinator swap.
  expect(calls.filter((call) => call === "host-service-restart")).toHaveLength(1);
  expect(calls.indexOf("host-service-restart")).toBeLessThan(
    calls.indexOf("swap /releases/old -> /releases/lab-new"),
  );
  state.outcome = {
    id: requested.id,
    status: "succeeded",
    detail: "The coordinator now runs /releases/lab-new.",
    finishedAt: "2026-11-05T12:01:00.000Z",
  };
  state.coordinator = "/releases/lab-new";
  await updates.drain();
  const finished = (await updates.get(requested.id))!;
  expect(finished.status).toBe("succeeded");
  expect(finished.previous).toEqual({ host: "/releases/old", coordinator: "/releases/old" });
  expect(calls).toContain("prune");
  // The way back stays open while a new build is refused.
  state.buildBlocker = "The live checkout does not contain the installed build.";
  await expect(updates.request({ rollbackOf: requested.id }, "host-agent")).resolves.toMatchObject({
    status: "approved",
  });
});

test("does not start a queued Lab build when the checkout changes after approval", async () => {
  const { ports, calls, state } = fakePorts();
  const updates = new LabSelfUpdates(createLabUpdateJournal(directory), ports);
  const requested = await updates.request({}, "host-agent");

  state.buildBlocker = "The live checkout does not contain the installed build.";
  await updates.drain();
  expect(calls).not.toContain("build");
  expect((await updates.list()).find((update) => update.id === requested.id)).toMatchObject({
    status: "failed",
    steps: expect.arrayContaining([
      expect.objectContaining({ name: "build", status: "failed", detail: state.buildBlocker }),
    ]),
  });
});

test("Lab activation refuses an installed Host build changed during compilation", async () => {
  const selectedBeforeBuild = "/releases/old";
  const { ports, calls, state } = fakePorts();
  Object.assign(ports, {
    releaseChangeBlocker: async () =>
      state.host === selectedBeforeBuild
        ? null
        : "The installed build changed while this update was building. Request the Lab self-update again.",
  });
  const updates = new LabSelfUpdates(createLabUpdateJournal(directory), ports);
  const requested = await updates.request({}, "owner");
  await updates.drain();
  state.host = "/releases/newer";
  state.finishBuild!("/releases/lab-new");
  await settle();
  await updates.drain();

  expect(state.host).toBe("/releases/newer");
  expect(calls.some((call) => call.startsWith("host-link"))).toBe(false);
  expect(await updates.get(requested.id)).toMatchObject({
    status: "failed",
    steps: expect.arrayContaining([expect.objectContaining({ name: "host", status: "failed" })]),
  });
});

test.each(["activation refused", "coordinator unreadable"])(
  "rolls back a Host-only cutover without reselecting the coordinator when %s",
  async (failure) => {
    let coordinatorBlocker: string | null = null;
    const { ports, calls, state } = fakePorts();
    Object.assign(ports, {
      releaseChangeBlocker: async ({ component }: { component: string }) =>
        component === "coordinator" ? coordinatorBlocker : null,
    });
    const updates = new LabSelfUpdates(createLabUpdateJournal(directory), ports);
    const requested = await updates.request({}, "owner");
    await updates.drain();
    state.finishBuild!("/releases/lab-new");
    await settle();
    await updates.drain();
    if (failure === "activation refused") state.coordinator = "/releases/external-coordinator";
    coordinatorBlocker = "The installed coordinator build changed.";
    if (failure === "coordinator unreadable") {
      ports.coordinatorRelease = async () => {
        throw new Error("Coordinator link unreadable");
      };
    }
    state.restarts[0].state = { status: "succeeded", detail: "Restarted" };
    await updates.drain();

    expect(await updates.get(requested.id)).toMatchObject({
      status: "failed",
      previous: { host: "/releases/old" },
    });
    expect(state.host).toBe("/releases/lab-new");
    // The previous refusal may have been an I/O error. Recovery must verify readable links.
    ports.coordinatorRelease = async () => state.coordinator;
    await expect(updates.request({ rollbackOf: requested.id }, "owner")).resolves.toMatchObject({
      kind: "rollback",
    });
    const rollback = (await updates.active())!;
    await updates.drain();
    expect(state.host).toBe("/releases/old");
    state.restarts[1].state = { status: "succeeded", detail: "Restarted" };
    await updates.drain();
    if (failure === "activation refused") {
      expect(await updates.get(rollback.id)).toMatchObject({
        status: "failed",
        detail: expect.stringMatching(/Host runs old.*coordinator runs external-coordinator/),
      });
      expect(await updates.get(requested.id)).toMatchObject({
        detail: expect.stringContaining("rerun the installer to put both on one release"),
      });
      expect(state.coordinator).toBe("/releases/external-coordinator");
    } else {
      expect(await updates.get(rollback.id)).toMatchObject({
        status: "succeeded",
        steps: expect.arrayContaining([
          expect.objectContaining({ name: "coordinator", status: "skipped" }),
        ]),
      });
      expect(state.coordinator).toBe("/releases/old");
    }
    expect(calls.some((call) => call.startsWith("swap"))).toBe(false);
  },
);

test.each(["succeeded", "failed"] as const)(
  "a resumed Lab job preserves an external Host selection after a %s tracked restart",
  async (status) => {
    const { ports, calls, state } = fakePorts();
    const journal = createLabUpdateJournal(directory);
    const original = new LabSelfUpdates(journal, ports);
    const requested = await original.request({}, "owner");
    await original.drain();
    state.finishBuild!("/releases/lab-new");
    await settle();
    await original.drain();

    state.host = "/releases/installer-new";
    state.coordinator = "/releases/installer-new";
    state.restarts[0].state = { status, detail: "Coordinator restarted during installation" };
    const resumed = new LabSelfUpdates(journal, ports);
    await resumed.drain();

    expect(await resumed.get(requested.id)).toMatchObject({
      status: "failed",
      steps: expect.arrayContaining([expect.objectContaining({ name: "host", status: "failed" })]),
    });
    expect(state.host).toBe("/releases/installer-new");
    expect(state.restarts).toHaveLength(1);
    expect(calls).toEqual(["build", "host-link /releases/lab-new", "host-restart"]);
  },
);

test("refuses to roll back a Lab release the installer replaced after approval", async () => {
  const { ports, calls, state } = fakePorts();
  const updates = new LabSelfUpdates(createLabUpdateJournal(directory), ports);
  const request = await updates.request({}, "owner");
  await updates.drain();
  state.finishBuild!("/releases/lab-new");
  await settle();
  await updates.drain();

  state.restarts[0].state = { status: "succeeded", detail: "Restarted" };
  await updates.drain();
  state.coordinator = "/releases/lab-new";
  state.outcome = {
    id: request.id,
    status: "succeeded",
    detail: "Restarted",
    finishedAt: "2026-11-05T12:01:00.000Z",
  };
  await updates.drain();
  const rollback = await updates.request({ rollbackOf: request.id }, "owner");
  state.host = "/releases/installer-new";
  state.coordinator = "/releases/installer-new";
  await updates.drain();
  expect(await updates.get(rollback.id)).toMatchObject({ status: "failed" });
  expect(state.host).toBe("/releases/installer-new");
  expect(calls).not.toContain("host-link /releases/old");
  await expect(updates.request({ rollbackOf: request.id }, "owner")).rejects.toThrow(
    /rollback would undo/,
  );
});

test("resumes a Host cutover interrupted before its restart was recorded", async () => {
  const { ports, calls, state } = fakePorts();
  const journal = createLabUpdateJournal(directory);
  const original = new LabSelfUpdates(journal, ports);
  const request = await original.request({}, "owner");
  await original.drain();
  state.finishBuild!("/releases/lab-new");
  await settle();
  await original.drain();
  const [record] = await journal.read();
  // The previous selection persisted and the link moved, but the restart was never requested.
  delete record.hostRestartId;
  await journal.write([record]);
  state.restarts.length = 0;
  const resumed = new LabSelfUpdates(journal, ports);
  await resumed.drain();
  expect(await resumed.get(request.id)).toMatchObject({
    previous: { host: "/releases/old" },
    steps: expect.arrayContaining([expect.objectContaining({ name: "host", status: "running" })]),
  });
  expect(state.restarts).toHaveLength(1);
  expect(calls.filter((call) => call === "host-link /releases/lab-new")).toHaveLength(1);
});

test("does not launch the coordinator handoff after the installer changes Host during activation", async () => {
  const { ports, calls, state } = fakePorts();
  ports.releaseChangeBlocker = async ({ component }) => {
    if (component === "coordinator") state.host = "/releases/installer-new";
    return null;
  };
  const updates = new LabSelfUpdates(createLabUpdateJournal(directory), ports);
  const requested = await updates.request({}, "owner");
  await updates.drain();
  state.finishBuild!("/releases/lab-new");
  await settle();
  await updates.drain();
  state.restarts[0].state = { status: "succeeded", detail: "Restarted" };
  await updates.drain();
  expect(await updates.get(requested.id)).toMatchObject({ status: "failed" });
  expect(state.host).toBe("/releases/installer-new");
  expect(state.coordinator).toBe("/releases/old");
  expect(calls.some((call) => call.startsWith("swap"))).toBe(false);
});

test.each(["Host", "coordinator"])(
  "rejects a successful handoff receipt when the %s selects an external release",
  async (changed) => {
    const { ports, state } = fakePorts();
    const journal = createLabUpdateJournal(directory);
    const updates = new LabSelfUpdates(journal, ports);
    const requested = await updates.request({}, "owner");
    await updates.drain();
    state.finishBuild!("/releases/lab-new");
    await settle();
    await updates.drain();
    state.restarts[0].state = { status: "succeeded", detail: "Restarted" };
    await updates.drain();

    state.host = changed === "Host" ? "/releases/installer-new" : "/releases/lab-new";
    state.coordinator = changed === "coordinator" ? "/releases/installer-new" : "/releases/lab-new";
    state.outcome = {
      id: requested.id,
      status: "succeeded",
      detail: "A new coordinator process answered.",
      finishedAt: "2026-11-05T12:01:00.000Z",
    };
    const resumed = new LabSelfUpdates(journal, ports);
    await resumed.drain();
    expect(await resumed.get(requested.id)).toMatchObject({
      status: "failed",
      detail: expect.stringContaining("installer-new"),
    });
  },
);

test("a failed Host restart reselects the previous release and never swaps the coordinator", async () => {
  const { ports, calls, state } = fakePorts();
  const updates = new LabSelfUpdates(createLabUpdateJournal(directory), ports);
  const requested = await updates.request({}, "owner");
  await updates.drain();
  state.finishBuild!("/releases/lab-new");
  await settle();
  await updates.drain();
  state.restarts[0].state = { status: "failed", detail: "Host did not become ready" };
  await updates.drain();
  expect(state.host).toBe("/releases/old");
  expect(state.restarts).toHaveLength(2);
  const failed = (await updates.get(requested.id))!;
  expect(failed.status).toBe("failed");
  expect(failed.steps.map((step) => step.status)).toEqual(["succeeded", "rolled-back", "skipped"]);
  expect(calls.some((call) => call.startsWith("swap"))).toBe(false);
});

test("requests the recovery restart when a resumed job already restored the Host link", async () => {
  const { ports, calls, state } = fakePorts();
  const journal = createLabUpdateJournal(directory);
  const updates = new LabSelfUpdates(journal, ports);
  const requested = await updates.request({}, "owner");
  await updates.drain();
  state.finishBuild!("/releases/lab-new");
  await settle();
  await updates.drain();
  state.restarts[0].state = { status: "failed", detail: "Host did not become ready" };
  // The old process restored the link, then stopped before requesting a recovery restart.
  state.host = "/releases/old";
  const resumed = new LabSelfUpdates(journal, ports);
  await resumed.drain();

  expect((await resumed.get(requested.id))!.steps[1].status).toBe("rolled-back");
  expect(state.restarts).toHaveLength(2);
  expect(calls).not.toContain("host-link /releases/old");
});

// Atomic symlink replacement over an existing directory link (`renameSync`) and POSIX
// coordinator release paths (`releaseOfEntrypoint`) apply only to macOS/Linux installations.
test.skipIf(process.platform === "win32")(
  "a running coordinator keeps its startup release when its entrypoint link changes",
  async () => {
    const root = realpathSync(directory);
    const oldRelease = path.join(root, "old");
    const newRelease = path.join(root, "new");
    const coordinatorLink = path.join(root, "coordinator-current");
    const hostLink = path.join(root, "host-current");
    const entrypoint =
      "packages/server/dist/server/server/execution-installation/coordinator-main.js";
    for (const release of [oldRelease, newRelease]) {
      const file = path.join(release, entrypoint);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "");
    }
    symlinkSync(oldRelease, coordinatorLink);
    symlinkSync(newRelease, hostLink);

    const { ports, state } = fakePorts();
    state.coordinator = oldRelease;
    const updatesDir = path.join(root, "lab-updates");
    const updates = new LabSelfUpdates(createLabUpdateJournal(updatesDir), ports);
    const requested = await updates.request({}, "owner");
    await updates.drain();
    state.finishBuild!(newRelease);
    await settle();
    await updates.drain();
    state.restarts[0].state = { status: "succeeded", detail: "Restarted" };
    await updates.drain();

    const runtime = createLabSelfUpdateRuntime({
      config: {
        stateDir: root,
        listenPort: 0,
        host: { systemdService: "fixture-host.service" },
        public: { installationId: "fixture-installation" },
        deployment: {
          hostReleaseLink: hostLink,
          coordinator: {
            releaseLink: coordinatorLink,
            service: { systemdService: "fixture.service" },
          },
        },
      } as InstallationConfig,
      entrypoint: path.join(coordinatorLink, entrypoint),
      restarts: new InstallationRestarts(
        { read: () => [], write: () => {} },
        {} as RestartExecutor,
      ),
      logger: pino({ level: "silent" }),
      conflict: () => null,
    });
    const replacement = path.join(root, "coordinator-next");
    symlinkSync(newRelease, replacement);
    renameSync(replacement, coordinatorLink);
    const job = path.join(updatesDir, requested.id);
    mkdirSync(job);
    writeFileSync(
      path.join(job, "coordinator-handoff.json"),
      JSON.stringify({
        id: requested.id,
        status: "succeeded",
        detail: "A new coordinator process answered.",
        finishedAt: "2026-11-05T12:01:00.000Z",
      }),
    );
    await runtime.updates.drain();

    expect(await runtime.updates.get(requested.id)).toMatchObject({
      status: "failed",
      detail: expect.stringContaining("the coordinator runs old"),
    });
    expect(realpathSync(coordinatorLink)).toBe(newRelease);
  },
);

test("cancelling during the build stops it and leaves both releases selected", async () => {
  const { ports, calls, state } = fakePorts();
  const updates = new LabSelfUpdates(createLabUpdateJournal(directory), ports);
  const requested = await updates.request({}, "owner");
  await updates.drain();
  const running = (await updates.get(requested.id))!;
  expect((await updates.cancel(requested.id, running.revision)).status).toBe("cancelled");
  await settle();
  await updates.drain();
  expect(state.host).toBe("/releases/old");
  expect(calls).toEqual(["build"]);
  expect(await updates.active()).toBeNull();
});

test("installation management lists and cancels stuck Lab updates, source upgrades, and release upgrades with durable receipts", async () => {
  if (typeof process.getuid !== "function") return;
  chmodSync(directory, 0o700);
  const rawStateDir = path.join(directory, "state");
  mkdirSync(rawStateDir, { mode: 0o700 });
  chmodSync(rawStateDir, 0o700);
  const stateDir = realpathSync(rawStateDir);
  const { ports, state } = fakePorts();
  const updates = new LabSelfUpdates(createLabUpdateJournal(directory), ports);
  const requested = await updates.request({}, "host-agent");
  await updates.drain();
  expect((await updates.active())?.id).toBe(requested.id);

  // A running upgrade ends by the safe-wait decision, one awaiting dispatch by a plain cancel.
  let sourceJob = { id: randomUUID(), revision: randomUUID(), status: "running" };
  let releaseJob = { id: randomUUID(), revision: randomUUID(), status: "approved" };
  const initialDelegation = maintenanceDelegationStatus(stateDir);
  changeMaintenanceDelegation(stateDir, {
    expectedRevision: initialDelegation.revision,
    enabled: true,
  });
  const management = new InstallationManagement(
    stateDir,
    new InstallationRestarts({ read: () => [], write: () => {} }, {} as RestartExecutor),
    undefined,
    () => ({
      installationId: "inst-lab-test",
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
      labUpdates: () => updates,
      sourceUpgrades: () => ({
        list: () => [sourceJob],
        decide: async (id, revision, decision) => {
          expect({ id, revision, decision }).toEqual({
            id: sourceJob.id,
            revision: sourceJob.revision,
            decision: "cancel-remaining",
          });
          sourceJob = { ...sourceJob, revision: randomUUID(), status: "cancelled" };
          return sourceJob;
        },
      }),
      releaseUpgrades: () => ({
        list: () => [releaseJob],
        decide: (id, revision, decision) => {
          expect({ id, revision, decision }).toEqual({
            id: releaseJob.id,
            revision: releaseJob.revision,
            decision: "cancel",
          });
          releaseJob = { ...releaseJob, revision: randomUUID(), status: "cancelled" };
          return releaseJob;
        },
      }),
    },
  );

  const snapshot = await management.snapshot();
  const labEntry = snapshot.jobs.find(
    (item) => item.kind === "lab-update" && item.id === requested.id,
  );
  expect(labEntry).toMatchObject({ kind: "lab-update", status: "running" });

  // Stale revision is rejected.
  await expect(
    management.cancel({
      receiptId: randomUUID(),
      authorityRevision: snapshot.authority.revision,
      kind: "lab-update",
      id: labEntry!.id,
      revision: randomUUID(),
      jobSha256: labEntry!.jobSha256,
    }),
  ).rejects.toThrow(/changed/);

  // Exact match cancels the running Lab update and unblocks a subsequent request.
  const labReceiptId = randomUUID();
  const labReceipt = await management.cancel({
    receiptId: labReceiptId,
    authorityRevision: snapshot.authority.revision,
    kind: "lab-update",
    id: labEntry!.id,
    revision: labEntry!.revision,
    jobSha256: labEntry!.jobSha256,
  });
  expect(labReceipt).toMatchObject({
    actor: "host-agent",
    status: "completed",
    result: { id: requested.id, status: "cancelled" },
  });
  expect(management.receipt(labReceiptId)).toMatchObject({ status: "completed" });
  expect((await updates.get(requested.id))?.detail).toContain("installation management");
  expect(await updates.active()).toBeNull();
  expect(state.host).toBe("/releases/old");
  const next = await updates.request({}, "host-agent");
  expect(next.status).toBe("approved");

  // Source upgrades and release upgrades are also cancellable through installation management.
  for (const kind of ["source-upgrade", "release-upgrade"] as const) {
    const entry = snapshot.jobs.find((item) => item.kind === kind)!;
    const receipt = await management.cancel({
      receiptId: randomUUID(),
      authorityRevision: snapshot.authority.revision,
      kind,
      id: entry.id,
      revision: entry.revision,
      jobSha256: entry.jobSha256,
    });
    expect(receipt).toMatchObject({ status: "completed", result: { status: "cancelled" } });
  }
});

test("runLogged settles when an exited build leaves an orphan grandchild holding stdout open", async () => {
  if (process.platform === "win32") return;
  const controller = new AbortController();
  const output = await runLogged({
    command: process.execPath,
    args: [
      "-e",
      [
        "const { spawn } = require('node:child_process');",
        "process.stdout.write('build-done\\n');",
        "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'ignore'] });",
        "process.exit(0);",
      ].join(""),
    ],
    cwd: directory,
    env: process.env,
    log: path.join(directory, "orphan.log"),
    pidFile: path.join(directory, "orphan.pid"),
    signal: controller.signal,
    exitDrainGraceMs: 150,
    stopKillGraceMs: 150,
  });
  expect(output).toContain("build-done");
});

test("runLogged escalates to SIGKILL when a cancelled command ignores SIGTERM", async () => {
  if (process.platform === "win32") return;
  const controller = new AbortController();
  const readyFile = path.join(directory, "ready");
  const run = runLogged({
    command: process.execPath,
    args: [
      "-e",
      [
        "const fs = require('node:fs');",
        "process.on('SIGTERM', () => {});",
        "fs.writeFileSync(process.argv[1], 'ready');",
        "setTimeout(() => {}, 30000);",
      ].join(""),
      readyFile,
    ],
    cwd: directory,
    env: process.env,
    log: path.join(directory, "ignore-term.log"),
    pidFile: path.join(directory, "ignore-term.pid"),
    signal: controller.signal,
    stopKillGraceMs: 150,
  });
  await expect.poll(() => existsSync(readyFile), { timeout: 5_000 }).toBe(true);
  controller.abort();
  await expect(run).rejects.toThrow(/stopped \(SIGKILL\)/);
});
