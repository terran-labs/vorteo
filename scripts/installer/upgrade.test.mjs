import { execFileSync, spawnSync } from "node:child_process";
import {
  utimesSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { detect } from "./detect.mjs";
import { effectiveConfigModule } from "./dev-participation.mjs";
import { installationStatus } from "./apply.mjs";
import { packHostRelease } from "./dev-release.mjs";
import { fakeContext, fakeRunner } from "./fakes.mjs";
import { AGENT_SCRIPT, INSTALLATION_SKILL } from "./host-installation.mjs";
import { pointLink } from "./steps.mjs";
import {
  UPGRADE_JOURNAL,
  applyUpgrade,
  cancelUpgrade,
  compareVersions,
  createUpgradePlan,
  describeInstalled,
  FOLLOW_KEEP_OPEN,
  FOLLOW_RESTART_NOTICE,
  followHostRelease,
  updatesOfflineDev,
} from "./upgrade.mjs";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const ID = "00000000-0000-4000-8000-0000000000aa";

const writeJson = (file, value) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
};

function release(directory, { revision, version, marker = "installer" }) {
  mkdirSync(directory, { recursive: true });
  writeJson(path.join(directory, "package.json"), { version });
  if (marker === "installer")
    writeJson(path.join(directory, ".installer-release.json"), { revision });
  if (marker === "receipt")
    writeJson(path.join(directory, ".installation-source.json"), { sourceCommit: revision });
  return directory;
}

/**
 * An installation as release 26.11.103's installer leaves it: the journal and plan, a
 * release behind both service links, the coordinator configuration and its state. The
 * plan and layout have not changed since that release (plan.mjs PLAN_VERSION 1).
 * `adoptHost` lays it out the way an in-place upgrade of a pre-installer Host does: the
 * root is its own host folder and the release folder is named by commit, without a marker.
 */
function oldInstallation(context, { devContainer = false, adoptHost = false, sourceUpdates } = {}) {
  const root = context.root;
  const host = adoptHost ? root : path.join(root, "host");
  const releases = path.join(host, "releases");
  const paths = {
    home: context.home,
    root,
    source: path.join(root, "source"),
    host,
    state: path.join(root, "state"),
    journal: path.join(root, "state", "install.json"),
    ownerPassword: path.join(host, "owner-password"),
    record: path.join(host, "installation.json"),
    coordinatorConfig: path.join(host, "coordinator.json"),
    coordinatorState: path.join(host, "state", "coordinator"),
    hostHome: path.join(host, "state", "host"),
    release: path.join(releases, OLD),
    hostReleaseLink: path.join(releases, "host-current"),
    coordinatorReleaseLink: path.join(releases, "coordinator-current"),
    logs: path.join(host, "logs"),
    projectsFolder: path.join(context.home, "dev"),
    ...(devContainer ? { container: path.join(root, "container") } : {}),
  };
  release(paths.release, {
    revision: OLD,
    version: "26.11.103",
    marker: adoptHost ? "none" : "installer",
  });
  symlinkSync(paths.release, paths.hostReleaseLink);
  symlinkSync(paths.release, paths.coordinatorReleaseLink);
  mkdirSync(path.join(paths.source, ".git"), { recursive: true });
  mkdirSync(paths.coordinatorState, { recursive: true });
  mkdirSync(paths.hostHome, { recursive: true });
  writeJson(paths.record, { version: 1, installationId: ID, phase: "started" });
  writeJson(paths.coordinatorConfig, {
    public: { installationId: ID, origin: "http://localhost:6790" },
    stateDir: paths.coordinatorState,
    listenPort: 6790,
    deployment: {
      installRoot: root,
      sourceDirectory: paths.source,
      hostHome: paths.hostHome,
      hostReleaseLink: paths.hostReleaseLink,
      coordinator: { releaseLink: paths.coordinatorReleaseLink },
      ...(devContainer ? { containerDirectory: paths.container } : {}),
    },
    ...(devContainer ? { container: {} } : {}),
    ...(sourceUpdates ? { sourceUpdates } : {}),
  });
  writeJson(path.join(paths.host, "host-agent.json"), { token: "host-token", kind: "host-agent" });
  if (devContainer) {
    mkdirSync(paths.container, { recursive: true });
    writeFileSync(
      path.join(paths.container, ".env"),
      "PASEO_INSTANCE=paseo-old\nPASEO_IMAGE=sha256:old\n",
    );
    writeFileSync(path.join(paths.container, ".container-installation"), "1\n");
    writeJson(path.join(paths.host, "container-agent.json"), { token: "dev-token" });
  }
  const label = `local.vorteo.${ID}`;
  const plan = {
    version: 1,
    installationId: ID,
    createdAt: "2026-11-01T18:30:00.000Z",
    platform: context.platform,
    kind: adoptHost ? "adopt-host" : "new",
    name: "Vorteo",
    revision: OLD,
    releaseVersion: "release-26.11.103",
    devContainer,
    remote: { mode: "local" },
    ports: { coordinator: 6790, host: 6791, ...(devContainer ? { devRelay: 6792 } : {}) },
    paths,
    services: { manager: "launchd", host: `${label}.host`, coordinator: `${label}.installation` },
    executables: {
      node: "/opt/node/bin/node",
      git: "/usr/bin/git",
      npm: "/opt/node/bin/npm",
      ...(devContainer ? { docker: "/usr/bin/docker" } : {}),
    },
    ...(devContainer
      ? { dev: { user: "paseo", cli: "paseo", daemonHome: "/home/paseo/.paseo" } }
      : {}),
    steps: ["prepare", "finish"],
  };
  writeJson(paths.journal, {
    version: 1,
    installationId: ID,
    startedAt: "2026-11-01T18:30:00.000Z",
    completedAt: "2026-11-01T18:50:00.000Z",
    plan,
    steps: {},
    outputs: {
      origin: "http://localhost:6790",
      ...(devContainer ? { instance: "paseo-old" } : {}),
    },
  });
  return paths;
}

/**
 * A machine where the target release builds, every service restarts on request and the
 * coordinator answers health with a new pid after each restart. `policy` makes the new
 * coordinator offer in-app updates.
 */
