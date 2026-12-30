import { execFileSync, spawnSync } from "node:child_process";
import {
  utimesSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { InstallationRestarts } from "../../packages/server/src/server/execution-installation/restarts.ts";
import { readLabInstallerConflict } from "../../packages/server/src/server/execution-installation/lab-installer-conflict.ts";
import { detect } from "./detect.mjs";
import { effectiveConfigModule } from "./dev-participation.mjs";
import { installationStatus } from "./apply.mjs";
import { packHostRelease } from "./dev-release.mjs";
import { fakeContext, fakeRunner } from "./fakes.mjs";
import {
  AGENT_SCRIPT,
  COORDINATOR_ENTRYPOINT,
  INSTALLATION_SKILL,
  SUPERVISOR_ENTRYPOINT,
  WEB_DIST,
} from "./host-installation.mjs";
import { plist as renderLaunchAgent } from "./launchd.mjs";
import { pointLink } from "./steps.mjs";
import {
  UPGRADE_JOURNAL,
  applyUpgrade,
  cancelUpgrade,
  compareVersions,
  createUpgradePlan,
  describeInstalled,
  describeUpgradeInspection,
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

/** A launchd agent definition of the shape launchd.mjs writes, as plutil would read it. */
function parsePlist(text) {
  const tokens = text.match(
    /<(key|string|integer)>[^<]*<\/\1>|<(?:dict|array)>|<\/(?:dict|array)>|<(?:true|false)\/>/g,
  );
  let at = 0;
  const value = () => {
    const token = tokens[at++];
    if (token === "<dict>") {
      const entries = {};
      while (tokens[at] !== "</dict>") {
        const key = tokens[at++].replace(/<\/?key>/g, "");
        entries[key] = value();
      }
      at += 1;
      return entries;
    }
    if (token === "<array>") {
      const items = [];
      while (tokens[at] !== "</array>") items.push(value());
      at += 1;
      return items;
    }
    if (token.startsWith("<string>")) return token.slice(8, -9);
    if (token.startsWith("<integer>")) return Number(token.slice(9, -10));
    return token === "<true/>";
  };
  return value();
}

function renderPlist(value) {
  if (typeof value === "string") return `<string>${value}</string>`;
  if (typeof value === "number") return `<integer>${value}</integer>`;
  if (typeof value === "boolean") return value ? "<true/>" : "<false/>";
  if (Array.isArray(value)) return `<array>${value.map(renderPlist).join("")}</array>`;
  return `<dict>${Object.entries(value)
    .map(([key, item]) => `<key>${key}</key>${renderPlist(item)}`)
    .join("")}</dict>`;
}

/**
 * launchd and plutil as they behave, for `machine({ launchd: true })`. A label is loaded or
 * not: `print` and `kickstart` fail on one that is not, `bootstrap` fails on one that is, and a
 * loaded job keeps the definition it was loaded with until it is booted out. `state.intercept`
 * sees each launchctl command before it takes effect; returning a promise that never settles
 * stands for an installer killed at that point.
 */
function launchdRules(state, paths) {
  const labelOf = (target) => path.basename(String(target), ".plist").split("/").at(-1);
  const launchctl = (verb, effect) => [
    `launchctl ${verb}`,
    async (args) => {
      const hold = state.intercept?.(verb, labelOf(args.at(-1)));
      if (hold) await hold;
      return effect(args);
    },
  ];
  const coordinatorStarted = (label) => {
    // Only the new release can be broken: any previous one always starts again.
    const onPrevious = !realpathSync(paths().coordinatorReleaseLink).endsWith(NEW);
    if (label.endsWith(".installation") && (state.coordinatorStarts || onPrevious)) state.pid += 1;
    state.coordinatorStarted?.(label);
  };
  return [
    launchctl("print", (args) => {
      const job = state.loaded.get(labelOf(args[1]));
      if (!job) return new Error("Could not find service");
      const environment = Object.entries(job.definition.EnvironmentVariables ?? {});
      return [
        `${args[1]} = {`,
        `\tpath = ${job.file}`,
        "\targuments = {",
        ...job.definition.ProgramArguments.map((item) => `\t\t${item}`),
        "\t}",
        "\tenvironment = {",
        ...environment.map(([key, item]) => `\t\t${key} => ${item}`),
        `\t\tXPC_SERVICE_NAME => ${labelOf(args[1])}`,
        "\t}",
        "\tpid = 1",
        "}",
      ].join("\n");
    }),
    launchctl("bootout", (args) => {
      // `state.lingers` names a job that ignores its stop: launchd keeps it loaded for now.
      if (state.lingers === labelOf(args[1])) {
        state.lingering = state.lingers;
        state.lingers = undefined;
        return "";
      }
      return state.loaded.delete(labelOf(args[1])) ? "" : new Error("No such process");
    }),
    launchctl("bootstrap", (args) => {
      const label = labelOf(args[2]);
      // The job that lingered has been killed by now, whatever is loaded next.
      if (state.lingering && state.lingering !== label) {
        state.loaded.delete(state.lingering);
        state.lingering = undefined;
      }
      if (state.loaded.has(label)) return new Error("Bootstrap failed: 5: Input/output error");
      state.loaded.set(label, {
        file: args[2],
        definition: parsePlist(readFileSync(args[2], "utf8")),
      });
      coordinatorStarted(label);
      return "";
    }),
    launchctl("kickstart", (args) => {
      const label = labelOf(args[2]);
      if (!state.loaded.has(label)) return new Error("Could not find service");
      state.restarts.push(args[2]);
      coordinatorStarted(label);
      return "";
    }),
    ["plutil -convert", (args) => JSON.stringify(parsePlist(readFileSync(args.at(-1), "utf8")))],
    [
      "plutil -replace",
      (args) => {
        const [, key, , json, file] = args;
        const definition = { ...parsePlist(readFileSync(file, "utf8")), [key]: JSON.parse(json) };
        writeFileSync(file, `<plist version="1.0">${renderPlist(definition)}</plist>\n`);
      },
    ],
  ];
}

/**
 * A machine where the target release builds, every service restarts on request and the
 * coordinator answers health with a new pid after each restart. `policy` makes the new
 * coordinator offer in-app updates.
 */
function machine({
  launchd = false,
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
  const state = {
    pid: 100,
    restarts: [],
    devImage: "sha256:old",
    snapshots: 0,
    coordinatorStarts,
    loaded: new Map(),
  };
  let paths;
  const context = fakeContext({
    rules: [
      ...rules,
      ...(launchd ? launchdRules(state, () => paths) : []),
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
          for (const file of [
            INSTALLATION_SKILL,
            AGENT_SCRIPT,
            path.join(WEB_DIST, "index.html"),
          ]) {
            mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
            writeFileSync(path.join(target, file), "INSTALLATION_SETTINGS_URL\n");
          }
          // Whatever else a test needs its release to hold.
          state.releaseFiles?.(target);
          // A release whose coordinator reads the Dev lifecycle record, when a test has one.
          if (state.effectiveModule) {
            mkdirSync(path.dirname(path.join(target, effectiveConfigModule)), { recursive: true });
            writeFileSync(path.join(target, effectiveConfigModule), state.effectiveModule);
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
  test("a Dev the installer never deployed is left out of the upgrade", async () => {
    // An installation adopted from before the installer can have a Dev container whose folder
    // and Docker the installer's record never held. The Dev steps need both; an upgrade that
    // planned them stopped on a real machine with an undefined path after building the release.
    const { context } = machine({ devContainer: true });
    const file = path.join(context.root, "state", "install.json");
    const journal = JSON.parse(readFileSync(file, "utf8"));
    delete journal.plan.paths.container;
    delete journal.plan.executables.docker;
    writeJson(file, journal);
    const result = await upgradePlan(context);
    expect(result.plan.devContainer).toBe(false);
    expect(result.plan.steps.filter((step) => step.includes("dev"))).toEqual([]);
  });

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

  test("Host source updates the installer cannot convert are refused with the file and value", async () => {
    // The Host's release link is not the one adoption recorded for the installer.
    const { context, paths } = machine({ sourceUpdates: { currentReleaseLink: "/x" } });
    const result = await upgradePlan(context);
    expect(result.unsupported.reason).toContain(paths.coordinatorConfig);
    expect(result.unsupported.reason).toContain("/x");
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

  // Native preview brokers exist only on macOS (install-native-https-broker.py). The
  // installation is the one this fix was written for: a native broker whose daemon CLI still
  // goes through a Host link the installation abandoned, the Dev container's broker, and
  // one previewBrokerDeployment pin naming both, with no previewBroker.
  test.skipIf(process.platform !== "darwin").each([
    ["no release link selects", "reviewed-update", "upgrade-host"],
    ["the coordinator ran until this upgrade moved it", "previous-release", "upgrade-coordinator"],
  ])(
    "refreshes the native preview broker behind a pin whose code %s, and names every broker it left",
    async (_where, pinnedTo, refreshedBy) => {
      const { context, state, paths } = machine();
      // No broker runs here, so nothing can confirm the refresh; do not wait for it.
      context.brokerVerifyTimeoutMs = 0;
      const repository = path.resolve(import.meta.dirname, "../..");
      const tailscale = path.join("docker", "tailscale");
      const cli = path.join("packages", "cli", "bin", "paseo");
      state.releaseFiles = (target) => {
        cpSync(path.join(repository, tailscale), path.join(target, tailscale), { recursive: true });
        mkdirSync(path.dirname(path.join(target, cli)), { recursive: true });
        writeFileSync(path.join(target, cli), "#!/bin/sh\n");
      };
      const share = path.join(realpathSync(context.home), ".local", "share");
      const nativeBroker = path.join(share, "vorteo-native-preview");
      const devBroker = path.join(share, "paseo-experimental", "aubrey");
      const channel = path.join(share, "paseo-preview", "https");
      const abandoned = path.join(context.root, "current");
      symlinkSync(paths.release, abandoned);
      const cliCommand = ["/opt/node/bin/node", path.join(abandoned, cli)];
      for (const folder of [nativeBroker, devBroker])
        mkdirSync(folder, { recursive: true, mode: 0o700 });
      // The request folders the broker pins by identity and checks before every run.
      const channelIdentities = {};
      for (const name of ["", "inbox", "receipts", "origins"]) {
        mkdirSync(path.join(channel, name), { recursive: true, mode: 0o700 });
        const info = statSync(path.join(channel, name));
        channelIdentities[name] = [info.dev, info.ino];
      }
      const nativeConfig = {
        runtime: "native",
        deployment: nativeBroker,
        daemonHome: realpathSync(paths.hostHome),
        cliCommand,
        tailscale: "/usr/local/bin/tailscale",
        channel,
        channelIdentities,
        workspacePolicy: "registered",
        allowedRoots: [],
      };
      writeJson(path.join(nativeBroker, "host-config.json"), nativeConfig);
      writeJson(path.join(channel, "installed.json"), {
        version: 1,
        deployment: nativeBroker,
        cliCommand,
      });
      const devConfig = { deployment: devBroker, container: "paseo-aubrey", docker: "/docker" };
      writeJson(path.join(devBroker, "host-config.json"), devConfig);
      for (const folder of [nativeBroker, devBroker])
        writeFileSync(path.join(folder, "https_broker.py"), "# 2026-11-23\n");
      const code =
        pinnedTo === "previous-release"
          ? realpathSync(paths.release)
          : path.join(paths.host, "releases", "reviewed-updates", "46c344e0");
      const pin = {
        roots: [nativeBroker, devBroker],
        containerId: "c".repeat(64),
        worker: {
          path: path.join(code, tailscale, "broker_deployment_worker.py"),
          sha256: "0".repeat(64),
        },
      };
      writeJson(paths.coordinatorConfig, {
        ...JSON.parse(readFileSync(paths.coordinatorConfig, "utf8")),
        previewBrokerDeployment: pin,
      });

      const { plan } = await upgradePlan(context);
      const { ok, events, failure } = await apply(context, plan);
      expect(failure).toBeUndefined();
      expect(ok).toBe(true);
      const said = (step) =>
        events.find((event) => event.step === step && event.status === "done").message;

      // The native broker runs the release's code through the Host link in use.
      expect(readFileSync(path.join(nativeBroker, "https_broker.py"), "utf8")).toBe(
        readFileSync(path.join(repository, tailscale, "https_broker.py"), "utf8"),
      );
      const current = [cliCommand[0], path.join(paths.hostReleaseLink, cli)];
      expect(JSON.parse(readFileSync(path.join(nativeBroker, "host-config.json"), "utf8"))).toEqual(
        { ...nativeConfig, cliCommand: current },
      );
      expect(
        JSON.parse(readFileSync(path.join(channel, "installed.json"), "utf8")).cliCommand,
      ).toEqual(current);
      expect(said(refreshedBy)).toContain(`Replaced the preview broker's files in ${nativeBroker}`);
      // While the coordinator still ran the pin's release, the pin held and the step said so.
      if (pinnedTo === "previous-release")
        expect(said("upgrade-host")).toContain(
          `Did not update the preview broker in ${nativeBroker}`,
        );
      // The reviewed record is not the installer's to edit, stale or not.
      expect(
        JSON.parse(readFileSync(paths.coordinatorConfig, "utf8")).previewBrokerDeployment,
      ).toEqual(pin);
      // The Dev container's broker is named, and nothing in its folder changed.
      expect(said("upgrade-host")).toContain(
        `The preview broker in ${devBroker} serves the legacy Dev container paseo-aubrey; not updated; it is retired with the Dev container.`,
      );
      expect(readFileSync(path.join(devBroker, "https_broker.py"), "utf8")).toBe("# 2026-11-23\n");
      expect(JSON.parse(readFileSync(path.join(devBroker, "host-config.json"), "utf8"))).toEqual(
        devConfig,
      );
      // The last line repeats every broker that is not confirmed on this release. The Dev
      // broker is no warning: nothing about it is wrong or to do.
      const last = said("upgrade-finish");
      expect(last).toContain("Preview broker warnings:");
      expect(last).toContain(nativeBroker);
      expect(last).not.toContain(devBroker);
      expect(last).not.toContain("Did not update the preview broker");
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
      "upgrade-check",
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

  test("upgrade-host refuses selecting a target release without session host support while the job plist exists", async () => {
    const { context, paths } = machine();
    const sessionHostPlist = path.join(
      context.home,
      "Library",
      "LaunchAgents",
      `local.vorteo.${ID}.session-host.plist`,
    );
    mkdirSync(path.dirname(sessionHostPlist), { recursive: true });
    writeFileSync(sessionHostPlist, "<plist/>");

    const { plan } = await upgradePlan(context);
    const { ok, failure } = await apply(context, plan);
    expect(ok).toBe(false);
    expect(failure.step).toBe("upgrade-host");
    expect(failure.message).toContain("Remove the session host job first");
    expect(describeInstalled(context.root).coordinator.revision).toBe(OLD);
    expect(realpathSync(paths.hostReleaseLink)).toBe(realpathSync(paths.release));
  });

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

  test.each(["upgrades", "source-upgrades"])(
    "a failed detached installer in %s still owns Host selection",
    async (folder) => {
      const { context, paths, state } = machine();
      const journal = path.join(paths.coordinatorState, folder, "journal.json");
      const record = {
        id: ID,
        status: "failed",
        release: "release-26.11.301",
        sourceCommit: OLD,
        private: { hostJobId: `installer-${ID}` },
        steps: [{ name: "host", status: "failed" }],
      };
      writeJson(journal, { version: 1, upgrades: [record] });
      utimesSync(journal, STALE, STALE);
      const { plan } = await upgradePlan(context);
      const refused = await apply(context, plan);
      expect(refused.failure.message).toMatch(/detached Host installer/);
      expect(state.restarts).toEqual([]);
      expect(describeInstalled(context.root).revision).toBe(OLD);
      expect(JSON.parse(readFileSync(journal, "utf8")).upgrades).toEqual([record]);
      writeJson(journal, { version: 1, upgrades: [{ ...record, hostInstallerSettled: true }] });
      expect((await apply(context, plan)).ok).toBe(true);
    },
  );

  test("a detached Host installer reserved after stale takeover review still fences the Host switch", async () => {
    const { context, paths, state } = machine();
    const file = upgradesJournal(paths);
    const legacy = path.join(
      paths.release,
      "packages/server/dist/server/server/execution-installation/release-upgrades.js",
    );
    mkdirSync(path.dirname(legacy), { recursive: true });
    writeFileSync(legacy, "// Legacy coordinator fixture");
    const record = {
      id: ID,
      release: "release-26.11.301",
      status: "running",
      steps: [{ name: "host", status: "running" }],
    };
    writeJson(file, { version: 1, upgrades: [record] });
    utimesSync(file, STALE, STALE);
    const { plan } = await upgradePlan(context);
    let failure;
    const ok = await applyUpgrade(plan, context, (event) => {
      if (event.step === "upgrade-check" && event.status === "done") {
        expect(
          JSON.parse(readFileSync(path.join(context.root, UPGRADE_JOURNAL), "utf8")).outputs
            .supersede,
        ).toContain(ID);
        writeJson(file, {
          version: 1,
          upgrades: [{ ...record, status: "failed", private: { hostJobId: `installer-${ID}` } }],
        });
      }
      if (event.status === "fail") failure = event;
    });
    expect(ok).toBe(false);
    expect(failure.message).toMatch(/detached Host installer/);
    expect(state.restarts).toEqual([]);
    expect(realpathSync(paths.hostReleaseLink)).toBe(realpathSync(paths.release));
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
    ["a lock still being written", () => undefined, /without releasing .*upgrade\.lock/],
  ])("an upgrade lock held by %s is not taken over", async (_name, pid, message) => {
    const { context } = machine();
    const { plan } = await upgradePlan(context);
    const lock = path.join(context.root, "state", "upgrade.lock");
    mkdirSync(path.dirname(lock), { recursive: true });
    writeFileSync(lock, pid() ? JSON.stringify({ pid: pid() }) : "");
    await expect(applyUpgrade(plan, context, () => {})).rejects.toThrow(message);
    expect(existsSync(lock)).toBe(true);
  });

  const labJob = "10000000-0000-4000-8000-000000000001";
  const labDocument = {
    version: 1,
    updates: [{ id: labJob, status: "running", steps: [{ name: "build", status: "running" }] }],
  };

  test("a settings-only apply leaves a stalled Lab update untouched", async () => {
    const { context, paths, state } = machine({
      health: () => new Error("Coordinator is down"),
      pgrep: () => Object.assign(new Error("No matching process"), { code: 1 }),
    });
    const { plan } = await upgradePlan(context, {
      settingsOnly: true,
      settings: { name: "Studio" },
    });
    const file = path.join(paths.coordinatorState, "lab-updates", "journal.json");
    writeJson(file, labDocument);
    const changed = new Date(context.now().getTime() - 11 * 60_000);
    utimesSync(file, changed, changed);

    expect((await apply(context, plan)).ok).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(labDocument);
    expect(state.restarts).toEqual([]);
  });

  test("settings that restart the coordinator refuse an active Lab before creating an installer journal", async () => {
    const { context, paths, state } = machine();
    const { plan } = await upgradePlan(context, {
      revision: OLD,
      settingsOnly: true,
      settings: { updateMode: "automatic" },
    });
    expect(plan.steps).toContain("upgrade-coordinator");
    const file = path.join(paths.coordinatorState, "lab-updates", "journal.json");
    writeJson(file, labDocument);
    await expect(applyUpgrade(plan, context, () => {})).rejects.toThrow(/Lab update.*in progress/i);
    expect(existsSync(path.join(context.root, UPGRADE_JOURNAL))).toBe(false);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(labDocument);
    expect(state.restarts).toEqual([]);
  });

  test.each([true, false])(
    "the installer preserves an unfinished journal when the requested upgrade mode is %s",
    async (upgrade) => {
      const { context, state } = machine();
      const { plan: full } = await upgradePlan(context);
      const settings = {
        ...full,
        upgrade: false,
        steps: ["upgrade-settings", "upgrade-finish"],
        settings: { name: "Studio" },
      };
      const previous = {
        version: 1,
        installationId: ID,
        plan: upgrade ? settings : full,
        steps: {},
        outputs: {},
      };
      const file = path.join(context.root, UPGRADE_JOURNAL);
      writeJson(file, previous);
      await expect(applyUpgrade(upgrade ? full : settings, context, () => {})).rejects.toThrow(
        /unfinished .* different mode/,
      );
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(previous);
      expect(state.restarts).toEqual([]);
    },
  );

  test("a verified full upgrade closes an unfinished follow to the older release", async () => {
    const { context, paths } = machine();
    const { plan } = await upgradePlan(context);
    const file = path.join(context.root, "state", "coordinator-follow.json");
    writeJson(file, {
      version: 1,
      installationId: ID,
      plan: { release: paths.release },
      steps: { "follow-check": { status: "done" } },
    });
    expect((await apply(context, plan)).ok).toBe(true);
    const journal = JSON.parse(readFileSync(file, "utf8"));
    expect(journal).toMatchObject({ completedAt: context.now().toISOString(), supersededBy: NEW });
    expect(realpathSync(paths.hostReleaseLink)).toBe(realpathSync(paths.coordinatorReleaseLink));
    expect(await readLabInstallerConflict(context.root)).toBeNull();
  });

  test.each(["active Lab update", "external release selection"])(
    "installer recovery leaves the current Host release in place after an %s",
    async (interruption) => {
      const { context, paths } = machine();
      const { plan } = await upgradePlan(context);
      const external = release(path.join(paths.host, "releases", "external"), {
        revision: "c".repeat(40),
        version: "26.11.400",
      });
      const connect = context.upgradeModules.connectInstallationDaemon;
      context.upgradeModules.connectInstallationDaemon = async (config, target) => {
        if (
          target !== "host" ||
          realpathSync(paths.hostReleaseLink) === realpathSync(paths.release)
        )
          return connect(config, target);
        if (interruption === "active Lab update") {
          writeJson(path.join(paths.coordinatorState, "lab-updates", "journal.json"), labDocument);
        } else {
          pointLink(paths.hostReleaseLink, external);
        }
        throw new Error("The Host did not become ready");
      };

      const { ok, failure } = await apply(context, plan);
      expect(ok).toBe(false);
      expect(failure.step).toBe("upgrade-host");
      expect(realpathSync(paths.hostReleaseLink)).toBe(
        realpathSync(interruption === "active Lab update" ? plan.release : external),
      );
      expect(realpathSync(paths.coordinatorReleaseLink)).toBe(realpathSync(paths.release));
    },
  );

  test("the full installer leaves an active Lab job and both release links in place", async () => {
    const { context, paths, state } = machine();
    const { plan } = await upgradePlan(context);
    const file = path.join(paths.coordinatorState, "lab-updates", "journal.json");
    writeJson(file, labDocument);

    await expect(applyUpgrade(plan, context, () => {})).rejects.toThrow(/Lab update.*in progress/i);
    expect(realpathSync(paths.hostReleaseLink)).toBe(realpathSync(paths.release));
    expect(realpathSync(paths.coordinatorReleaseLink)).toBe(realpathSync(paths.release));
    expect(state.restarts).toEqual([]);
    expect(existsSync(path.join(context.root, UPGRADE_JOURNAL))).toBe(false);
  });

  test.each(["before Host", "before coordinator"])(
    "a Lab job admitted %s stops the next installer switch",
    async (phase) => {
      const { context, paths, state } = machine();
      const { plan } = await upgradePlan(context);
      const addLabJob = () =>
        writeJson(path.join(paths.coordinatorState, "lab-updates", "journal.json"), labDocument);
      if (phase === "before Host") {
        context.upgradeModules.snapshots.createInstallationSnapshots = () => ({
          take: async () => {
            addLabJob();
            return { id: "20261104T000001Z" };
          },
          prune: () => {},
        });
      } else {
        const connect = context.upgradeModules.connectInstallationDaemon;
        context.upgradeModules.connectInstallationDaemon = async (...args) => {
          addLabJob();
          return connect(...args);
        };
      }

      const { ok, failure } = await apply(context, plan);
      expect(ok).toBe(false);
      expect(failure.step).toBe(phase === "before Host" ? "upgrade-host" : "upgrade-coordinator");
      expect(realpathSync(paths.coordinatorReleaseLink)).toBe(realpathSync(paths.release));
      expect(state.restarts).toHaveLength(phase === "before Host" ? 0 : 1);
    },
  );

  test.each([
    { name: "stalled", ageMinutes: 11, recover: true },
    { name: "young", ageMinutes: 1, recover: false },
    { name: "old with an active build", ageMinutes: 11, recover: false, building: true },
  ])(
    "the installer recovers only a stalled Lab update ($name)",
    async ({ ageMinutes, recover, building }) => {
      const { context, paths, state } = machine({
        health: (machineState) =>
          machineState.pid === 100 ? new Error("Coordinator is down") : undefined,
        pgrep: () => Object.assign(new Error("No matching process"), { code: 1 }),
      });
      const { plan } = await upgradePlan(context);
      const directory = path.join(paths.coordinatorState, "lab-updates");
      const file = path.join(directory, "journal.json");
      writeJson(file, labDocument);
      const changed = new Date(context.now().getTime() - ageMinutes * 60_000);
      utimesSync(file, changed, changed);
      if (building) {
        mkdirSync(path.join(directory, labJob));
        writeFileSync(path.join(directory, labJob, "build.pid"), String(process.pid));
      }

      if (recover) {
        const restartFile = path.join(paths.coordinatorState, "restart-jobs.json");
        const hold = {
          revision: "20000000-0000-4000-8000-000000000000",
          target: "host",
          requestedBy: "owner",
          requester: "Lab self-update",
          createdAt: context.now().toISOString(),
          expiresAt: new Date(context.now().getTime() + 60 * 60_000).toISOString(),
          status: "approved",
          detail: "Waiting for owner-approved restart",
          whenIdle: true,
          finishCurrentTurns: true,
          holdReleased: false,
        };
        const hostRestartId = "20000000-0000-4000-8000-000000000001";
        const recoveryId = "20000000-0000-4000-8000-000000000002";
        const unrelatedId = "20000000-0000-4000-8000-000000000003";
        writeJson(file, {
          ...labDocument,
          updates: [
            {
              ...labDocument.updates[0],
              hostRestartId,
              private: { rollbackRestartId: recoveryId },
            },
          ],
        });
        utimesSync(file, changed, changed);
        writeJson(restartFile, [
          { ...hold, id: hostRestartId, reason: `Lab self-update (${labJob}): restart Host` },
          { ...hold, id: recoveryId, reason: `Lab self-update rollback (${labJob}): restore Host` },
          {
            ...hold,
            id: unrelatedId,
            requester: "Owner",
            reason: "Other work",
            status: "pending",
            finishCurrentTurns: false,
          },
        ]);
        const { ok, events } = await apply(context, plan);
        expect(ok).toBe(true);
        expect(events).toContainEqual(
          expect.objectContaining({
            status: "note",
            message: expect.stringContaining(`Ended Lab update ${labJob}`),
          }),
        );
        expect(JSON.parse(readFileSync(file, "utf8")).updates[0]).toMatchObject({
          status: "failed",
          finishedAt: context.now().toISOString(),
        });
        expect(realpathSync(paths.hostReleaseLink)).toBe(
          realpathSync(paths.coordinatorReleaseLink),
        );
        expect(
          JSON.parse(readFileSync(paths.journal, "utf8")).outputs.upgrades.at(-1),
        ).toMatchObject({
          endedLab: labJob,
          completedAt: context.now().toISOString(),
        });
        const read = () => JSON.parse(readFileSync(restartFile, "utf8"));
        expect(read().map(({ id, status }) => [id, status])).toEqual([
          [hostRestartId, "rejected"],
          [recoveryId, "rejected"],
          [unrelatedId, "pending"],
        ]);
        const held = [];
        const restarted = [];
        const reopened = new InstallationRestarts(
          { read, write: (jobs) => writeJson(restartFile, jobs) },
          {
            releaseCurrentTurns: async (_target, id) => held.push(id),
            restart: async (id) => restarted.push(id),
            restartWhenIdle: async (id) => restarted.push(id),
          },
        );
        await reopened.drain();
        expect(held).toEqual([hostRestartId, recoveryId]);
        expect(restarted).toEqual([]);
      } else {
        await expect(applyUpgrade(plan, context, () => {})).rejects.toThrow(
          /Lab update.*in progress/i,
        );
        expect(JSON.parse(readFileSync(file, "utf8")).updates[0].status).toBe("running");
        expect(state.restarts).toEqual([]);
        expect(existsSync(path.join(context.root, UPGRADE_JOURNAL))).toBe(false);
      }
    },
  );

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
  // The restart job the upgrade created for its Host step, holding new messages while it runs.
  const OWN_JOB = {
    id: "0b0e7a52-6c1f-4d0a-9a43-1f2e3d4c5b6a",
    revision: "j1",
    target: "host",
    status: "running",
    finishCurrentTurns: true,
  };
  const OWNING = { ...HUNG, private: { hostJobId: OWN_JOB.id } };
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
    // Its own Host job does not lift the 10-minute rule.
    [
      "refuses an upgrade whose record just changed",
      "upgrades",
      { upgrades: [OWNING] },
      { restartJob: OWN_JOB, refusal: /changed in the last 10 minutes/ },
      false,
    ],
    [
      "refuses an upgrade whose Host build still runs",
      "upgrades",
      { upgrades: [HUNG] },
      { stale: true, pgrep: hostBuild },
      false,
    ],
    [
      "refuses while a Host restart that is not the upgrade's own waits for idle agents",
      "upgrades",
      { upgrades: [OWNING] },
      {
        stale: true,
        restartJob: { id: "r", target: "host", status: "approved", whenIdle: true },
        refusal: /would interrupt other work\. A host job is approved to run once agents are idle/,
      },
      false,
    ],
    [
      "refuses a Lab update that is restarting the Host",
      "lab-updates",
      labUpdate("running", "succeeded", "running"),
      { stale: true },
      false,
    ],
    // The operator's override, for a restart requested while trying to get out of the upgrade.
    [
      "told to end Host jobs ends a hung upgrade and another Host restart",
      "upgrades",
      { upgrades: [OWNING] },
      {
        stale: true,
        restartJob: { id: "r", target: "host", status: "running" },
        options: { endHostJobs: true },
      },
      true,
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
  ])(
    "a cancel %s",
    async (_name, folder, journal, { stale, pgrep, restartJob, refusal, options }, ends) => {
      const { context, state, paths } = machine(pgrep ? { pgrep } : {});
      const file = path.join(paths.coordinatorState, folder, "journal.json");
      writeJson(file, { version: 1, ...journal });
      if (stale) utimesSync(file, STALE, STALE);
      if (restartJob)
        writeJson(path.join(paths.coordinatorState, "restart-jobs.json"), [restartJob]);
      const prepared = readFileSync(file, "utf8");
      const outcome = await cancel(context, { by: "an agent", ...options });
      expect(outcome.ok).toBe(ends);
      if (refusal) expect(outcome.error.message).toMatch(refusal);
      if (!ends) {
        expect(readFileSync(file, "utf8")).toBe(prepared);
        expect(coordinatorStarts(context)).toBe(0);
        return;
      }
      const stored = JSON.parse(readFileSync(file, "utf8"));
      const [record] = stored.upgrades ?? stored.updates;
      expect(record.status).toBe("cancelled");
      expect(record.steps.every((step) => ["succeeded", "skipped"].includes(step.status))).toBe(
        true,
      );
      // The Lab update journal's schema wants an end time on a finished update.
      expect(Boolean(record.finishedAt)).toBe(folder === "lab-updates");
      expect(state.pid).toBe(101);
      if (options?.endHostJobs) {
        const jobs = path.join(paths.coordinatorState, "restart-jobs.json");
        expect(JSON.parse(readFileSync(jobs, "utf8"))[0].status).toBe("failed");
      }
    },
  );

  test("a cancel ends a stuck upgrade together with its own Host job", async () => {
    const { context, paths } = machine();
    writeJson(upgradesJournal(paths), { version: 1, upgrades: [OWNING] });
    utimesSync(upgradesJournal(paths), STALE, STALE);
    const jobsFile = path.join(paths.coordinatorState, "restart-jobs.json");
    const other = { id: "done", target: "host", status: "succeeded" };
    writeJson(jobsFile, [other, OWN_JOB]);

    const checked = await cancel(context, { checkOnly: true });
    expect(checked.result.requests).toMatchObject([{ cancellable: true, hostJob: OWN_JOB.id }]);
    expect(checked.result.conflict).toBeUndefined();

    expect((await cancel(context, { by: "the owner" })).ok).toBe(true);
    expect(upgradeRecords(paths)[0].status).toBe("cancelled");
    const [kept, ended] = JSON.parse(readFileSync(jobsFile, "utf8"));
    expect(kept).toEqual(other);
    // Failed like an interrupted restart, with the hold fields the coordinator releases by.
    expect(ended).toMatchObject({ id: OWN_JOB.id, status: "failed", finishCurrentTurns: true });
    expect(ended.detail).toContain("the owner");
    expect(coordinatorStarts(context)).toBe(1);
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

  /**
   * An installation as adoption leaves one that kept Host source updates, on launchd as it
   * behaves: the Host runs through the source updates' own link, outside the installer's
   * releases folder, its launcher accepts only releases inside their root and names no
   * installation client, and the interface is served from their folder.
   */
  function sourceUpdateMachine(options = {}) {
    const box = machine({ launchd: true, ...options });
    const { context, paths, state } = box;
    const releaseRoot = path.join(paths.host, "managed");
    const oldLink = path.join(releaseRoot, "current");
    const newLink = paths.hostReleaseLink;
    mkdirSync(releaseRoot, { recursive: true });
    rmSync(newLink);
    symlinkSync(paths.release, oldLink);
    const journal = JSON.parse(readFileSync(paths.journal, "utf8"));
    journal.plan.paths.hostReleaseLink = oldLink;
    writeJson(paths.journal, journal);
    const base = JSON.parse(readFileSync(paths.coordinatorConfig, "utf8"));
    const config = {
      ...base,
      deployment: { ...base.deployment, hostReleaseLink: oldLink },
      sourceUpdates: {
        currentReleaseLink: oldLink,
        releaseRoot,
        webDirectory: path.join(paths.host, "web"),
      },
      host: {
        startupValidation: { entrypoint: path.join(oldLink, SUPERVISOR_ENTRYPOINT) },
        launcherUpdate: { candidate: "/candidate.plist" },
      },
      webDistDir: path.join(paths.host, "web"),
      hostAgentTokenHash: createHash("sha256").update("host-token").digest("hex"),
    };
    writeJson(paths.coordinatorConfig, config);
    const agents = path.join(context.home, "Library", "LaunchAgents");
    mkdirSync(agents, { recursive: true });
    const services = {
      host: {
        label: `local.vorteo.${ID}.host`,
        argv: ["/opt/node/bin/node", path.join(oldLink, SUPERVISOR_ENTRYPOINT)],
        env: {
          PASEO_HOME: paths.hostHome,
          PASEO_MANAGED_RELEASE_LINK: oldLink,
          PASEO_MANAGED_RELEASE_ROOT: releaseRoot,
        },
      },
      coordinator: {
        label: `local.vorteo.${ID}.installation`,
        argv: [
          "/opt/node/bin/node",
          path.join(paths.coordinatorReleaseLink, COORDINATOR_ENTRYPOINT),
          paths.coordinatorConfig,
        ],
        env: {},
      },
    };
    const files = {};
    for (const [role, { label, argv, env }] of Object.entries(services)) {
      files[role] = path.join(agents, `${label}.plist`);
      writeFileSync(files[role], renderLaunchAgent(label, argv, env, "/tmp/log"));
      state.loaded.set(label, {
        file: files[role],
        definition: parsePlist(readFileSync(files[role], "utf8")),
      });
    }
    // The target release's reader must accept the converted file before anything stops.
    context.configReader = (file) => JSON.parse(readFileSync(file, "utf8"));
    const original = {
      config: readFileSync(paths.coordinatorConfig, "utf8"),
      host: readFileSync(files.host, "utf8"),
    };
    /** True when the installation is byte for byte, link for link and job for job as it began. */
    const asBefore = () =>
      readFileSync(paths.coordinatorConfig, "utf8") === original.config &&
      readFileSync(files.host, "utf8") === original.host &&
      !existsSync(newLink) &&
      realpathSync(oldLink) === realpathSync(paths.release) &&
      realpathSync(paths.coordinatorReleaseLink) === realpathSync(paths.release) &&
      state.loaded.get(services.host.label)?.definition.ProgramArguments[1] ===
        services.host.argv[1] &&
      state.loaded.has(services.coordinator.label);
    /** True when both services run the new release on the standard layout. */
    const converted = () => {
      if (!existsSync(newLink)) return false;
      const next = realpathSync(path.join(paths.host, "releases", NEW));
      const written = JSON.parse(readFileSync(paths.coordinatorConfig, "utf8"));
      const job = state.loaded.get(services.host.label)?.definition;
      return (
        realpathSync(newLink) === next &&
        realpathSync(paths.coordinatorReleaseLink) === next &&
        written.sourceUpdates === undefined &&
        written.deployment.hostReleaseLink === newLink &&
        job?.ProgramArguments[1] === path.join(newLink, SUPERVISOR_ENTRYPOINT) &&
        !("PASEO_MANAGED_RELEASE_LINK" in job.EnvironmentVariables) &&
        state.loaded.has(services.coordinator.label)
      );
    };
    /** Stands for `kill -9` as the installer is about to run one launchctl command. */
    const killAt = (verb, role) => {
      let reached;
      const stopped = new Promise((resolve) => (reached = resolve));
      state.intercept = (command, label) => {
        if (command !== verb || label !== services[role].label) return null;
        state.intercept = undefined;
        reached();
        return new Promise(() => {});
      };
      return async (plan) => {
        void applyUpgrade(plan, context, () => {});
        await stopped;
        // A killed installer leaves its lock, which the owner removes as the installer says.
        rmSync(path.join(context.root, "state", "upgrade.lock"));
      };
    };
    return { ...box, oldLink, newLink, files, services, original, asBefore, converted, killAt };
  }

  test("an installation with Host source updates is converted to the standard layout", async () => {
    const box = sourceUpdateMachine();
    const { context, paths, state, oldLink, newLink, files, original } = box;
    let hostStarts = false;
    const connect = context.upgradeModules.connectInstallationDaemon;
    context.upgradeModules.connectInstallationDaemon = async (settings, target) => {
      if (target === "host" && !hostStarts && existsSync(newLink))
        throw new Error("The Host did not become ready");
      return connect(settings, target);
    };
    // The plan-only report reads everything, names what the installer would do and no secret.
    const report = (
      await describeUpgradeInspection(context, {
        source: path.join(context.root, "source"),
        revision: NEW,
        release: "release-26.11.302",
      })
    ).join("\n");
    expect(report).toContain("PASEO_MANAGED_RELEASE_LINK=");
    expect(report).toContain("The installer would:");
    expect(report).not.toMatch(/host-token|[0-9a-f]{64}/);
    expect(box.asBefore()).toBe(true);
    const { plan } = await upgradePlan(context);
    expect(plan.steps).toContain("upgrade-convert");
    expect(plan.steps).not.toContain("upgrade-host");

    // A Host that does not become ready: everything is as it was, and both services run.
    const failed = await apply(context, plan);
    expect(failed.failure.step).toBe("upgrade-convert");
    expect(box.asBefore()).toBe(true);

    hostStarts = true;
    const { ok, failure } = await apply(context, plan);
    expect(failure).toBeUndefined();
    expect(ok).toBe(true);
    expect(box.converted()).toBe(true);
    const written = JSON.parse(readFileSync(paths.coordinatorConfig, "utf8"));
    expect(written.webDistDir).toBe(path.join(paths.coordinatorReleaseLink, WEB_DIST));
    expect(written.host).toEqual({
      startupValidation: { entrypoint: path.join(newLink, SUPERVISOR_ENTRYPOINT) },
    });
    // The standard link sits beside the releases the installer builds; the old one stays.
    expect(existsSync(path.join(path.dirname(written.deployment.hostReleaseLink), NEW))).toBe(true);
    expect(realpathSync(oldLink)).toBe(realpathSync(paths.release));
    // The installer's own record follows, so later runs and the command read the new link.
    expect(JSON.parse(readFileSync(paths.journal, "utf8")).plan.paths.hostReleaseLink).toBe(
      newLink,
    );
    expect(describeInstalled(context.root).revision).toBe(NEW);
    // The launcher names the installation client it lacked, and keeps what it had.
    expect(state.loaded.get(box.services.host.label).definition.EnvironmentVariables).toEqual({
      PASEO_HOME: paths.hostHome,
      VORTEO_INSTALLATION_CLIENT_CONFIG: path.join(paths.host, "host-agent.json"),
    });
    // Each attempt kept what it replaced, the second as well as the first.
    const kept = path.join(paths.state, "conversion");
    for (const attempt of ["attempt-1-", "attempt-2-"]) {
      const folder = path.join(kept, `${attempt}20261030T120000000Z`);
      expect(readFileSync(path.join(folder, "coordinator.json"), "utf8")).toBe(original.config);
      expect(readFileSync(path.join(folder, path.basename(files.host)), "utf8")).toBe(
        original.host,
      );
    }
  });

  test.each([
    ["after the Host is booted out", "bootstrap", "host"],
    ["after the configuration is written", "bootstrap", "coordinator"],
  ])(
    "a conversion killed %s is taken back and finished by one rerun",
    async (_when, verb, role) => {
      const box = sourceUpdateMachine();
      const { context } = box;
      const { plan } = await upgradePlan(context);
      await box.killAt(verb, role)(plan);
      expect(box.asBefore()).toBe(false);
      expect(box.converted()).toBe(false);

      // The plan of the rerun is made from the half-converted installation.
      const again = await upgradePlan(context);
      expect(again.plan.conversion.recovers).toBe(true);
      let restored;
      const events = [];
      const ok = await applyUpgrade(again.plan, context, (event) => {
        events.push(event);
        // The previous layout is whole again before the conversion starts over.
        if (event.step) restored ??= box.asBefore();
      });
      expect(events.find((event) => event.status === "fail")).toBeUndefined();
      expect(ok).toBe(true);
      expect(restored).toBe(true);
      expect(box.converted()).toBe(true);
    },
  );

  test("a coordinator that fails on a configuration saved again goes back with that change", async () => {
    const box = sourceUpdateMachine({ coordinatorStarts: false });
    const { context, paths, state } = box;
    // The new coordinator saves a settings change, then never becomes ready.
    state.coordinatorStarted = () => {
      const saved = JSON.parse(readFileSync(paths.coordinatorConfig, "utf8"));
      if (!saved.sourceUpdates)
        writeJson(paths.coordinatorConfig, {
          ...saved,
          recoveryOrigin: "https://recovery.example",
        });
    };
    const { plan } = await upgradePlan(context);
    const { failure } = await apply(context, plan);
    expect(failure.step).toBe("upgrade-convert");
    const restored = JSON.parse(readFileSync(paths.coordinatorConfig, "utf8"));
    const before = JSON.parse(box.original.config);
    // The previous layout with the saved change, and the saved file named for the owner.
    expect(restored).toEqual({ ...before, recoveryOrigin: "https://recovery.example" });
    const kept = /the file as it was saved is (\S+)\./.exec(failure.message)[1];
    expect(JSON.parse(readFileSync(kept, "utf8")).sourceUpdates).toBeUndefined();
    writeJson(paths.coordinatorConfig, before);
    expect(box.asBefore()).toBe(true);
  });

  test("a Host that never answers after a restore still leaves the coordinator loaded", async () => {
    const box = sourceUpdateMachine();
    const { context, state, services } = box;
    const connect = context.upgradeModules.connectInstallationDaemon;
    context.upgradeModules.connectInstallationDaemon = async (settings, target) => {
      if (target === "host") throw new Error("The Host did not become ready");
      return connect(settings, target);
    };
    const { plan } = await upgradePlan(context);
    const { failure } = await apply(context, plan);
    expect(failure.step).toBe("upgrade-convert");
    // The files and links are back, and both jobs are loaded although the Host is unhealthy.
    expect(box.asBefore()).toBe(true);
    expect(state.loaded.has(services.host.label)).toBe(true);
    expect(state.loaded.has(services.coordinator.label)).toBe(true);
    expect(failure.message).toMatch(/the Host daemon does not answer/);
  });

  test("a conversion journal the installation has moved on from is set aside, not undone", async () => {
    const box = sourceUpdateMachine();
    const { context, paths, state, services, files, newLink } = box;
    const { plan } = await upgradePlan(context);
    await box.killAt("bootstrap", "coordinator")(plan);
    // The coordinator came up after all, and an upgrade from the interface moved both links on.
    state.loaded.set(services.coordinator.label, {
      file: files.coordinator,
      definition: parsePlist(readFileSync(files.coordinator, "utf8")),
    });
    const later = release(path.join(paths.host, "releases", "c".repeat(40)), {
      revision: "c".repeat(40),
      version: "26.11.301",
    });
    pointLink(newLink, later);
    pointLink(paths.coordinatorReleaseLink, later);
    const converted = readFileSync(paths.coordinatorConfig, "utf8");

    const events = [];
    await applyUpgrade((await upgradePlan(context)).plan, context, (event) => events.push(event));
    // Nothing that run recorded was put back, and its journal is kept under another name.
    expect(events.find((event) => /Nothing was put back/.test(event.message ?? ""))).toBeDefined();
    expect(readFileSync(paths.coordinatorConfig, "utf8")).toBe(converted);
    expect(existsSync(newLink)).toBe(true);
    expect(realpathSync(paths.coordinatorReleaseLink)).not.toBe(realpathSync(paths.release));
    const kept = readdirSync(path.join(context.root, "state"));
    expect(kept.some((name) => name.startsWith("conversion-abandoned-"))).toBe(true);
    expect(kept).not.toContain("conversion.json");
  });

  test("a lock left by an installer that no longer runs is taken over", async () => {
    const { context } = machine();
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    writeJson(path.join(context.root, "state", "upgrade.lock"), {
      pid: gone,
      startedAt: "Mon Jan  1 00:00:00 2024",
    });
    const { plan } = await upgradePlan(context);
    expect((await apply(context, plan)).ok).toBe(true);
  });

  /**
   * The installation `--plan-only` reported on the machine this conversion was written for: a
   * Host adopted in place, so its root is its own host folder. The Host and the coordinator both
   * run one reviewed source update build, the Host through `<root>/current` and the coordinator
   * through `releases/coordinator-current`; the interface is served from another, commit-named
   * release folder; release seals are on in both launchers and the configuration; the Host
   * launcher selects managed releases and already names its installation client; node comes
   * from a version manager; and the session host job is installed with durable sessions on.
   */
  function reportedMachine(options = {}) {
    const box = machine({ launchd: true, adoptHost: true, ...options });
    const { context, paths, state } = box;
    const root = context.root;
    const node = path.join(context.home, ".nvm/versions/node/v24.14.1/bin/node");
    const releaseRoot = path.join(root, "releases", "reviewed-updates");
    const build = release(path.join(releaseRoot, "5d0c7a1e", "build-PO6Fsy"), {
      revision: OLD,
      version: "26.11.103",
      marker: "receipt",
    });
    const oldLink = path.join(root, "current");
    const newLink = paths.hostReleaseLink;
    const web = path.join(root, "releases", OLD, WEB_DIST);
    mkdirSync(web, { recursive: true });
    writeFileSync(path.join(web, "index.html"), "");
    rmSync(newLink);
    symlinkSync(build, oldLink);
    pointLink(paths.coordinatorReleaseLink, build);
    const journal = JSON.parse(readFileSync(paths.journal, "utf8"));
    journal.plan.paths.hostReleaseLink = oldLink;
    // Docker is recorded, the Dev deployment folder is not: the installer never made this Dev.
    journal.plan.executables.docker = "/usr/local/bin/docker";
    writeJson(paths.journal, journal);
    // The Dev is in the configuration and its lifecycle record is active.
    writeJson(path.join(paths.coordinatorState, "dev-environment.json"), { revision: "active" });
    state.effectiveModule =
      'exports.effectiveInstallationConfig = config => ({config, record: {revision: "active"}});';
    mkdirSync(path.dirname(path.join(build, effectiveConfigModule)), { recursive: true });
    writeFileSync(path.join(build, effectiveConfigModule), state.effectiveModule);
    const base = JSON.parse(readFileSync(paths.coordinatorConfig, "utf8"));
    writeJson(paths.coordinatorConfig, {
      ...base,
      public: {
        ...base.public,
        environments: [
          { kind: "host", serverId: "host" },
          { kind: "container", serverId: "dev" },
        ],
      },
      container: {},
      deployment: { ...base.deployment, hostReleaseLink: oldLink },
      sourceUpdates: {
        currentReleaseLink: oldLink,
        releaseRoot,
        webDirectory: web,
        toolingDirectory: path.join(releaseRoot, "tooling", "scripts"),
      },
      host: {
        startupValidation: { node, entrypoint: path.join(oldLink, SUPERVISOR_ENTRYPOINT) },
        launcherUpdate: { candidate: path.join(root, "host-launcher.plist") },
      },
      releaseSeals: "enabled",
      webDistDir: web,
      hostAgentTokenHash: createHash("sha256").update("host-token").digest("hex"),
    });
    const common = { HOME: context.home, PATH: "/usr/bin:/bin" };
    const services = {
      host: {
        label: `local.vorteo.${ID}.host`,
        argv: [node, path.join(oldLink, SUPERVISOR_ENTRYPOINT)],
        env: {
          VORTEO_INSTALLATION_CLIENT_CONFIG: path.join(root, "host-agent.json"),
          HOME: common.HOME,
          VORTEO_RELEASE_SEALS: "enabled",
          PASEO_MANAGED_RELEASE_ROOT: releaseRoot,
          PASEO_HOME: paths.hostHome,
          PASEO_MANAGED_RELEASE_LINK: oldLink,
          PATH: common.PATH,
        },
      },
      coordinator: {
        label: `local.vorteo.${ID}.installation`,
        argv: [
          node,
          path.join(paths.coordinatorReleaseLink, COORDINATOR_ENTRYPOINT),
          paths.coordinatorConfig,
        ],
        env: { PASEO_HOME: paths.hostHome, ...common, VORTEO_RELEASE_SEALS: "enabled" },
      },
      sessionHost: {
        label: `local.vorteo.${ID}.session-host`,
        argv: [node, path.join(oldLink, "packages/server/dist/scripts/session-host.js")],
        env: { PASEO_HOME: paths.hostHome },
      },
    };
    const agents = path.join(context.home, "Library", "LaunchAgents");
    mkdirSync(agents, { recursive: true });
    const files = { setting: path.join(paths.hostHome, "durable-sessions.json") };
    writeJson(files.setting, { enabled: true });
    // What a session host leaves in the Host home: its lock among them.
    files.lock = path.join(paths.hostHome, "session-host", "host.lock");
    writeJson(files.lock, { pid: 4242 });
    for (const [role, { label, argv, env }] of Object.entries(services)) {
      files[role] = path.join(agents, `${label}.plist`);
      writeFileSync(files[role], renderLaunchAgent(label, argv, env, "/tmp/log"));
      state.loaded.set(label, {
        file: files[role],
        definition: parsePlist(readFileSync(files[role], "utf8")),
      });
    }
    files.config = paths.coordinatorConfig;
    context.configReader = (file) => JSON.parse(readFileSync(file, "utf8"));
    const original = Object.fromEntries(
      Object.entries(files).map(([name, file]) => [name, readFileSync(file, "utf8")]),
    );
    const loadedArgs = (role) =>
      state.loaded.get(services[role].label)?.definition.ProgramArguments;
    /** Both plists, the configuration, the session host job and its setting, byte for byte. */
    const asBefore = () =>
      Object.entries(files).every(
        ([name, file]) => existsSync(file) && readFileSync(file, "utf8") === original[name],
      ) &&
      !existsSync(newLink) &&
      realpathSync(oldLink) === realpathSync(build) &&
      realpathSync(paths.coordinatorReleaseLink) === realpathSync(build) &&
      ["host", "coordinator", "sessionHost"].every(
        (role) => JSON.stringify(loadedArgs(role)) === JSON.stringify(services[role].argv),
      );
    const converted = () => {
      if (!existsSync(newLink)) return false;
      const next = realpathSync(path.join(root, "releases", NEW));
      const written = JSON.parse(readFileSync(paths.coordinatorConfig, "utf8"));
      const job = (role) => state.loaded.get(services[role].label)?.definition;
      return (
        realpathSync(newLink) === next &&
        realpathSync(paths.coordinatorReleaseLink) === next &&
        !("sourceUpdates" in written || "releaseSeals" in written) &&
        !("launcherUpdate" in written.host) &&
        written.deployment.hostReleaseLink === newLink &&
        written.webDistDir === path.join(paths.coordinatorReleaseLink, WEB_DIST) &&
        JSON.stringify(job("host")?.ProgramArguments) ===
          JSON.stringify([node, path.join(newLink, SUPERVISOR_ENTRYPOINT)]) &&
        JSON.stringify(Object.keys(job("host").EnvironmentVariables).sort()) ===
          JSON.stringify(["HOME", "PASEO_HOME", "PATH", "VORTEO_INSTALLATION_CLIENT_CONFIG"]) &&
        JSON.stringify(Object.keys(job("coordinator")?.EnvironmentVariables ?? {}).sort()) ===
          JSON.stringify(["HOME", "PASEO_HOME", "PATH"]) &&
        !state.loaded.has(services.sessionHost.label) &&
        !existsSync(files.sessionHost) &&
        !existsSync(files.setting) &&
        !existsSync(path.dirname(files.lock)) &&
        realpathSync(oldLink) === realpathSync(build)
      );
    };
    const killAt = (verb, role) => {
      let reached;
      const stopped = new Promise((resolve) => (reached = resolve));
      state.intercept = (command, label) => {
        if (command !== verb || label !== services[role].label) return null;
        state.intercept = undefined;
        reached();
        return new Promise(() => {});
      };
      return async (plan) => {
        void applyUpgrade(plan, context, () => {});
        await stopped;
        rmSync(path.join(context.root, "state", "upgrade.lock"));
      };
    };
    return { ...box, newLink, services, files, asBefore, converted, killAt };
  }

  test("the reported installation converts, and each failed switch restores it exactly", async () => {
    const box = reportedMachine();
    const { context, state, newLink } = box;
    const report = (
      await describeUpgradeInspection(context, {
        source: path.join(context.root, "source"),
        revision: NEW,
        release: "release-26.11.302",
      })
    ).join("\n");
    expect(report).not.toContain("would refuse");
    for (const step of [
      "Move the Host to the standard link",
      "Remove the managed launcher settings",
      "Turn release seals off",
      "Remove the session host job (running agent sessions end)",
    ])
      expect(report).toContain(step);
    // Its Dev is not the installer's: the plan says so, has no Dev step, and status lists it.
    expect(report).toContain("Dev is not an installer-made deployment");
    const planned = (await upgradePlan(context)).plan;
    expect(planned.steps.filter((step) => /dev|guest/.test(step))).toEqual([]);
    expect((await installationStatus(context)).environments).toContainEqual(
      expect.objectContaining({ kind: "container", unmanaged: true }),
    );

    let hostStarts = false;
    const connect = context.upgradeModules.connectInstallationDaemon;
    context.upgradeModules.connectInstallationDaemon = async (settings, target) => {
      if (target === "host" && !hostStarts && existsSync(newLink))
        throw new Error("The Host did not become ready");
      return connect(settings, target);
    };
    const { plan } = await upgradePlan(context);
    expect((await apply(context, plan)).failure.step).toBe("upgrade-convert");
    expect(box.asBefore()).toBe(true);

    hostStarts = true;
    state.coordinatorStarts = false;
    expect((await apply(context, plan)).failure.step).toBe("upgrade-convert");
    expect(box.asBefore()).toBe(true);

    state.coordinatorStarts = true;
    const { ok, failure } = await apply(context, plan);
    expect(failure).toBeUndefined();
    expect(ok).toBe(true);
    expect(box.converted()).toBe(true);
  });

  test.each([
    ["the session host job is removed", "bootout", "sessionHost"],
    ["the coordinator service file is written", "bootstrap", "coordinator"],
  ])(
    "the reported installation, killed as %s, recovers in one rerun",
    async (_when, verb, role) => {
      const box = reportedMachine();
      const { context } = box;
      await box.killAt(verb, role)((await upgradePlan(context)).plan);
      expect(box.asBefore()).toBe(false);
      let restored;
      const events = [];
      const ok = await applyUpgrade((await upgradePlan(context)).plan, context, (event) => {
        events.push(event);
        if (event.step) restored ??= box.asBefore();
      });
      expect(events.find((event) => event.status === "fail")).toBeUndefined();
      expect(ok).toBe(true);
      expect(restored).toBe(true);
      expect(box.converted()).toBe(true);
    },
  );

  test("the inspection names a variable that differs and never shows its value", async () => {
    const { context, state, services } = reportedMachine();
    // The job was loaded with another credential than its file now holds.
    const job = state.loaded.get(services.host.label);
    job.definition.EnvironmentVariables.API_TOKEN = "sk-loaded-secret";
    job.definition.ProgramArguments.push("--token=sk-argument-secret");
    const report = (
      await describeUpgradeInspection(context, {
        source: path.join(context.root, "source"),
        revision: NEW,
        release: "release-26.11.302",
      })
    ).join("\n");
    expect(report).toContain("would refuse");
    expect(report).toContain("API_TOKEN");
    expect(report).not.toContain("sk-");
    expect(report).not.toContain("host-token");
  });

  test("a rollback leaves a session host job that was not loaded as it was", async () => {
    const box = reportedMachine();
    const { context, state, services, files, newLink } = box;
    state.loaded.delete(services.sessionHost.label);
    const connect = context.upgradeModules.connectInstallationDaemon;
    context.upgradeModules.connectInstallationDaemon = async (settings, target) => {
      if (target === "host" && existsSync(newLink))
        throw new Error("The Host did not become ready");
      return connect(settings, target);
    };
    const { failure } = await apply(context, (await upgradePlan(context)).plan);
    expect(failure.step).toBe("upgrade-convert");
    expect(existsSync(files.sessionHost)).toBe(true);
    expect(existsSync(files.lock)).toBe(true);
    expect(state.loaded.has(services.sessionHost.label)).toBe(false);
    expect(state.loaded.has(services.host.label)).toBe(true);
  });

  test("a durable sessions setting changed after its backup is not replaced by the backup", async () => {
    const box = reportedMachine();
    const { context, state, services, files } = box;
    // Saved again while the Host was stopping.
    state.intercept = (verb, label) => {
      if (verb === "bootout" && label === services.host.label)
        writeJson(files.setting, { enabled: true, idleReleaseMs: 1000 });
      return null;
    };
    const { failure } = await apply(context, (await upgradePlan(context)).plan);
    expect(failure.message).toMatch(/durable-sessions\.json changed/);
    expect(JSON.parse(readFileSync(files.setting, "utf8"))).toEqual({
      enabled: true,
      idleReleaseMs: 1000,
    });
    for (const role of ["host", "coordinator", "sessionHost"])
      expect(state.loaded.has(services[role].label)).toBe(true);
  });

  test("a Host that ignores its stop is still loaded after the conversion is taken back", async () => {
    const box = reportedMachine();
    const { context, state, services } = box;
    state.lingers = services.host.label;
    const { failure } = await apply(context, (await upgradePlan(context)).plan);
    expect(failure.step).toBe("upgrade-convert");
    // launchd killed it after the restore had "started" it; the restore noticed and loaded it.
    expect(box.asBefore()).toBe(true);
    for (const role of ["host", "coordinator", "sessionHost"])
      expect(state.loaded.has(services[role].label)).toBe(true);
    expect(failure.message).toMatch(/Everything was put back/);
  });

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
