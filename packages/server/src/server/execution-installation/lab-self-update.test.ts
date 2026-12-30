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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { InstallationConfig } from "./config.js";
import type { HandoffOutcome } from "./coordinator-handoff.js";
import { readLabInstallerConflict } from "./lab-installer-conflict.js";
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
import {
  createLabSelfUpdateRuntime,
  pruneLabReleases,
  runLogged,
} from "./lab-self-update-runtime.js";
import { InstallationManagement } from "./management.js";
import { changeMaintenanceDelegation, maintenanceDelegationStatus } from "./owner-delegation.js";
import {
  acquireHostLock,
  SESSION_HOST_RELEASE_FILE_NAME,
  writeSessionHostRelease,
} from "../session-host/host-files.js";
import {
  createSessionHostReleaseGuard,
  setReleaseSelectionGuard,
} from "./release-selection-guard.js";
import { SESSION_HOST_ENTRYPOINT } from "./session-host-job.js";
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
  const verifiedCoordinators = new Map<string, string>();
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
    installerConflict: async () => null,
    inspectSource: async () => ({
      checkout: "/live/source",
      branch: "live/main",
      head: "c".repeat(40),
      dirty: [{ file: "packages/server/src/a.ts", claimedBy: "Other thread" }],
    }),
    build: (update, signal) =>
      new Promise((resolve, reject) => {
        calls.push("build");
        const coordinator = state.coordinator;
        state.finishBuild = (release) => {
          if (!update.source) throw new Error("Expected a source snapshot");
          verifiedCoordinators.set(release, coordinator);
          resolve({ release, source: update.source });
        };
        state.failBuild = reject;
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    releaseChangeBlocker: async () => null,
    hostRelease: async () => state.host,
    coordinatorRelease: async () => state.coordinator,
    verifiedPreviousCoordinator: async (release) => verifiedCoordinators.get(release) ?? null,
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

test("Lab distinguishes live, stopped and unfinished installer work", async () => {
  const state = path.join(directory, "state");
  mkdirSync(state);
  const lock = path.join(state, "upgrade.lock");
  expect(await readLabInstallerConflict(undefined)).toBeNull();
  expect(await readLabInstallerConflict(directory)).toBeNull();
  writeFileSync(lock, "");
  expect(await readLabInstallerConflict(directory)).toMatchObject({ kind: "starting" });
  writeFileSync(lock, JSON.stringify({ pid: process.pid }));
  expect(await readLabInstallerConflict(directory)).toEqual({ kind: "running", pid: process.pid });
  writeFileSync(lock, JSON.stringify({ pid: process.pid, kind: "dev-environment" }));
  expect(await readLabInstallerConflict(directory)).toMatchObject({ kind: "dev" });
  writeFileSync(lock, JSON.stringify({ pid: 999_999_999 }));
  expect(await readLabInstallerConflict(directory)).toEqual({ kind: "stopped", pid: 999_999_999 });
  renameSync(lock, path.join(state, "old-lock"));

  const journal = path.join(state, "upgrade.json");
  const plan = { to: { release: "release-fixture" } };
  writeFileSync(journal, JSON.stringify({ plan }));
  expect(await readLabInstallerConflict(directory)).toEqual({
    kind: "upgrade",
    release: "release-fixture",
  });
  writeFileSync(journal, JSON.stringify({ plan, completedAt: "2026-11-05T12:00:00.000Z" }));
  const follow = path.join(state, "coordinator-follow.json");
  writeFileSync(follow, JSON.stringify({ plan }));
  expect(await readLabInstallerConflict(directory)).toMatchObject({ kind: "follow" });
  writeFileSync(follow, JSON.stringify({ plan, completedAt: "2026-11-05T12:00:00.000Z" }));
  expect(await readLabInstallerConflict(directory)).toBeNull();
});

test.each(["request", "queued build", "resumed build", "Host cutover", "coordinator cutover"])(
  "an installer lock stops a Lab update at %s",
  async (phase) => {
    const { ports, calls, state } = fakePorts();
    let locked = phase === "request";
    let cleaning = phase === "coordinator cutover";
    Object.assign(ports, {
      installerConflict: async () => (locked ? { kind: "running", pid: 123 } : null),
      hostReleaseCleanupRunning: () => cleaning,
    });
    const journal = createLabUpdateJournal(directory);
    const original = new LabSelfUpdates(journal, ports);
    if (phase === "request") {
      await expect(original.request({}, "owner")).rejects.toThrow(/installer is upgrading/i);
      expect(await original.active()).toBeNull();
      return;
    }

    const requested = await original.request({}, "owner");
    if (phase !== "queued build") await original.drain();
    if (phase === "Host cutover" || phase === "coordinator cutover") {
      state.finishBuild!("/releases/lab-new");
      await settle();
    }
    if (phase === "coordinator cutover") {
      await original.drain();
      state.restarts[0].state = { status: "succeeded", detail: "Restarted" };
      await original.drain();
    }

    locked = true;
    cleaning = false;
    const updates = phase === "resumed build" ? new LabSelfUpdates(journal, ports) : original;
    await updates.drain();
    expect(await updates.get(requested.id)).toMatchObject({
      status: "failed",
      detail: expect.stringMatching(/installer is upgrading/i),
    });
    expect(state.coordinator).toBe("/releases/old");
    expect(calls.some((call) => call.startsWith("swap"))).toBe(false);
    if (phase !== "coordinator cutover") expect(state.host).toBe("/releases/old");
    if (phase === "queued build") expect(calls).toEqual([]);
    if (phase === "resumed build") expect(calls).toEqual(["build"]);
  },
);

test.each(["full", "Host-only"])(
  "a %s rollback restores a previously split pair and reports both releases",
  async (kind) => {
    const { ports, calls, state } = fakePorts();
    state.coordinator = "/releases/old-coordinator";
    if (kind === "Host-only") {
      ports.releaseChangeBlocker = async ({ component }) =>
        component === "coordinator" ? "The candidate build record could not be verified." : null;
    }
    const updates = new LabSelfUpdates(createLabUpdateJournal(directory), ports);
    const requested = await updates.request({}, "owner");
    await updates.drain();
    state.finishBuild!("/releases/lab-new");
    await settle();
    await updates.drain();
    state.restarts[0].state = { status: "succeeded", detail: "Restarted" };
    await updates.drain();
    const outcome = (id: string) => ({
      id,
      status: "succeeded" as const,
      detail: "Coordinator restarted.",
      finishedAt: "2026-11-05T12:01:00.000Z",
    });
    if (kind === "full") {
      state.coordinator = "/releases/lab-new";
      state.outcome = outcome(requested.id);
      await updates.drain();
    }

    const rollback = await updates.request({ rollbackOf: requested.id }, "owner");
    await updates.drain();
    state.restarts[1].state = { status: "succeeded", detail: "Restarted" };
    await updates.drain();
    if (kind === "full") {
      state.coordinator = "/releases/old-coordinator";
      state.outcome = outcome(rollback.id);
      await updates.drain();
    }
    expect(await updates.get(rollback.id)).toMatchObject({
      status: "succeeded",
      detail: expect.stringMatching(
        /Host runs old.*coordinator runs old-coordinator.*different releases/,
      ),
    });
    expect(state.host).toBe("/releases/old");
    expect(state.coordinator).toBe("/releases/old-coordinator");
    if (kind === "Host-only") expect(calls.some((call) => call.startsWith("swap"))).toBe(false);
  },
);

test("installer conflict after moving the Host link reports both selections", async () => {
  const { ports, state } = fakePorts();
  let installerActive = false;
  ports.installerConflict = async () => (installerActive ? { kind: "running", pid: 123 } : null);
  const journal = createLabUpdateJournal(directory);
  const updates = new LabSelfUpdates(journal, ports);
  const requested = await updates.request({}, "owner");
  await updates.drain();
  state.finishBuild!("/releases/lab-new");
  await settle();
  await updates.drain();
  state.restarts[0].state = { status: "succeeded", detail: "Restarted" };
  installerActive = true;
  await updates.drain();
  expect(await updates.get(requested.id)).toMatchObject({
    status: "failed",
    detail: expect.stringMatching(/Host selects lab-new.*coordinator runs old/),
  });
  installerActive = false;
  const rollback = await updates.request({ rollbackOf: requested.id }, "owner");
  expect(rollback).toMatchObject({
    kind: "rollback",
    status: "approved",
  });
  await updates.drain();
  const records = await journal.read();
  delete records.find((record) => record.id === rollback.id)!.hostRestartId;
  await journal.write(records);
  state.restarts.length = 1;
  const resumed = new LabSelfUpdates(journal, ports);
  await resumed.drain();
  expect(state.host).toBe("/releases/old");
  expect(state.restarts).toHaveLength(2);
  expect(await resumed.get(rollback.id)).toMatchObject({ status: "running" });
});

test("a cold coordinator checks the Lab journal before allowing another restart", async () => {
  const { ports } = fakePorts();
  const journal = createLabUpdateJournal(directory);
  const original = new LabSelfUpdates(journal, ports);
  expect(typeof original.blocksCoordinatorRestart).toBe("function");
  expect(original.blocksCoordinatorRestart()).toBe(true);
  await original.active();
  expect(original.blocksCoordinatorRestart()).toBe(false);
  await original.request({}, "owner");

  const resumed = new LabSelfUpdates(journal, ports);
  expect(resumed.blocksCoordinatorRestart()).toBe(true);
  expect(await resumed.active()).toMatchObject({ status: "approved" });
  expect(resumed.blocksCoordinatorRestart()).toBe(true);
});

test("a failed Lab journal read does not look like active work to coordinator maintenance", async () => {
  const { ports } = fakePorts();
  writeFileSync(path.join(directory, "journal.json"), '{"version":2,"updates":[]}');
  const updates = new LabSelfUpdates(createLabUpdateJournal(directory), ports);
  expect(updates.blocksCoordinatorRestart()).toBe(true);
  await expect(updates.active()).rejects.toThrow();
  expect(updates.blocksCoordinatorRestart()).toBe(false);
});

test("the Lab record shows completed installer recovery without rewriting the journal", async () => {
  const { ports } = fakePorts();
  const journal = createLabUpdateJournal(directory);
  const original = new LabSelfUpdates(journal, ports);
  const requested = await original.request({}, "owner");
  const detail = "Ended by the installer while the coordinator was stopped.";
  await journal.write([{ ...requested, status: "failed", detail, private: {} }]);
  const reopened = new LabSelfUpdates(
    journal,
    Object.assign(ports, {
      completedInstallerRecoveries: async () => new Set([requested.id]),
    }),
  );
  const completed = "The installer then upgraded this installation.";
  expect(await reopened.get(requested.id)).toMatchObject({ detail: `${detail} ${completed}` });
  expect(await reopened.list()).toMatchObject([
    { id: requested.id, detail: `${detail} ${completed}` },
  ]);
  expect((await journal.read())[0]?.detail).toBe(detail);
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
    let coordinatorBasis: string | null = null;
    const { ports, calls, state } = fakePorts();
    Object.assign(ports, {
      releaseChangeBlocker: async ({
        component,
        previous,
      }: {
        component: string;
        previous: string;
      }) => {
        if (component !== "coordinator") return null;
        coordinatorBasis = previous;
        return coordinatorBlocker;
      },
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
    if (failure === "activation refused") {
      await expect(updates.request({ rollbackOf: requested.id }, "owner")).rejects.toThrow(
        /coordinator runs external-coordinator/,
      );
      expect(state.host).toBe("/releases/lab-new");
      expect(state.coordinator).toBe("/releases/external-coordinator");
      expect(coordinatorBasis).toBe("/releases/old");
      expect(calls.some((call) => call.startsWith("swap"))).toBe(false);
      return;
    }
    await expect(updates.request({ rollbackOf: requested.id }, "owner")).resolves.toMatchObject({
      kind: "rollback",
    });
    const rollback = (await updates.active())!;
    await updates.drain();
    expect(state.host).toBe("/releases/old");
    state.restarts[1].state = { status: "succeeded", detail: "Restarted" };
    await updates.drain();
    expect(await updates.get(rollback.id)).toMatchObject({
      status: "succeeded",
      steps: expect.arrayContaining([
        expect.objectContaining({ name: "coordinator", status: "skipped" }),
      ]),
    });
    expect(state.coordinator).toBe("/releases/old");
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

// A restart that failed before anything restarted, as when its hold on new messages ended
// unsettled, needs no second restart: that would hold and stop the same agents again.
test.each([
  { name: "after restarting, and restarts onto it", unrestarted: undefined, restarts: 2 },
  { name: "without a second restart when nothing was restarted", unrestarted: true, restarts: 1 },
] as const)("a failed Host restart reselects the previous release $name", async (failure) => {
  const { ports, calls, state } = fakePorts();
  const updates = new LabSelfUpdates(createLabUpdateJournal(directory), ports);
  const requested = await updates.request({}, "owner");
  await updates.drain();
  state.finishBuild!("/releases/lab-new");
  await settle();
  await updates.drain();
  state.restarts[0].state = {
    status: "failed",
    detail: "Host did not become ready",
    ...(failure.unrestarted ? { unrestarted: true } : {}),
  };
  await updates.drain();
  await updates.drain();
  expect(state.host).toBe("/releases/old");
  expect(state.restarts).toHaveLength(failure.restarts);
  const failed = (await updates.get(requested.id))!;
  expect(failed.status).toBe("failed");
  expect(failed.steps.map((step) => step.status)).toEqual(["succeeded", "rolled-back", "skipped"]);
  expect(calls.some((call) => call.startsWith("swap"))).toBe(false);
});

test("a failed coordinator handoff reports both selected releases and how to recover", async () => {
  const { ports, state } = fakePorts();
  const updates = new LabSelfUpdates(createLabUpdateJournal(directory), ports);
  const requested = await updates.request({}, "owner");
  await updates.drain();
  state.finishBuild!("/releases/lab-new");
  await settle();
  await updates.drain();
  state.restarts[0].state = { status: "succeeded", detail: "Restarted" };
  await updates.drain();
  state.coordinator = "/releases/external-coordinator";
  state.outcome = {
    id: requested.id,
    status: "failed",
    detail: "The coordinator release link changed. Nothing was replaced.",
    finishedAt: "2026-11-05T12:01:00.000Z",
  };
  await updates.drain();
  expect(await updates.get(requested.id)).toMatchObject({
    status: "failed",
    detail: expect.stringMatching(
      /Host runs lab-new.*coordinator runs external-coordinator.*rerun the installer/,
    ),
  });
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
        decide: async () => {
          throw new Error("unused");
        },
        // Running and not paused at a safe wait: it ends the way the owner's Cancel install does.
        cancelRunning: async (id, by) => {
          expect({ id, by }).toEqual({
            id: sourceJob.id,
            by: "a Host agent under maintenance delegation",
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
        cancelRunning: async () => {
          throw new Error("unused");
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

test("refreshHostCompanions runs after hostServiceRestartedAt is persisted and never fails Host cutover", async () => {
  const journal = createLabUpdateJournal(directory);
  let persistedRestartAtDuringRefresh: string | undefined;
  let companionRefreshCalls = 0;
  const { ports, state } = fakePorts({
    refreshHostCompanions: async () => {
      companionRefreshCalls += 1;
      const saved = await journal.read();
      persistedRestartAtDuringRefresh = saved[0]?.private.hostServiceRestartedAt;
      throw new Error("simulated companion refresh error");
    },
  });
  const updates = new LabSelfUpdates(journal, ports);
  const requested = await updates.request({ requester: "Lab thread" }, "host-agent");
  await updates.drain();
  state.finishBuild?.("/releases/lab-new");
  await settle();
  await updates.drain();
  state.restarts[0]!.state = { status: "succeeded", detail: "Host restarted" };
  await updates.drain();

  expect(companionRefreshCalls).toBe(1);
  expect(persistedRestartAtDuringRefresh).toBeTruthy();
  const current = await updates.get(requested.id);
  const hostStep = current?.steps.find((step) => step.name === "host");
  expect(hostStep?.status).toBe("succeeded");
  expect(hostStep?.detail).toContain("simulated companion refresh error");
  // Coordinator step proceeds cleanly without restarting the Host a second time.
  expect(current?.steps.find((step) => step.name === "coordinator")?.status).toBe("running");
});

test("pruneLabReleases keeps a live session host release and skips pruning if verification fails", async () => {
  const releasesDir = path.join(directory, "releases");
  mkdirSync(releasesDir, { recursive: true });
  const hostLink = path.join(releasesDir, "host-current");
  const names = [
    "lab-20261228T010000Z-11111111",
    "lab-20261228T020000Z-22222222",
    "lab-20261228T030000Z-33333333",
    "lab-20261228T040000Z-44444444",
    "lab-20261228T050000Z-55555555",
  ];
  const created = names.map((name) => {
    const dir = path.join(releasesDir, name);
    mkdirSync(dir, { recursive: true });
    return realpathSync(dir);
  });
  // Fail-closed: if the live session host release cannot be verified, nothing is removed.
  const removedOnError: string[] = [];
  await expect(
    pruneLabReleases({
      hostLink,
      keep: [created[4]!],
      sessionHostHome: "/fixture/home",
      readSessionHost: async () => {
        throw new Error("lock unreadable");
      },
      removeRelease: async (dir) => {
        removedOnError.push(dir);
      },
    }),
  ).resolves.toBe(false);
  expect(removedOnError).toEqual([]);

  // With a live session host on the oldest release, only the second-oldest release is pruned.
  const removed: string[] = [];
  await expect(
    pruneLabReleases({
      hostLink,
      keep: [created[4]!],
      sessionHostHome: "/fixture/home",
      readSessionHost: async () => created[0]!,
      removeRelease: async (dir) => {
        removed.push(dir);
      },
    }),
  ).resolves.toBe(true);
  expect(removed).not.toContain(created[0]!);
  expect(removed.length).toBe(1);
});

test("pruneLabReleases with real readSessionHostRelease keeps live releases, fails closed on stale receipts, and prunes once cleared", async () => {
  const releasesDir = path.join(directory, "releases");
  mkdirSync(releasesDir, { recursive: true });
  const hostLink = path.join(releasesDir, "host-current");
  const created = [
    "lab-20261228T010000Z-11111111",
    "lab-20261228T020000Z-22222222",
    "lab-20261228T030000Z-33333333",
    "lab-20261228T040000Z-44444444",
    "lab-20261228T050000Z-55555555",
  ].map((name, index) => {
    const dir = path.join(releasesDir, name);
    mkdirSync(dir, { recursive: true });
    // Pruning goes by age, and folders made in the same instant would tie.
    const builtAt = new Date(Date.UTC(2026, 11, 28, index + 1));
    utimesSync(dir, builtAt, builtAt);
    return realpathSync(dir);
  });
  const home = path.join(directory, "host-home");
  const sessionHostDir = path.join(home, "session-host");
  mkdirSync(sessionHostDir, { recursive: true });
  const lock = await acquireHostLock(path.join(sessionHostDir, "host.sock"));
  try {
    await writeSessionHostRelease(sessionHostDir, created[0]!);
    const removedWhileLive: string[] = [];
    await expect(
      pruneLabReleases({
        hostLink,
        keep: [created[4]!],
        sessionHostHome: home,
        removeRelease: async (dir) => {
          removedWhileLive.push(dir);
        },
      }),
    ).resolves.toBe(true);
    expect(removedWhileLive).toEqual([created[1]!]);
  } finally {
    await lock.release();
  }

  // With the lock gone but release.json still present, real readSessionHostRelease throws and
  // pruneLabReleases fails closed without deleting anything.
  const removedWithStaleReceipt: string[] = [];
  await expect(
    pruneLabReleases({
      hostLink,
      keep: [created[4]!],
      sessionHostHome: home,
      removeRelease: async (dir) => {
        removedWithStaleReceipt.push(dir);
      },
    }),
  ).resolves.toBe(false);
  expect(removedWithStaleReceipt).toEqual([]);

  // Once the receipt is removed (as removeSessionHost now does), pruning proceeds cleanly.
  rmSync(path.join(sessionHostDir, SESSION_HOST_RELEASE_FILE_NAME));
  const removedAfterClear: string[] = [];
  await expect(
    pruneLabReleases({
      hostLink,
      keep: [created[4]!],
      sessionHostHome: home,
      removeRelease: async (dir) => {
        removedAfterClear.push(dir);
      },
    }),
  ).resolves.toBe(true);
  expect(removedAfterClear.sort()).toEqual([created[0]!, created[1]!].sort());
});

test("Lab runtime releaseChangeBlocker and pointHostLink refuse an unsupported Host release while the session host plist exists", async () => {
  const root = path.join(directory, "lab-guard");
  const releases = path.join(root, "releases");
  const current = path.join(releases, "lab-current");
  const unsupported = path.join(releases, "lab-unsupported");
  const supported = path.join(releases, "lab-supported");
  mkdirSync(path.join(current, path.dirname(SESSION_HOST_ENTRYPOINT)), { recursive: true });
  writeFileSync(path.join(current, SESSION_HOST_ENTRYPOINT), "");
  mkdirSync(unsupported, { recursive: true });
  mkdirSync(path.join(supported, path.dirname(SESSION_HOST_ENTRYPOINT)), { recursive: true });
  writeFileSync(path.join(supported, SESSION_HOST_ENTRYPOINT), "");
  const hostLink = path.join(releases, "host-current");
  const coordinatorLink = path.join(releases, "coordinator-current");
  symlinkSync(current, hostLink);
  symlinkSync(current, coordinatorLink);
  const plistPath = path.join(root, "LaunchAgents", "local.vorteo.test-lab.session-host.plist");
  mkdirSync(path.dirname(plistPath), { recursive: true });
  writeFileSync(plistPath, "<plist/>");
  setReleaseSelectionGuard(
    createSessionHostReleaseGuard({ currentReleaseLink: hostLink, plistPath }),
  );
  try {
    const config = {
      public: { installationId: "test-lab" },
      stateDir: path.join(root, "state"),
      host: {
        service: "gui/501/local.vorteo.test-lab.host",
        endpoint: "http://127.0.0.1:1",
        startupValidation: { node: process.execPath, home: path.join(root, "host-home") },
      },
      deployment: {
        installRoot: root,
        hostReleaseLink: hostLink,
        coordinator: { releaseLink: coordinatorLink },
        sourceDirectory: path.join(root, "source"),
        hostHome: path.join(root, "host-home"),
      },
    } as unknown as InstallationConfig;
    const restarts = {
      request: () => ({ id: "r1", status: "pending", revision: "rev1" }),
      decide: () => {},
      list: () => [],
    } as unknown as InstallationRestarts;
    const runtime = createLabSelfUpdateRuntime({
      config,
      restarts,
      logger: pino({ level: "silent" }),
      conflict: () => null,
    });
    const ports = runtime.updates["ports"];
    await expect(
      ports.releaseChangeBlocker({
        component: "host",
        release: unsupported,
        expectedRunning: current,
        action: "rollback",
      }),
    ).resolves.toContain("Remove the session host job first");
    await expect(ports.pointHostLink(unsupported)).rejects.toThrow(
      "Remove the session host job first",
    );
    expect(realpathSync(hostLink)).toBe(realpathSync(current));

    await expect(ports.pointHostLink(supported)).resolves.toBeUndefined();
    expect(realpathSync(hostLink)).toBe(realpathSync(supported));
  } finally {
    setReleaseSelectionGuard(null);
  }
});