function machine({
  devContainer = false,
  targetHasPolicy = true,
  targetUpdatesOfflineDev = true,
  coordinatorStarts = true,
  devHealthy = () => true,
  health,
  pgrep = () => new Error("no process"),
  rules = [],
  ...options
} = {}) {
  const state = { pid: 100, restarts: [], devImage: "sha256:old", snapshots: 0, coordinatorStarts };
  let paths;
  const context = fakeContext({
    rules: [
      ...rules,
      [
        // The target's coordinator source, read for its offline Dev update.
        (command, args) =>
          command === "git" && args[0] === "show" && args[1].endsWith("release-upgrades.ts"),
        () => (targetUpdatesOfflineDev ? "resumeDev() { record.deferredDev }" : "advance() {}"),
      ],
      ["git show", JSON.stringify({ version: "26.11.302" })],
      [
        (command, args) =>
          command === "git" && args[0] === "cat-file" && args[2].includes("release-updates.ts"),
        () => (targetHasPolicy ? "" : new Error("missing")),
      ],
      ["git cat-file", ""],
      [
        "tar -xf",
        (args) => {
          // The archive of the target release: its manifest and the files steps copy.
          const target = args[3];
          if (!target.endsWith(NEW)) return;
          writeJson(path.join(target, "package.json"), { version: "26.11.302" });
          for (const file of [INSTALLATION_SKILL, AGENT_SCRIPT]) {
            mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
            writeFileSync(path.join(target, file), "INSTALLATION_SETTINGS_URL\n");
          }
        },
      ],
      [
        "launchctl kickstart",
        (args) => {
          state.restarts.push(args[2]);
          // Only the new release can be broken: the previous one always starts again.
          const onPrevious = realpathSync(paths.coordinatorReleaseLink).endsWith(OLD);
          if (args[2].endsWith(".installation") && (state.coordinatorStarts || onPrevious))
            state.pid += 1;
        },
      ],
      ["docker info", "27.0.0"],
      // No Host build from an interface upgrade is running.
      ["pgrep", (args) => pgrep(args)],
      ["launchctl print", new Error("Could not find service")],
      [
        "launchctl bootstrap",
        (args) => {
          const onPrevious = realpathSync(paths.coordinatorReleaseLink).endsWith(OLD);
          if (args[2].endsWith(".installation.plist") && (state.coordinatorStarts || onPrevious))
            state.pid += 1;
        },
      ],
      ["docker image inspect", new Error("No such image")],
      [
        "docker build",
        (args) => writeFileSync(args[args.indexOf("--iidfile") + 1], "sha256:new\n"),
      ],
      [
        (command, args) => command === "bash" && args[0].endsWith("update.sh"),
        (args) => {
          state.devImage = args[1];
          writeFileSync(
            path.join(paths.container, ".env"),
            `PASEO_INSTANCE=paseo-old\nPASEO_IMAGE=${args[1]}\n`,
          );
        },
      ],
      [
        (command, args) => command === "docker" && args.includes("curl"),
        () => JSON.stringify({ installationId: ID }),
      ],
      [
        (command, args) => command === "docker" && args[0] === "exec" && args.includes("-p"),
        "/home/paseo",
      ],
    ],
    fetch: async (url) => {
      if (String(url).endsWith("/update-status"))
        return targetHasPolicy
          ? {
              ok: true,
              status: 200,
              json: async () => ({ policy: { mode: "manual", channel: "stable" } }),
            }
          : { ok: false, status: 404, json: async () => ({}) };
      const body = health?.(state, paths) ?? { installationId: ID, pid: state.pid };
      if (body instanceof Error) throw body;
      return { ok: true, json: async () => body };
    },
    readyTimeoutMs: 30,
    upgradeModules: {
      connectInstallationDaemon: async (_config, target) => ({
        getDaemonStatus: async () => {
          if (target === "container" && !devHealthy(state.devImage)) throw new Error("Dev is down");
          return {};
        },
        close: async () => {},
      }),
      snapshots: {
        snapshotRoot: (config) => path.join(config.deployment.installRoot, "state", "snapshots"),
        snapshotSources: () => [],
        dockerSnapshotPorts: {},
        createInstallationSnapshots: () => ({
          take: async (input) => {
            state.snapshotInput = input;
            return { id: `20261104T00000${++state.snapshots}Z` };
          },
          prune: () => [],
        }),
      },
    },
  });
  paths = oldInstallation(context, { devContainer, ...options });
  return { context, state, paths };
}

async function upgradePlan(context, extra = {}) {
  return createUpgradePlan(context, {
    source: path.join(context.root, "source"),
    revision: NEW,
    release: "release-26.11.302",
    ...extra,
  });
}

async function apply(context, plan, options) {
  const events = [];
  const ok = await applyUpgrade(plan, context, (event) => events.push(event), options);
  return { ok, events, failure: events.find((event) => event.status === "fail") };
}

describe("installed version", () => {
  test.each([
    ["26.11.206", "26.11.103", 1],
    ["26.11.103", "26.11.206", -1],
    ["26.11.302", "26.11.302", 0],
    ["26.12.101", "26.11.999", 1],
    ["26.11.103", "unknown", null],
  ])("compareVersions(%s, %s) is %s", (a, b, expected) => {
    expect(compareVersions(a, b)).toBe(expected);
  });

  test("detect reports the release, version and commit of an installer-made installation", async () => {
    const { context } = machine();
    const found = await detect(context, { docker: false });
    expect(found.existing).toMatchObject({
      kind: "current",
      installed: {
        version: "26.11.103",
        revision: OLD,
        release: "release-26.11.103",
        coordinator: { version: "26.11.103", revision: OLD },
      },
    });
  });

  test("an in-place upgraded pre-installer Host is read from its commit-named release", () => {
    const { context } = machine({ adoptHost: true });
    expect(describeInstalled(context.root)).toMatchObject({ version: "26.11.103", revision: OLD });
  });

  test("a release installed from the interface is named from the coordinator's journal", () => {
    const { context, paths } = machine();
    const next = release(path.join(paths.host, "releases", NEW), {
      revision: NEW,
      version: "26.11.206",
    });
    for (const link of [paths.hostReleaseLink, paths.coordinatorReleaseLink]) pointLink(link, next);
    writeJson(path.join(paths.coordinatorState, "upgrades", "journal.json"), {
      version: 1,
      upgrades: [{ status: "succeeded", sourceCommit: NEW, release: "release-26.11.206" }],
    });
    expect(describeInstalled(context.root)).toMatchObject({
      version: "26.11.206",
      revision: NEW,
      release: "release-26.11.206",
    });
  });
});

describe("upgrade plan", () => {
  test("a newer release plans the whole upgrade and offers the update settings", async () => {
    const { context } = machine({ devContainer: true });
    const result = await upgradePlan(context);
    expect(result.comparison).toBe("newer");
    expect(result.settings).toEqual({
      name: "Vorteo",
      updateMode: "manual",
      updateChannel: "stable",
    });
    expect(result.plan.steps).toEqual([
      "upgrade-check",
      "upgrade-release",
      "upgrade-dev-build",
      "upgrade-snapshot",
      "upgrade-host",
      "upgrade-coordinator",
      "upgrade-dev",
      "upgrade-guest-client",
      "upgrade-verify",
      "upgrade-finish",
    ]);
    expect(result.summary.join("\n")).toMatch(
      /from 26\.11\.103 \(release-26\.11\.103\) to 26\.11\.302/,
    );
  });

  test("an ignored Dev in an old two-environment receipt stays out of updates and status", async () => {
    const { context, paths } = machine({ devContainer: true, devHealthy: () => false });
    const current = JSON.parse(readFileSync(paths.coordinatorConfig, "utf8"));
    current.public.environments = [
      { kind: "host", serverId: "host" },
      { kind: "container", serverId: "dev" },
    ];
    writeJson(paths.coordinatorConfig, current);
    const stale = (await upgradePlan(context)).plan;
    const marker = path.join(paths.coordinatorState, "dev-environment.json");
    writeJson(marker, { revision: "reserved-revision" });
    // Stand in for the managed release module, just as this machine fakes its built daemons.
    const installedModule = path.join(paths.release, effectiveConfigModule);
    mkdirSync(path.dirname(installedModule), { recursive: true });
    writeFileSync(
      installedModule,
      'exports.effectiveInstallationConfig = config => ({config: {...config, container: undefined}, record: {revision: "reserved-revision"}});',
    );
    const plan = (await upgradePlan(context)).plan;
    expect(plan.devContainer).toBe(false);
    expect(plan.steps).not.toContain("upgrade-dev-build");
    expect(plan.steps).not.toContain("upgrade-dev");
    expect(plan.steps).not.toContain("upgrade-guest-client");
    const calls = context.run.commands().length;
    await expect(apply(context, stale)).rejects.toThrow("Dev participation changed");
    await detect(context);
    await installationStatus(context);
    release(plan.release, { revision: NEW, version: "26.11.302" });
    const candidateModule = path.join(plan.release, effectiveConfigModule);
    mkdirSync(path.dirname(candidateModule), { recursive: true });
    writeFileSync(candidateModule, readFileSync(installedModule));
    const applied = await apply(context, plan);
    expect(applied.failure).toBeUndefined();
    expect(applied.ok).toBe(true);
    expect(realpathSync(paths.hostReleaseLink)).toBe(realpathSync(plan.release));
    expect(realpathSync(paths.coordinatorReleaseLink)).toBe(realpathSync(plan.release));
    expect(
      context.run
        .commands()
        .slice(calls)
        .filter((line) => line.includes("docker")),
    ).toEqual([]);
  });

  test("a commit passed as the release names no release", async () => {
    const { context } = machine();
    const result = await upgradePlan(context, { release: NEW });
    expect(result.target.release).toBeNull();
    expect(result.plan.to.release).toBeNull();
  });

  test("the same, an older and an unchanged-settings run plan nothing", async () => {
    const { context } = machine();
    const same = await upgradePlan(context, { revision: OLD });
    expect(same.comparison).toBe("same");
    expect(same.plan).toBeUndefined();
    const older = machine();
    older.context.run = fakeRunner([["git show", JSON.stringify({ version: "26.10.900" })]]);
    const result = await upgradePlan(older.context);
    expect(result.comparison).toBe("older");
    expect(result.plan).toBeUndefined();
  });

  test("settings the target cannot change are dropped, and unchanged ones plan nothing", async () => {
    const { context } = machine({ targetHasPolicy: false });
    const result = await upgradePlan(context, {
      settingsOnly: true,
      settings: { name: "Vorteo", updateMode: "automatic" },
    });
    expect(result.settings).toEqual({ name: "Vorteo" });
    expect(result.plan).toBeUndefined();
  });

  test("Host source updates keep the installation on the interface's upgrade path", async () => {
    const { context } = machine({ sourceUpdates: { currentReleaseLink: "/x" } });
    const result = await upgradePlan(context);
    expect(result.unsupported.fix).toMatch(/Settings/);
    expect(result.plan).toBeUndefined();
  });
});

describe("upgrade", () => {
  test.each(["missing", "owned", "unrelated"])(
    "moves Host and coordinator and repairs the command: %s",
    async (existing) => {
      const { context, state, paths } = machine();
      const shim = path.join(context.home, ".local/bin/vorteo");
      mkdirSync(path.dirname(shim), { recursive: true });
      if (existing !== "missing")
        writeFileSync(shim, existing === "owned" ? "# vorteo-command-shim\nold" : "unrelated");
      const { plan } = await upgradePlan(context, {
        settings: { name: "Studio", updateMode: "automatic", updateChannel: "beta" },
      });
      const { ok, events, failure } = await apply(context, plan);
      expect(failure).toBeUndefined();
      expect(ok).toBe(true);
      if (existing === "unrelated") expect(readFileSync(shim, "utf8")).toBe("unrelated");
      else expect(readFileSync(shim, "utf8")).toContain("exec bash");
      const next = realpathSync(path.join(paths.host, "releases", NEW));
      expect(realpathSync(paths.hostReleaseLink)).toBe(next);
      expect(realpathSync(paths.coordinatorReleaseLink)).toBe(next);
      expect(existsSync(paths.release)).toBe(true);
      expect(state.restarts).toEqual([
        `gui/501/local.vorteo.${ID}.host`,
        `gui/501/local.vorteo.${ID}.installation`,
      ]);
      expect(
        JSON.parse(readFileSync(path.join(paths.coordinatorState, "update-policy.json"), "utf8")),
      ).toEqual({
        version: 1,
        policy: { mode: "automatic", channel: "beta" },
      });
      expect(events.at(-1).result).toMatchObject({
        name: "Studio",
        upgraded: { to: { revision: NEW } },
      });
      expect(describeInstalled(context.root)).toMatchObject({
        version: "26.11.302",
        revision: NEW,
        release: "release-26.11.302",
      });
      const journal = JSON.parse(readFileSync(path.join(context.root, UPGRADE_JOURNAL), "utf8"));
      expect(journal.completedAt).toBeTruthy();
      expect(journal.outputs).toMatchObject({
        snapshotId: "20261104T000001Z",
        previousHost: realpathSync(paths.release),
      });
    },
  );

  test("an upgrade built from another checkout records its commit in the installation's source folder", async () => {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" };
    const realGit = (...args) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "-c",
          `core.hooksPath=${devNull}`,
          ...args,
        ],
        { encoding: "utf8", env },
      ).trim();
    let revision;
    const { context, paths } = machine({
      rules: [
        ["git -C", (args) => realGit(...args)],
        [
          "tar -xf",
          (args) => {
            const target = args[3];
            if (!target.endsWith(revision)) return;
            writeJson(path.join(target, "package.json"), { version: "26.11.302" });
            for (const file of [INSTALLATION_SKILL, AGENT_SCRIPT]) {
              mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
              writeFileSync(path.join(target, file), "INSTALLATION_SETTINGS_URL\n");
            }
          },
        ],
      ],
    });
    realGit("-C", paths.source, "init", "--quiet", "--initial-branch=main");
    realGit("-C", paths.source, "commit", "--quiet", "--allow-empty", "-m", "original");
    const original = realGit("-C", paths.source, "rev-parse", "HEAD");
    const elsewhere = path.join(context.home, "upgrade-checkout");
    realGit("clone", "--quiet", paths.source, elsewhere);
    realGit("-C", elsewhere, "commit", "--quiet", "--allow-empty", "-m", "new build");
    revision = realGit("-C", elsewhere, "rev-parse", "HEAD");
    const { plan } = await upgradePlan(context, { source: elsewhere, revision });
    const { ok, failure } = await apply(context, plan);
    expect(failure).toBeUndefined();
    expect(ok).toBe(true);

    const ref = `refs/vorteo/installed/${revision}`;
    const installed = spawnSync(
      "git",
      ["-C", paths.source, "rev-parse", "--verify", "--quiet", ref],
      { encoding: "utf8", env },
    );
    expect(installed.stdout.trim()).toBe(revision);
    expect(realGit("-C", paths.source, "rev-list", ref).split("\n")).toEqual([revision, original]);
  });

  test("a coordinator that does not start returns to the previous release, and a rerun resumes", async () => {
    const box = machine({ coordinatorStarts: false });
    const { plan } = await upgradePlan(box.context);
    const first = await apply(box.context, plan);
    expect(first.ok).toBe(false);
    expect(first.failure.step).toBe("upgrade-coordinator");
    expect(first.failure.message).toMatch(/runs .*aaaa.* again/);
    expect(realpathSync(box.paths.coordinatorReleaseLink)).toBe(realpathSync(box.paths.release));
    expect(describeInstalled(box.context.root).unfinishedUpgrade.to.revision).toBe(NEW);
    expect((await upgradePlan(box.context)).comparison).toBe("unfinished");

    // The coordinator starts on the rerun; finished steps are skipped.
    box.state.coordinatorStarts = true;
    const second = await apply(box.context, plan);
    expect(second.ok).toBe(true);
    expect(
      second.events.filter((event) => event.status === "skip").map((event) => event.step),
    ).toEqual(
      expect.arrayContaining([
        "upgrade-check",
        "upgrade-release",
        "upgrade-snapshot",
        "upgrade-host",
      ]),
    );
    expect(realpathSync(box.paths.coordinatorReleaseLink)).toBe(
      realpathSync(path.join(box.paths.host, "releases", NEW)),
    );
  });

  test("Dev that fails on the new image runs the previous image again", async () => {
    const { context, state } = machine({
      devContainer: true,
      devHealthy: (image) => image !== "sha256:new",
    });
    const { plan } = await upgradePlan(context);
    const { ok, failure } = await apply(context, plan);
    expect(ok).toBe(false);
    expect(failure.step).toBe("upgrade-dev");
    expect(failure.message).toMatch(/previous image again/);
    expect(state.devImage).toBe("sha256:old");
  });

  test.each([
    ["stuck in a release without the fix, it is replaced", false, true],
    ["running in a release that can finish it, the installer waits", true, false],
  ])("an interface upgrade %s", async (_name, fixed, replaced) => {
    const { context, paths } = machine();
    const dist = path.join(
      paths.release,
      "packages/server/dist/server/server/execution-installation",
    );
    mkdirSync(dist, { recursive: true });
    writeFileSync(
      path.join(dist, "release-upgrades.js"),
      fixed ? "z.string().regex(/^installer-[0-9a-f]{8}/)" : "z.string().uuid()",
    );
    const journal = path.join(paths.coordinatorState, "upgrades", "journal.json");
    writeJson(journal, {
      version: 1,
      upgrades: [
        {
          id: "u1",
          release: "release-26.11.206",
          status: "running",
          steps: [{ name: "host", status: "running" }],
        },
      ],
    });
    const { plan } = await upgradePlan(context);
    const { ok, failure } = await apply(context, plan);
    expect(ok).toBe(replaced);
    const [record] = JSON.parse(readFileSync(journal, "utf8")).upgrades;
    if (replaced) {
      expect(failure).toBeUndefined();
      expect(record).toMatchObject({ status: "failed", steps: [{ status: "failed" }] });
      // Stopped and started, not kickstarted, so the journal was ended while it was down.
      expect(context.run.commands()).toContainEqual(
        expect.stringMatching(/^launchctl bootstrap .*\.installation\.plist$/),
      );
    } else {
      expect(failure.message).toMatch(/started from the interface is running/);
      expect(record.status).toBe("running");
    }
  });

  const STALE = new Date("2026-10-30T11:00:00Z");
  const upgradesJournal = (paths) => path.join(paths.coordinatorState, "upgrades", "journal.json");
  /**
   * The record release 26.12.1003 leaves when Dev cannot be reached: Host and coordinator moved,
   * the Dev step waiting, its journal untouched for an hour.
   */
  function waitingOnDev(paths, change = {}) {
    const done = (name) => ({ name, status: "succeeded", detail: "" });
    writeJson(upgradesJournal(paths), {
      version: 1,
      upgrades: [
        {
          id: "00000000-0000-4000-8000-0000000000b1",
          revision: "00000000-0000-4000-8000-0000000000c1",
          release: "release-26.11.206",
          sourceCommit: OLD,
          status: "running",
          steps: [
            ...["snapshot", "fetch", "host", "coordinator"].map(done),
            {
              name: "dev",
              status: "running",
              detail:
                "Waiting for current Dev work: Cannot verify agent activity. The target may be offline.",
            },
          ],
          restart: "after-work",
          private: { devMode: "image", devImage: "sha256:built", devPreviousImage: "sha256:old" },
          ...change,
        },
      ],
    });
    utimesSync(upgradesJournal(paths), STALE, STALE);
  }
  const upgradeRecords = (paths) =>
    JSON.parse(readFileSync(upgradesJournal(paths), "utf8")).upgrades;
  const DOCKER_STOPPED = { rules: [["docker info", new Error("Cannot connect to Docker")]] };
  const touchedDev = (context) =>
    context.run.commands().filter((command) => /^docker (?!info)|update\.sh/.test(command));

  test.each([
    ["Docker is stopped", DOCKER_STOPPED],
    ["Docker runs and Dev's gateway is down", { devHealthy: () => false }],
  ])(
    "an upgrade waiting on Dev is replaced and Dev is left for the coordinator when %s",
    async (_name, offline) => {
      const { context, state, paths } = machine({ devContainer: true, ...offline });
      waitingOnDev(paths);
      const history = readFileSync(upgradesJournal(paths), "utf8");
      const { plan } = await upgradePlan(context);
      // The new coordinator fails once. The one rolled back to finds its history as it was,
      // with no finished upgrade to a release that never ran.
      state.coordinatorStarts = false;
      expect((await apply(context, plan)).failure.step).toBe("upgrade-coordinator");
      expect(readFileSync(upgradesJournal(paths), "utf8")).toBe(history);
      expect(statSync(upgradesJournal(paths)).mtime).toEqual(STALE);
      expect(describeInstalled(context.root).coordinator.revision).toBe(OLD);
      state.coordinatorStarts = true;
      const { ok, failure } = await apply(context, plan);
      expect(failure).toBeUndefined();
      expect(ok).toBe(true);

      const [replaced, ...handed] = upgradeRecords(paths);
      expect(replaced.status).toBe("cancelled");
      expect(replaced.steps.map((step) => step.status)).toEqual([
        "succeeded",
        "succeeded",
        "succeeded",
        "succeeded",
        "skipped",
      ]);
      // One record, however often the installer ran, tells the new coordinator to update Dev.
      expect(handed).toMatchObject([
        {
          release: "release-26.11.302",
          sourceCommit: NEW,
          previousCommit: OLD,
          status: "succeeded",
          deferredDev: "offline",
          private: {},
        },
      ]);
      expect(handed[0].steps.map((step) => [step.name, step.status])).toEqual([
        ["snapshot", "succeeded"],
        ["fetch", "succeeded"],
        ["host", "succeeded"],
        ["coordinator", "succeeded"],
        ["dev", "skipped"],
      ]);
      // Host and coordinator moved; Dev, its image and Docker were not touched.
      expect(describeInstalled(context.root)).toMatchObject({
        revision: NEW,
        coordinator: { revision: NEW },
      });
      expect(state.snapshotInput.offlineDev).toBe(true);
      expect(state.devImage).toBe("sha256:old");
      expect(touchedDev(context)).toEqual([]);
    },
  );

  test.each([
    ["Dev answers, so its agents are only busy", "upgrade-dev-build", {}, waitingOnDev],
    [
      "the waiting upgrade has begun replacing Dev",
      "upgrade-check",
      { devHealthy: () => false },
      (paths) => waitingOnDev(paths, { private: { devMode: "image", devReplacing: true } }),
    ],
    [
      "the waiting upgrade ends and another starts as the coordinator stops",
      "upgrade-coordinator",
      { devHealthy: () => false, intervenes: true },
      waitingOnDev,
    ],
    [
      // Refused before the Host restarts, and never replaced with a fresh history.
      "it cannot be read",
      "upgrade-host",
      DOCKER_STOPPED,
      (paths) => {
        mkdirSync(path.dirname(upgradesJournal(paths)), { recursive: true });
        writeFileSync(upgradesJournal(paths), '{ "version": 1, "upgrades": [');
      },
    ],
  ])(
    "the coordinator's upgrade history is left as it is when %s",
    async (_name, step, { intervenes, ...options }, prepare) => {
      let paths;
      let intervened = false;
      // The coordinator's last act after the installer's review, before it has stopped.
      const intervene = () => {
        if (!intervened) {
          const [waiting] = upgradeRecords(paths);
          const next = {
            ...waiting,
            id: waiting.id.replace(/b1$/, "b2"),
            release: "release-26.11.207",
          };
          writeJson(upgradesJournal(paths), {
            version: 1,
            upgrades: [{ ...waiting, status: "failed" }, next],
          });
          intervened = true;
        }
        return new Error("Could not find service");
      };
      const box = machine({
        devContainer: true,
        ...options,
        rules: [...(options.rules ?? []), ...(intervenes ? [["launchctl print", intervene]] : [])],
      });
      ({ paths } = box);
      prepare(paths);
      const prepared = readFileSync(upgradesJournal(paths), "utf8");
      const { plan } = await upgradePlan(box.context);
      const { ok, failure } = await apply(box.context, plan);
      expect(ok).toBe(false);
      expect(failure.step).toBe(step);
      expect(intervened).toBe(Boolean(intervenes));
      // Whatever the coordinator wrote last still stands: nothing ended, nothing added.
      const history = readFileSync(upgradesJournal(paths), "utf8");
      if (intervenes)
        expect(JSON.parse(history).upgrades.map((item) => item.status)).toEqual([
          "failed",
          "running",
        ]);
      else expect(history).toBe(prepared);
      expect(describeInstalled(box.context.root).coordinator.revision).toBe(OLD);
      expect(touchedDev(box.context)).toEqual([]);
    },
  );

  test("no upgrade history is edited while the coordinator cannot be confirmed stopped", async () => {
    let paths;
    const seen = new Set();
    // launchd never lets go of the job. Each look at it notes the history as it then stood.
    const loaded = () => {
      seen.add(readFileSync(upgradesJournal(paths), "utf8"));
      return "";
    };
    const box = machine({
      devContainer: true,
      devHealthy: () => false,
      rules: [["launchctl print", loaded]],
    });
    ({ paths } = box);
    waitingOnDev(paths);
    const prepared = readFileSync(upgradesJournal(paths), "utf8");
    const { plan } = await upgradePlan(box.context);
    expect((await apply(box.context, plan)).failure.step).toBe("upgrade-coordinator");
    expect([...seen]).toEqual([prepared]);
    expect(describeInstalled(box.context.root).coordinator.revision).toBe(OLD);
  });

  const admitted = (records) =>
    records.filter((item) => ["pending", "approved", "running"].includes(item.status));

  test.each([
    ["added a finished upgrade of its own", { later: "failed" }],
    ["also advanced the record that leaves Dev for later", { later: "failed", advances: true }],
    ["took on another upgrade the owner approved", { later: "approved" }],
  ])(
    "a failed coordinator start takes back only what the installer wrote when the new coordinator %s",
    async (_name, { later, advances }) => {
      const LATER = "00000000-0000-4000-8000-0000000000b9";
      let box;
      // The new coordinator starts, rewrites its journal, then stops answering.
      const start = (args) => {
        if (!args[2].endsWith(".installation.plist")) return;
        const onPrevious = realpathSync(box.paths.coordinatorReleaseLink).endsWith(OLD);
        if (onPrevious || box.state.coordinatorStarts) {
          box.state.pid += 1;
          return;
        }
        const records = upgradeRecords(box.paths);
        if (advances)
          Object.assign(
            records.find((item) => item.deferredDev),
            { deferredDev: "resuming", revision: "00000000-0000-4000-8000-0000000000c8" },
          );
        const added = { ...records[0], id: LATER, status: later, release: "release-26.11.100" };
        writeJson(upgradesJournal(box.paths), { version: 1, upgrades: [...records, added] });
      };
      box = machine({
        devContainer: true,
        coordinatorStarts: false,
        devHealthy: () => false,
        rules: [["launchctl bootstrap", start]],
      });
      const { context, state, paths } = box;
      waitingOnDev(paths);
      const [waiting] = upgradeRecords(paths);
      const { plan } = await upgradePlan(context);
      expect((await apply(context, plan)).failure.step).toBe("upgrade-coordinator");
      // The coordinator's own writes stand, and a record nobody advanced no longer claims a
      // finished upgrade to a release that never ran.
      const [wait, ...rest] = upgradeRecords(paths);
      expect(rest.map((item) => item.deferredDev ?? item.id)).toEqual(
        advances ? ["resuming", LATER] : [LATER],
      );
      utimesSync(upgradesJournal(paths), STALE, STALE);
      state.coordinatorStarts = true;
      const rerun = await apply(context, plan);

      if (later === "approved") {
        // The coordinator admits one upgrade at a time, so the wait is not made to compete
        // with the later decision: it stays ended with its finished steps, and the previous
        // coordinator and the rerun both find the approved upgrade alone.
        expect(wait.status).toBe("cancelled");
        expect(wait.steps.map((step) => step.status)).toEqual([
          ...waiting.steps.slice(0, -1).map((step) => step.status),
          "skipped",
        ]);
        expect(rerun.failure.step).toBe("upgrade-coordinator");
        expect(admitted(upgradeRecords(paths)).map((item) => item.id)).toEqual([LATER]);
        expect(describeInstalled(context.root).coordinator.revision).toBe(OLD);
        return;
      }
      // The wait is back as it was. Ten minutes on, the rerun replaces it again and leaves an
      // advanced record alone.
      expect(wait).toEqual(waiting);
      expect(rerun.ok).toBe(true);
      expect(upgradeRecords(paths).map((item) => item.deferredDev ?? item.status)).toEqual(
        advances ? ["cancelled", "resuming", "failed"] : ["cancelled", "failed", "offline"],
      );
    },
  );

  test("a rerun hands Dev over again after a previous coordinator dropped the marker", async () => {
    let loaded = false;
    let box;
    // The new coordinator loads and never answers, and launchd will not let go of it.
    const start = (args) => {
      if (!args[2].endsWith(".installation.plist")) return;
      if (box.state.coordinatorStarts) box.state.pid += 1;
      else loaded = true;
    };
    box = machine({
      devContainer: true,
      coordinatorStarts: false,
      devHealthy: () => false,
      rules: [
        ["launchctl bootstrap", start],
        ["launchctl print", () => (loaded ? "" : new Error("Could not find service"))],
      ],
    });
    const { context, state, paths } = box;
    waitingOnDev(paths);
    const { plan } = await upgradePlan(context);
    expect((await apply(context, plan)).failure.step).toBe("upgrade-coordinator");
    // The stop could not be confirmed, so the installer's records were not taken back.
    const kept = upgradeRecords(paths);
    expect(kept.map((item) => item.deferredDev ?? item.status)).toEqual(["cancelled", "offline"]);
    expect(describeInstalled(context.root).coordinator.revision).toBe(OLD);

    // Releases through 26.12.1006 read a record without `deferredDev` and write it back so.
    writeJson(upgradesJournal(paths), {
      version: 1,
      upgrades: kept.map(({ deferredDev: _dropped, ...record }) => record),
    });
    loaded = false;
    state.coordinatorStarts = true;
    expect((await apply(context, plan)).ok).toBe(true);
    expect(upgradeRecords(paths).map((item) => item.deferredDev ?? item.status)).toEqual([
      "cancelled",
      "offline",
    ]);
  });

  test("a target whose coordinator cannot update Dev later still needs Docker", async () => {
    // The marker the plan reads must keep matching the coordinator's source.
    const source = new URL(
      "../../packages/server/src/server/execution-installation/release-upgrades.ts",
      import.meta.url,
    );
    expect(updatesOfflineDev(readFileSync(source, "utf8"))).toBe(true);

    const { context, state } = machine({
      devContainer: true,
      targetUpdatesOfflineDev: false,
      ...DOCKER_STOPPED,
    });
    const { plan } = await upgradePlan(context);
    const { failure } = await apply(context, plan);
    expect(failure.step).toBe("upgrade-check");
    expect(state.restarts).toEqual([]);
  });

  // `held` is the reason the refusal gives, or null when the record is replaced.
  test.each([
    [
      "a coordinator that answers makes the installer wait",
      { stale: true },
      /coordinator is running/,
    ],
    ["a stopped coordinator's abandoned record is replaced", { stale: true, down: 1e9 }, null],
    [
      "a running build-only Host build makes the installer wait",
      { stale: true, down: 1e9, building: true },
      /Host build for this installation is still running \(pgrep -f 'host-release/,
    ],
    [
      "a slow coordinator that answers after failed probes is waited for",
      { stale: true, down: 2 },
      /coordinator is running/,
    ],
    [
      "a recently written record is waited for",
      { stale: false, down: 1e9 },
      /changed in the last 10 minutes/,
    ],
  ])("a running source upgrade: %s", async (_name, { stale, down = 0, building }, held) => {
    let probes = 0;
    let root;
    const { context, paths } = machine({
      // Silent for the first `down` probes before the installer restarts the coordinator.
      health: (state) =>
        !state.restarts.length && probes++ < down ? new Error("down") : undefined,
      // The build-only Host build the coordinator starts on installer-made Hosts, matched
      // against the pattern the installer passes to pgrep -f.
      pgrep: ([, pattern]) =>
        building &&
        new RegExp(pattern).test(
          `node main.mjs host-release --build-only --root ${root} --revision c`,
        )
          ? "4242"
          : new Error("no process"),
    });
    root = context.root;
    const journal = path.join(paths.coordinatorState, "source-upgrades", "journal.json");
    writeJson(journal, {
      version: 1,
      upgrades: [
        {
          id: "s1",
          sourceCommit: "c".repeat(40),
          status: "running",
          steps: [{ name: "host", status: "running" }],
        },
      ],
    });
    if (stale) utimesSync(journal, STALE, STALE);
    const { plan } = await upgradePlan(context);
    const { ok, failure } = await apply(context, plan);
    const [record] = JSON.parse(readFileSync(journal, "utf8")).upgrades;
    if (!held) {
      expect(failure).toBeUndefined();
      expect(record).toMatchObject({ status: "failed", steps: [{ status: "failed" }] });
    } else {
      expect(ok).toBe(false);
      expect(failure.message).toMatch(/source upgrade to commit c{12} started from the interface/);
      expect(failure.message).toMatch(held);
      if (building) expect(failure.fix).toMatch(/If it is hung, stop the process/);
      expect(record.status).toBe("running");
    }
  });

  test.each([
    ["is refused when the target lacks it", { contains: false }],
    ["proceeds when the target contains it", { contains: true }],
    ["is reported missing when the source checkout lacks it", { contains: true, fetched: false }],
  ])(
    "an installed commit from a source upgrade %s",
    async (_name, { contains, fetched = true }) => {
      const { context, paths } = machine({
        rules: [
          ["git merge-base", contains ? "" : new Error("not an ancestor")],
          [`git cat-file -e ${OLD}^{commit}`, fetched ? "" : new Error("missing")],
        ],
      });
      writeJson(path.join(paths.coordinatorState, "source-upgrades", "journal.json"), {
        version: 1,
        upgrades: [
          {
            id: "s1",
            sourceCommit: OLD,
            status: "succeeded",
            steps: [{ name: "host", status: "succeeded" }],
          },
        ],
      });
      const planning = upgradePlan(context);
      if (!fetched)
        await expect(planning).rejects.toMatchObject({
          message: expect.stringMatching(/does not hold commit a{12}, which a source upgrade/),
          fix: expect.stringMatching(/fetch origin main/),
        });
      else if (contains) await expect(planning).resolves.toMatchObject({ plan: { upgrade: true } });
      else
        await expect(planning).rejects.toMatchObject({
          message: expect.stringMatching(/does not contain commit a{12}, which a source upgrade/),
          fix: expect.stringMatching(/^Fix forward: land the change on main/),
        });
    },
  );

  test.each([
    ["the same commit", { revision: NEW }, true],
    ["another commit", { revision: OLD }, false],
    ["a lab build of uncommitted changes", { revision: NEW, lab: { dirty: ["a.ts"] } }, false],
  ])("Dev packs a Host release built from %s: %s", async (_name, marker, packed) => {
    const { context } = machine();
    const hostRelease = path.join(context.root, "host-release");
    for (const file of [
      "packages/server/dist/scripts/supervisor-entrypoint.js",
      "packages/server/dist/server/web-ui/index.html",
    ]) {
      mkdirSync(path.dirname(path.join(hostRelease, file)), { recursive: true });
      writeFileSync(path.join(hostRelease, file), "x");
    }
    writeJson(path.join(hostRelease, ".installer-release.json"), marker);
    const run = fakeRunner([
      [
        "npm pack",
        (args) => writeFileSync(path.join(args.at(-1), `${args[2].split("/")[1]}.tgz`), ""),
      ],
    ]);
    const work = path.join(context.root, "work");
    const result = await packHostRelease({ run, hostRelease, commit: NEW, work });
    expect(Boolean(result.packs)).toBe(packed);
    expect(run.commands().some((line) => line.startsWith("npm pack"))).toBe(packed);
  });

  test("a Dev release that fails rolls back, and a rerun swaps to it again", async () => {
    let releaseHealthy = false;
    let link = "";
    const selected = () => {
      try {
        return readlinkSync(link);
      } catch {
        return "none";
      }
    };
    const { context, paths } = machine({
      devContainer: true,
      devHealthy: () => releaseHealthy || selected() !== NEW,
    });
    link = path.join(paths.container, "dev-releases", "current");
    const labels = { "sh.vorteo.dev-release": "v1", "sh.vorteo.dev-image-commit": OLD };
    const mounts = [{ Destination: "/opt/vorteo/dev-releases", RW: false }];
    context.run = fakeRunner([
      ["docker inspect", () => `${JSON.stringify(labels)}\t${JSON.stringify(mounts)}`],
      [
        "docker build",
        (args) => {
          const dest = args[args.indexOf("--output") + 1].replace("type=local,dest=", "");
          mkdirSync(dest, { recursive: true });
          writeJson(path.join(dest, ".vorteo-dev-release.json"), { format: 1, sourceCommit: NEW });
        },
      ],
      [
        (command, args) => command === "bash" && args[1] === "--release",
        (args) => {
          rmSync(link, { force: true });
          if (args[2] !== "none") symlinkSync(args[2], link);
        },
      ],
      ...context.run.rules,
    ]);
    const { plan } = await upgradePlan(context);
    const first = await apply(context, plan);
    expect(first.failure).toMatchObject({ step: "upgrade-dev" });
    expect(first.failure.message).toMatch(/new release.*image's daemon again/);
    expect(selected()).toBe("none");

    releaseHealthy = true;
    const second = await apply(context, plan);
    expect(second.ok).toBe(true);
    expect(selected()).toBe(NEW);
    // The image was never rebuilt; the rerun swapped again instead of trusting the rollback.
    const commands = context.run.commands();
    expect(commands.filter((line) => line.includes(`update.sh --release ${NEW}`))).toHaveLength(2);
    expect(commands.some((line) => line.includes("--iidfile"))).toBe(false);
  });

  test("a resumed Dev step recreates Dev when only its .env names the new image", async () => {
    const { context, state, paths } = machine({ devContainer: true });
    // update.sh wrote .env, then stopped before recreating the container.
    writeFileSync(
      path.join(paths.container, ".env"),
      "PASEO_INSTANCE=paseo-old\nPASEO_IMAGE=sha256:new\n",
    );
    context.run = fakeRunner([
      ["docker inspect", () => state.devImage],
      ["docker image inspect", (args) => args.at(-1)],
      ...context.run.rules,
    ]);
    const { plan } = await upgradePlan(context);
    writeJson(path.join(context.root, UPGRADE_JOURNAL), {
      version: 1,
      installationId: ID,
      startedAt: "2026-11-04T00:00:00.000Z",
      plan,
      steps: Object.fromEntries(
        [
          "upgrade-check",
          "upgrade-release",
          "upgrade-snapshot",
          "upgrade-host",
          "upgrade-coordinator",
        ].map((step) => [step, { status: "done" }]),
      ),
      outputs: { devPreviousImage: "sha256:old", devImage: "sha256:new" },
    });
    const { events } = await apply(context, plan);
    expect(events).toContainEqual(expect.objectContaining({ step: "upgrade-dev", status: "done" }));
    expect(context.run.commands()).toContainEqual(expect.stringMatching(/update\.sh sha256:new$/));
  });

  test.each([
    ["a running installer", () => process.ppid, /Another installer/],
    ["a killed installer", () => 999_999_999, /without releasing .*upgrade\.lock/],
    ["a lock still being written", () => undefined, /without releasing .*upgrade\.lock/],
  ])("an upgrade lock held by %s is never taken over", async (_name, pid, message) => {
    const { context } = machine();
    const { plan } = await upgradePlan(context);
    const lock = path.join(context.root, "state", "upgrade.lock");
    mkdirSync(path.dirname(lock), { recursive: true });
    writeFileSync(lock, pid() ? JSON.stringify({ pid: pid() }) : "");
    await expect(applyUpgrade(plan, context, () => {})).rejects.toThrow(message);
    expect(existsSync(lock)).toBe(true);
  });

  test("a finished upgrade releases its lock", async () => {
    const { context } = machine();
    const { plan } = await upgradePlan(context);
    expect((await apply(context, plan)).ok).toBe(true);
    expect(existsSync(path.join(context.root, "state", "upgrade.lock"))).toBe(false);
  });

  test("a run told to leave Dev alone stops before the snapshot and any restart when Dev answers", async () => {
    const { context, state } = machine({ devContainer: true });
    const { plan } = await upgradePlan(context);
    const { ok, failure } = await apply(context, plan, { leaveDev: true });
    expect(ok).toBe(false);
    expect(failure.step).toBe("upgrade-dev-build");
    expect(state.snapshots).toBe(0);
    expect(state.restarts).toEqual([]);
    expect(touchedDev(context)).toEqual([]);
    expect(describeInstalled(context.root)).toMatchObject({
      revision: OLD,
      coordinator: { revision: OLD },
    });
  });

  // cancel-upgrade: ending a request from outside the coordinator.
  const policyFile = (paths) => path.join(paths.coordinatorState, "update-policy.json");
  const AUTOMATIC = { version: 1, policy: { mode: "automatic", channel: "beta" } };
  async function cancel(context, options) {
    const events = [];
    try {
      const ok = await cancelUpgrade(context, (event) => events.push(event), options);
      return { ok, result: events.at(-1)?.result };
    } catch (error) {
      return { ok: false, error };
    }
  }
  // The fake launchd never has the job loaded, so a stop and start shows as one bootstrap.
  const coordinatorStarts = (context) =>
    context.run
      .commands()
      .filter((command) => /^launchctl bootstrap .*\.installation\.plist$/.test(command)).length;

  test("a cancel ends a Dev wait, keeps its finished steps and restarts only the coordinator", async () => {
    const { context, state, paths } = machine({ devContainer: true });
    waitingOnDev(paths);
    writeJson(policyFile(paths), AUTOMATIC);
    const waiting = readFileSync(upgradesJournal(paths), "utf8");
    const [{ id, revision }] = upgradeRecords(paths);

    // The check reports, and an automatic installation needs the caller's choice about the
    // next release its coordinator would start. Neither changes anything.
    const checked = await cancel(context, { checkOnly: true });
    expect(checked.result).toMatchObject({
      requests: [{ kind: "upgrade", id, step: "dev", cancellable: true }],
      automaticUpdates: true,
      coordinatorAnswers: true,
    });
    expect((await cancel(context)).ok).toBe(false);
    expect((await cancel(context, { pauseUpdates: true, keepAutomatic: true })).ok).toBe(false);
    expect(readFileSync(upgradesJournal(paths), "utf8")).toBe(waiting);
    expect(coordinatorStarts(context)).toBe(0);

    const { ok, result } = await cancel(context, { pauseUpdates: true, by: "the owner" });
    expect(ok).toBe(true);
    expect(result).toEqual({
      cancelled: [{ kind: "upgrade", id, release: "release-26.11.206" }],
      updatesPaused: true,
    });
    const [record] = upgradeRecords(paths);
    // The record says who ended it, and stays the coordinator's own: same ID and revision.
    expect(record).toMatchObject({ id, revision, status: "cancelled" });
    expect(record.detail).toContain("the owner");
    expect(record.steps.map((step) => step.status)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
      "succeeded",
      "skipped",
    ]);
    expect(JSON.parse(readFileSync(policyFile(paths), "utf8"))).toEqual({
      version: 1,
      policy: { mode: "manual", channel: "beta" },
    });
    // One coordinator stop and start on the release it ran. No Host restart, no Dev, no Docker.
    expect(coordinatorStarts(context)).toBe(1);
    expect(state.pid).toBe(101);
    expect(context.run.commands().filter((command) => /\.host(\.plist)?$/.test(command))).toEqual(
      [],
    );
    expect(touchedDev(context)).toEqual([]);
    expect(describeInstalled(context.root)).toMatchObject({
      revision: OLD,
      coordinator: { revision: OLD },
    });
    expect(existsSync(path.join(context.root, "state", "upgrade.lock"))).toBe(false);
    expect((await cancel(context)).result).toEqual({ cancelled: [] });
  });

  const HUNG = {
    id: "u1",
    revision: "r1",
    release: "release-26.11.206",
    status: "running",
    steps: [
      { name: "snapshot", status: "succeeded" },
      { name: "host", status: "running" },
    ],
  };
  const labUpdate = (status, ...steps) => ({
    updates: [
      {
        id: "l1",
        status,
        steps: ["build", "host", "coordinator"].map((name, index) => ({
          name,
          status: steps[index] ?? "pending",
        })),
      },
    ],
  });
  const hostBuild = (args) => (args[1].startsWith("host-release") ? "4242" : new Error("none"));

  // `ends` is whether the request is cancelled; a refusal leaves everything as it is.
  test.each([
    ["refuses an upgrade whose record just changed", "upgrades", { upgrades: [HUNG] }, {}, false],
    [
      "refuses an upgrade whose Host build still runs",
      "upgrades",
      { upgrades: [HUNG] },
      { stale: true, pgrep: hostBuild },
      false,
    ],
    [
      "refuses while a Host restart waits for idle agents",
      "upgrades",
      { upgrades: [HUNG] },
      { stale: true, restartJob: { id: "r", target: "host", status: "approved", whenIdle: true } },
      false,
    ],
    [
      "refuses a Lab update that is restarting the Host",
      "lab-updates",
      labUpdate("running", "succeeded", "running"),
      { stale: true },
      false,
    ],
    [
      "ends a hung upgrade nothing advances",
      "upgrades",
      { upgrades: [HUNG] },
      { stale: true },
      true,
    ],
    [
      "ends an approved source upgrade",
      "source-upgrades",
      { upgrades: [{ id: "s1", sourceCommit: NEW, status: "approved", steps: [] }] },
      {},
      true,
    ],
    ["ends a pending Lab update", "lab-updates", labUpdate("pending"), {}, true],
  ])("a cancel %s", async (_name, folder, journal, { stale, pgrep, restartJob }, ends) => {
    const { context, state, paths } = machine(pgrep ? { pgrep } : {});
    const file = path.join(paths.coordinatorState, folder, "journal.json");
    writeJson(file, { version: 1, ...journal });
    if (stale) utimesSync(file, STALE, STALE);
    if (restartJob) writeJson(path.join(paths.coordinatorState, "restart-jobs.json"), [restartJob]);
    const prepared = readFileSync(file, "utf8");
    expect((await cancel(context, { by: "an agent" })).ok).toBe(ends);
    if (!ends) {
      expect(readFileSync(file, "utf8")).toBe(prepared);
      expect(coordinatorStarts(context)).toBe(0);
      return;
    }
    const stored = JSON.parse(readFileSync(file, "utf8"));
    const [record] = stored.upgrades ?? stored.updates;
    expect(record.status).toBe("cancelled");
    expect(record.steps.every((step) => ["succeeded", "skipped"].includes(step.status))).toBe(true);
    // The Lab update journal's schema wants an end time on a finished update.
    expect(Boolean(record.finishedAt)).toBe(folder === "lab-updates");
    expect(state.pid).toBe(101);
  });

  const STABLE = { version: 1, policy: { mode: "automatic", channel: "stable" } };
  // What the coordinator saves in its last moment, while the cancel stops it.
  const AS_IT_STOPS = {
    raced: (paths) =>
      writeJson(upgradesJournal(paths), {
        version: 1,
        upgrades: [{ ...upgradeRecords(paths)[0], status: "failed" }],
      }),
    restart: (paths) =>
      writeJson(path.join(paths.coordinatorState, "restart-jobs.json"), [
        { id: "r", target: "host", status: "approved", whenIdle: true },
      ]),
    channel: (paths) => writeJson(policyFile(paths), STABLE),
  };

  test.each([
    ["the coordinator does not come back", "silent", "running", AUTOMATIC],
    ["the coordinator ended the upgrade itself as it stopped", "raced", "failed", AUTOMATIC],
    ["the coordinator approved a restart as it stopped", "restart", "running", AUTOMATIC],
    ["the owner's update channel changed as it stopped", "channel", "running", STABLE],
  ])(
    "a cancel changes no request or update setting when %s",
    async (_name, how, status, policy) => {
      let box;
      let starts = 0;
      // A silent coordinator's first start never answers. The next one does.
      const start = (args) => {
        if (!args[2].endsWith(".installation.plist")) return;
        starts += 1;
        if (how !== "silent" || starts > 1) box.state.pid += 1;
      };
      let stopping = false;
      const loaded = () => {
        if (!stopping) AS_IT_STOPS[how]?.(box.paths);
        stopping = true;
        return new Error("Could not find service");
      };
      box = machine({
        devContainer: true,
        rules: [
          ["launchctl bootstrap", start],
          ["launchctl print", loaded],
        ],
      });
      const { context, state, paths } = box;
      waitingOnDev(paths);
      writeJson(policyFile(paths), AUTOMATIC);
      const waiting = readFileSync(upgradesJournal(paths), "utf8");

      expect((await cancel(context, { pauseUpdates: true })).ok).toBe(false);
      expect(upgradeRecords(paths).map((item) => item.status)).toEqual([status]);
      if (how === "silent") {
        // Bytes and times: the next attempt reads them for the 10-minute rule.
        expect(readFileSync(upgradesJournal(paths), "utf8")).toBe(waiting);
        expect(statSync(upgradesJournal(paths)).mtime).toEqual(STALE);
      }
      expect(JSON.parse(readFileSync(policyFile(paths), "utf8"))).toEqual(policy);
      // The coordinator answers again either way.
      expect(state.pid).toBe(101);
    },
  );

  test("a release without update offers upgrades and says so", async () => {
    const { context } = machine({ devContainer: true, targetHasPolicy: false });
    const { plan } = await upgradePlan(context);
    const { ok, events, failure } = await apply(context, plan);
    expect(failure).toBeUndefined();
    expect(ok).toBe(true);
    expect(
      events.find((event) => event.step === "upgrade-verify" && event.status === "done").message,
    ).toMatch(/predates in-app update offers/);
  });
});

/**
 * A Host moved to NEW by Host source updates while the coordinator link still selects OLD,
 * and a coordinator service that starts through `start` (its link by default).
 */
function followMachine({ start, requests = [], stateFiles = {}, ...options } = {}) {
  const box = machine({ sourceUpdates: { currentReleaseLink: "/x" }, ...options });
  const { context, paths } = box;
  const next = release(path.join(paths.host, "releases", "reviewed", NEW), {
    revision: NEW,
    version: "26.11.302",
    marker: "receipt",
  });
  const main = path.join(next, "packages/server/dist/server/server/execution-installation/main.js");
  mkdirSync(path.dirname(main), { recursive: true });
  writeFileSync(main, "");
  pointLink(paths.hostReleaseLink, next);
  const entry = path.join(start ?? paths.coordinatorReleaseLink, "packages/server/dist/main.js");
  const plist = path.join(
    context.home,
    "Library",
    "LaunchAgents",
    `local.vorteo.${ID}.installation.plist`,
  );
  mkdirSync(path.dirname(plist), { recursive: true });
  writeFileSync(plist, `<plist><array><string>${entry}</string></array></plist>`);
  writeJson(path.join(paths.coordinatorState, "coordinator-bootstrap.json"), {
    version: 1,
    requests,
  });
  for (const [file, value] of Object.entries(stateFiles))
    writeJson(path.join(paths.coordinatorState, file), value);
  context.coordinatorRequestModules = {
    openBootstrapRequests: (records) => records.filter((record) => record.status === "pending"),
    FileBootstrapRequestJournal: class {
      read = () => requests;
    },
  };
  return { ...box, next: realpathSync(next) };
}

async function follow(context, state) {
  const events = [];
  const ok = await followHostRelease(context, (event) =>
    // How many restarts had happened when each event was emitted.
    events.push({ ...event, restartsBefore: state?.restarts.length }),
  );
  return { ok, events, failure: events.find((event) => event.status === "fail") };
}

const onNew = (paths) => !realpathSync(paths.coordinatorReleaseLink).endsWith(OLD);
const notices = (events) => events.filter((event) => event.message === FOLLOW_RESTART_NOTICE);

describe("coordinator follow", () => {
  test("restarts only the coordinator on the Host release, then has nothing left to do", async () => {
    const { context, state, paths, next } = followMachine();
    const checked = [];
    expect(
      await followHostRelease(context, (event) => checked.push(event), { checkOnly: true }),
    ).toBe(true);
    expect(checked.at(-1).result.to.revision).toBe(NEW);
    expect(state.restarts).toEqual([]);
    expect(existsSync(path.join(context.root, "state", "coordinator-follow.json"))).toBe(false);
    const { ok, failure, events } = await follow(context, state);
    expect(failure).toBeUndefined();
    expect(ok).toBe(true);
    expect(realpathSync(paths.coordinatorReleaseLink)).toBe(next);
    expect(state.restarts).toEqual([`gui/501/local.vorteo.${ID}.installation`]);
    expect(notices(events)).toMatchObject([{ restartsBefore: 0 }]);
    const order = events.map((event) => event.message);
    expect(order.indexOf(FOLLOW_KEEP_OPEN)).toBeLessThan(order.indexOf(FOLLOW_RESTART_NOTICE));
    const again = await follow(context);
    expect(again.events.at(-1).result.moved).toBe(false);
  });

  test.each([
    ["does not start", { coordinatorStarts: false }],
    [
      "answers fenced, without a top-level pid",
      {
        health: (state, paths) =>
          onNew(paths)
            ? { installationId: ID, bootstrap: { pid: state.pid, fenced: true } }
            : undefined,
      },
    ],
    [
      "answers once, then crashes",
      {
        health: (state, paths) => {
          if (!onNew(paths)) return undefined;
          state.newAnswers = (state.newAnswers ?? 0) + 1;
          return state.newAnswers === 1
            ? { installationId: ID, pid: state.pid }
            : new Error("connection refused");
        },
      },
    ],
  ])("a coordinator that %s runs the previous release again", async (_name, options) => {
    const { context, paths } = followMachine(options);
    const { ok, failure, events } = await follow(context);
    expect(ok).toBe(false);
    expect(failure.step).toBe("upgrade-coordinator");
    expect(realpathSync(paths.coordinatorReleaseLink)).toBe(realpathSync(paths.release));
    expect(notices(events)).toHaveLength(1);
  });

  test("an interrupted follow whose link already moved resumes and checks again", async () => {
    const { context, state, paths, next } = followMachine();
    // A run stopped after it moved the link and before the coordinator answered.
    writeJson(path.join(context.root, "state", "coordinator-follow.json"), {
      version: 1,
      installationId: ID,
      startedAt: "2026-11-06T00:00:00.000Z",
      plan: {
        version: 1,
        kind: "coordinator-follow",
        installationId: ID,
        release: next,
        from: { version: "26.11.103", revision: OLD },
        to: { version: "26.11.302", revision: NEW },
        steps: ["follow-check", "upgrade-coordinator", "follow-finish"],
      },
      steps: { "follow-check": { status: "done" } },
      outputs: { previousCoordinator: realpathSync(paths.release) },
    });
    pointLink(paths.coordinatorReleaseLink, next);
    const { ok, events } = await follow(context, state);
    expect(ok).toBe(true);
    expect(events.some((event) => event.step === "follow-check" && event.status === "done")).toBe(
      true,
    );
    expect(state.restarts).toEqual([`gui/501/local.vorteo.${ID}.installation`]);
    const journal = path.join(context.root, "state", "coordinator-follow.json");
    expect(JSON.parse(readFileSync(journal, "utf8")).completedAt).toBeTruthy();
  });

  test.each([
    ["a service pinned to a release", { start: "/pinned/release" }, /fixed release/],
    ["an open coordinator request", { requests: [{ status: "pending" }] }, /still open/],
    [
      "a restart approved to wait for idle agents",
      {
        stateFiles: {
          "restart-jobs.json": [{ id: "r", target: "host", status: "approved", whenIdle: true }],
        },
      },
      /once agents are idle/,
    ],
    [
      "a custom domain change in flight",
      {
        stateFiles: { "custom-domain/last.json": { id: "c", startedAt: new Date().toISOString() } },
      },
      /custom domain/,
    ],
    [
      "a lab update",
      {
        stateFiles: {
          "lab-updates/journal.json": { version: 1, updates: [{ status: "running" }] },
        },
      },
      /lab update is running/,
    ],
    [
      "a source upgrade",
      {
        stateFiles: {
          "source-upgrades/journal.json": { version: 1, upgrades: [{ status: "approved" }] },
        },
      },
      /source upgrade from Installation controls is approved/,
    ],
  ])("refuses %s without restarting anything", async (_name, options, message) => {
    const { context, state, paths } = followMachine(options);
    const { ok, failure, events } = await follow(context);
    expect(ok).toBe(false);
    expect(failure.message).toMatch(message);
    expect(notices(events)).toEqual([]);
    expect(state.restarts).toEqual([]);
    expect(realpathSync(paths.coordinatorReleaseLink)).toBe(realpathSync(paths.release));
  });
});
