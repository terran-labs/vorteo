import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RestartJob } from "@getpaseo/protocol/execution-installation";
import { createHash } from "node:crypto";
import { hashDaemonPassword } from "../auth.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { createInstallationServer } from "./server.js";
import type { InstallationConfig } from "./config.js";
import { publishInstalledMountTopology } from "./managed-mount-topology.js";
import {
  INSTALLED_LINEAGE_REF,
  provideInstalledCommit,
  releaseIntegrationCommit,
  adoptionRequired,
  createDevTopologyDeadline,
  createReleaseUpgradeRuntime,
  legacyHostCommit,
  takeSafetySnapshot,
  upgradeBlocker,
} from "./release-upgrade-runtime.js";
import type { InstallationRestarts } from "./restarts.js";
import type { CommandRunner } from "./service-control.js";

// Host snapshots and upgrades run only on macOS and Linux Hosts; Windows Hosts are #35.
const posixTest = test.skipIf(process.platform === "win32");

const INSTALLED = "1".repeat(40);
const SUPERVISOR = "packages/server/dist/scripts/supervisor-entrypoint.js";
const COORDINATOR = "packages/server/dist/server/server/execution-installation/main.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "release-upgrade-runtime-"));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

posixTest(
  "a slow topology command is killed and cannot publish after its shared deadline",
  async () => {
    const observation = createDevTopologyDeadline(() => undefined, 200);
    await expect(
      observation.observe(process.execPath, ["-e", "setInterval(() => {}, 1000)"]),
    ).rejects.toMatchObject({ cause: { killed: true, signal: "SIGKILL" } });
    // execFile floors the final command's allowance to whole milliseconds.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(observation.beforePublish).toThrow("exceeded");
  },
);

function touch(file: string, content = "") {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

posixTest(
  "the coordinator refuses an installed producer that lacks the publication fence",
  async () => {
    const installed = realpathSync(root);
    touch(
      path.join(installed, "managed-mount-topology.mjs"),
      'export function writeManagedMountTopology() { throw new Error("Legacy writer ran"); }',
    );
    const command = vi.fn();
    await expect(
      publishInstalledMountTopology(installed, {
        root: installed,
        docker: "/fixture/docker",
        binding: {
          installationId: "installation",
          hostServerId: "host",
          devServerId: "dev",
          containerName: "dev-paseo-1",
        },
        beforePublish() {},
        readDevId: async () => "dev",
        command,
      }),
    ).rejects.toThrow("lacks bounded publication support");
    expect(command).not.toHaveBeenCalled();
  },
);

/**
 * The configuration scripts/install-execution-host.mjs wrote, beside its installation.json,
 * with a release folder named by its commit. Its installer engine records each run.
 */
function legacyInstallation(): { config: InstallationConfig; configFile: string; release: string } {
  const release = path.join(root, "releases", INSTALLED);
  touch(path.join(release, SUPERVISOR));
  touch(path.join(release, COORDINATOR));
  touch(
    path.join(release, "scripts/installer/main.mjs"),
    'import { appendFileSync } from "node:fs";\nappendFileSync(process.env.ENGINE_LOG ?? "/dev/null", JSON.stringify(process.argv.slice(2)) + "\\n");\n',
  );
  touch(
    path.join(root, "installation.json"),
    JSON.stringify({ installationId: "791360b7-0000-4000-8000-000000000001" }),
  );
  const configFile = path.join(root, "coordinator.json");
  const config = {
    public: {
      version: 1,
      installationId: "791360b7-0000-4000-8000-000000000001",
      origin: "https://box.example.ts.net:44444",
      environments: [
        { kind: "host", serverId: "srv_host", endpoint: "box.example.ts.net:44445", useTls: true },
      ],
    },
    listenPort: 6770,
    webDistDir: path.join(release, "packages/server/dist/server/web-ui"),
    stateDir: path.join(root, "state", "coordinator"),
    ownerPasswordHash: "$2b$10$owner",
    hostAgentTokenHash: "c".repeat(64),
    containerAgentTokenHash: "d".repeat(64),
    host: {
      endpoint: "127.0.0.1:6771",
      password: "host-password",
      launchdService: "gui/501/local.vorteo.791360b7-0000-4000-8000-000000000001.host",
      startupValidation: {
        node: process.execPath,
        entrypoint: path.join(release, SUPERVISOR),
        home: path.join(root, "state", "host"),
      },
    },
  } as InstallationConfig;
  touch(configFile, JSON.stringify(config));
  return { config, configFile, release };
}

function hostUpdate(id: string, status: RestartJob["status"]): RestartJob {
  return {
    id,
    target: "host",
    status,
    reason: "Builds source update",
    update: {
      sourceCommit: "2".repeat(40),
      baseCommit: INSTALLED,
      sha256: "e".repeat(64),
      bytes: 1,
    },
  } as RestartJob;
}

function runtime(jobs: RestartJob[], legacy = legacyInstallation(), run?: CommandRunner) {
  return createReleaseUpgradeRuntime({
    config: legacy.config,
    configFile: legacy.configFile,
    restarts: { list: () => jobs } as unknown as InstallationRestarts,
    hostUpdates: null,
    logger: createTestLogger(),
    entrypoint: path.join(legacy.release, COORDINATOR),
    ...(run ? { run } : {}),
  });
}

posixTest("an installation from before the installer offers upgrades, which adopt it first", () => {
  const { config, configFile } = legacyInstallation();
  expect(adoptionRequired(config, configFile)).toBe(true);
  expect(upgradeBlocker(config)).toContain("one-command installer");
  expect(upgradeBlocker(config, true)).toBeNull();
  expect(legacyHostCommit(config)).toBe(INSTALLED);
  const status = runtime([]).upgradeStatus();
  expect(status).toMatchObject({ available: true, current: { sourceCommit: INSTALLED } });
  expect(status.detail).toContain("predates the one-command installer");
});

test("the coordinator update is unavailable while the service starts a fixed release", () => {
  const legacy = legacyInstallation();
  const link = path.join(root, "releases", "coordinator-current");
  legacy.config.deployment = {
    installRoot: root,
    sourceDirectory: path.join(root, "source"),
    hostHome: path.join(root, "state", "host"),
    hostReleaseLink: path.join(root, "current"),
    coordinator: {
      releaseLink: link,
      service: {
        launchdService: "gui/501/local.vorteo.791360b7-0000-4000-8000-000000000001.installation",
      },
    },
  } as InstallationConfig["deployment"];
  // `runtime` starts the coordinator from the release folder itself, not through `link`.
  const status = runtime([], legacy).coordinatorFollow.status();
  expect(status.available).toBe(false);
  expect(status.detail).toContain("fixed release");
});

test("only a configuration under the old installer's record is adopted, plan copies included", () => {
  const { config } = legacyInstallation();
  const elsewhere = mkdtempSync(path.join(tmpdir(), "not-an-installation-"));
  try {
    expect(adoptionRequired(config, path.join(elsewhere, "coordinator.json"))).toBe(false);
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
  // A coordinator updated through a reviewed plan runs a copy inside its root's plan folder.
  const plan = path.join(root, "coordinator-plans", "ordinary-prepared-1", "candidate-config.json");
  expect(adoptionRequired(config, plan)).toBe(true);
});

test("a Host source update seen to succeed starts adoption once, detached", async () => {
  const log = path.join(root, "engine.log");
  process.env.ENGINE_LOG = log;
  try {
    const jobs = [hostUpdate("00000000-0000-4000-8000-000000000001", "succeeded")];
    const legacy = legacyInstallation();
    const upgrades = runtime(jobs, legacy);
    // Updates that finished before this coordinator started never trigger it.
    upgrades.adoptAfterSourceUpdate();
    expect(existsSync(path.join(legacy.config.stateDir, "adoption", "launch.json"))).toBe(false);
    jobs.push(hostUpdate("00000000-0000-4000-8000-000000000002", "succeeded"));
    upgrades.adoptAfterSourceUpdate();
    upgrades.adoptAfterSourceUpdate();
    const launch = JSON.parse(
      readFileSync(path.join(legacy.config.stateDir, "adoption", "launch.json"), "utf8"),
    );
    expect(launch.jobId).toBe("00000000-0000-4000-8000-000000000002");
    await expect.poll(() => existsSync(log), { timeout: 10_000 }).toBe(true);
    await expect
      .poll(() => readFileSync(log, "utf8").trim().split("\n").length, { timeout: 2000 })
      .toBe(1);
    expect(JSON.parse(readFileSync(log, "utf8"))).toEqual([
      "adopt",
      "--root",
      root,
      "--outcome",
      path.join(legacy.config.stateDir, "adoption", "adoption.json"),
    ]);
  } finally {
    delete process.env.ENGINE_LOG;
  }
});

/** An installation the one-command installer made, with its deployment block. */
function installerInstallation() {
  const legacy = legacyInstallation();
  legacy.config.deployment = {
    installRoot: root,
    sourceDirectory: path.join(root, "source"),
    hostHome: path.join(root, "state", "host"),
    hostReleaseLink: path.join(root, "releases", "host-current"),
    coordinator: {
      releaseLink: path.join(root, "releases", "coordinator-current"),
      service: {
        launchdService: "gui/501/local.vorteo.791360b7-0000-4000-8000-000000000001.installation",
      },
    },
  } as InstallationConfig["deployment"];
  return legacy;
}

/** An installer-made installation with one approved upgrade journaled as `kind`. */
function installerWithApproved(kind: "release" | "source") {
  const legacy = installerInstallation();
  const record = {
    id: "00000000-0000-4000-8000-0000000000a1",
    revision: "00000000-0000-4000-8000-0000000000a2",
    sourceCommit: "2".repeat(40),
    previousCommit: INSTALLED,
    createdAt: "2026-11-07T12:00:00.000Z",
    status: "approved",
    detail: "Approved. Starting.",
    steps: ["snapshot", "fetch", "host", "coordinator", "dev"].map((name) => ({
      name,
      status: "pending",
      detail: "",
    })),
    private: {},
    ...(kind === "release"
      ? { release: "release-26.11.3001" }
      : { kind: "source-upgrade", reason: "Hotfix", requestedBy: "Owner", lastRelease: null }),
  };
  touch(
    path.join(
      legacy.config.stateDir,
      kind === "release" ? "upgrades" : "source-upgrades",
      "journal.json",
    ),
    JSON.stringify({ version: 1, upgrades: [record] }),
  );
  return runtime([], legacy);
}

test("an approved source upgrade holds off release upgrades and snapshot restores", async () => {
  const upgrades = installerWithApproved("source");
  expect(upgrades.sourceUpgrades?.dispatching()).toBe(true);
  // Refused by the conflict check before the release tag is ever resolved on GitHub.
  await expect(upgrades.upgrades?.request("release-26.11.3002")).rejects.toThrow("source upgrade");
  await expect(
    upgrades.restore({ id: "20261107T120000Z", parts: ["coordinator-state"] }),
  ).rejects.toThrow("running upgrade");
});

test("an approved release upgrade holds off source upgrades", async () => {
  const upgrades = installerWithApproved("release");
  // Refused before main is fetched.
  await expect(
    upgrades.sourceUpgrades?.request({
      commit: "3".repeat(40),
      reason: "Hotfix",
      requestedBy: "Owner",
    }),
  ).rejects.toThrow("release upgrade");
});

test("source upgrade routes accept only the owner of a Stable installation", async () => {
  const installation = installerInstallation();
  // The coordinator keeps its state in a private directory under its canonical path.
  const stateDir = path.join(realpathSync(root), "state", "coordinator");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  const config = {
    ...installation.config,
    stateDir,
    ownerPasswordHash: hashDaemonPassword("owner-pass"),
    hostAgentTokenHash: createHash("sha256").update("host-agent-key").digest("hex"),
  } as InstallationConfig;
  touch(
    path.join(config.stateDir, "installation-type.json"),
    JSON.stringify({ version: 1, type: "lab", changedAt: "2026-11-07T12:00:00.000Z" }),
  );
  const app = createInstallationServer(
    config,
    { restart: async () => Promise.reject(new Error("No daemon restart")) } as never,
    createTestLogger(),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { configFile: installation.configFile },
  );
  const listener = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Missing test address");
  config.listenPort = address.port;
  const post = (route: string, token: string, body: unknown) =>
    fetch(`http://127.0.0.1:${address.port}/api/installation/owner/source-upgrades${route}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        // Loopback requests carry the local origin.
        origin: `http://127.0.0.1:${address.port}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const request = { commit: "3".repeat(40), reason: "Hotfix" };
  try {
    // Agent request keys never reach owner routes.
    expect((await post("", "host-agent-key", request)).status).toBe(401);
    expect((await post("/query", "host-agent-key", {})).status).toBe(401);
    // The owner of a Lab installation is refused before anything is fetched.
    const refused = await post("", "owner-pass", request);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await refused.json())).toContain("Stable installations");
    const status = await post("/query", "owner-pass", {});
    expect(status.status).toBe(200);
    expect((await status.json()).upgrades).toEqual([]);
  } finally {
    await new Promise((resolve) => listener.close(resolve));
  }
});

test("a refused release takes no snapshot and preserves existing rollback points", async () => {
  const installation = installerInstallation();
  const release = "release-26.11.3002";
  const releaseCommit = "4".repeat(40);
  // The installer-built Host runs INSTALLED, which a source upgrade installed.
  const hostRelease = path.join(root, "releases", INSTALLED);
  touch(path.join(hostRelease, ".installer-release.json"), JSON.stringify({ revision: INSTALLED }));
  symlinkSync(hostRelease, path.join(root, "releases", "host-current"));
  touch(
    path.join(installation.config.stateDir, "source-upgrades", "journal.json"),
    JSON.stringify({
      version: 1,
      upgrades: [
        {
          id: "00000000-0000-4000-8000-0000000000b1",
          revision: "00000000-0000-4000-8000-0000000000b2",
          kind: "source-upgrade",
          reason: "Hotfix",
          requestedBy: "Owner",
          lastRelease: null,
          sourceCommit: INSTALLED,
          previousCommit: "5".repeat(40),
          createdAt: "2026-11-07T12:00:00.000Z",
          status: "succeeded",
          detail: "Upgraded.",
          steps: ["snapshot", "fetch", "host", "coordinator", "dev"].map((name) => ({
            name,
            status: "succeeded",
            detail: "",
          })),
          private: {},
        },
      ],
    }),
  );
  const commands: string[] = [];
  const run: CommandRunner = async (command, args) => {
    const line = [command, ...args].join(" ");
    commands.push(line);
    if (line.includes("ls-remote")) return `${releaseCommit}\trefs/tags/${release}\n`;
    if (line.includes("rev-parse")) return releaseCommit;
    if (line.includes("merge-base") || line.includes("merge-tree"))
      throw new Error("installed changes missing");
    return "";
  };
  const rt = runtime([], installation, run);
  if (!rt.snapshots) throw new Error("Snapshots are unavailable");
  const take = vi.spyOn(rt.snapshots, "take");
  const prune = vi.spyOn(rt.snapshots, "prune");
  const upgrades = rt.upgrades;
  if (!upgrades) throw new Error("Release upgrades are unavailable");
  const pending = await upgrades.request(release);
  upgrades.decide(pending.id, pending.revision, "approve");
  await upgrades.drain();
  const [upgrade] = upgrades.list();
  expect(upgrade.status).toBe("failed");
  expect(upgrade.steps.map((step) => step.status)).toEqual([
    "failed",
    "skipped",
    "skipped",
    "skipped",
    "skipped",
  ]);
  expect(upgrade.detail).toContain(`lacks installed changes from ${INSTALLED}`);
  expect(take).not.toHaveBeenCalled();
  expect(prune).not.toHaveBeenCalled();
  expect(commands).toContainEqual(
    expect.stringContaining(`merge-base --is-ancestor ${INSTALLED} ${releaseCommit}`),
  );
});

test("an agent's snapshot never prunes an existing rollback point", async () => {
  const existing = Array.from({ length: 6 }, (_, index) => ({ id: `s${index}` }));
  const pruned: string[][] = [];
  const store = {
    list: () => existing as never,
    take: async () => ({ id: "new" }) as never,
    prune: (keep: readonly string[] = []) => (pruned.push([...keep]), []),
  };
  await takeSafetySnapshot(store, false);
  expect(pruned).toEqual([]);
  // Two over retention: refused before taking anything.
  existing.push({ id: "s6" });
  await expect(takeSafetySnapshot(store, false)).rejects.toThrow("retention is full");
  // The owner's snapshot still prunes as before.
  await takeSafetySnapshot(store, true);
  expect(pruned).toEqual([["new"]]);
});

for (const extra of [false, true]) {
  test(`release integration ${extra ? "refuses missing installed changes" : "preserves a local merge and produces an applicable bundle"}`, async () => {
    const source = path.join(root, "git");
    mkdirSync(source);
    function git(args: string[]) {
      return execFileSync("git", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    }
    const at = ["-C", source];
    git([...at, "init", "-q"]);
    git([...at, "config", "user.name", "Test"]);
    git([...at, "config", "user.email", "test@example.com"]);
    touch(path.join(source, "initial"), "initial");
    git([...at, "add", "."]);
    git([...at, "commit", "-qm", "initial"]);
    const initial = git([...at, "rev-parse", "HEAD"]);
    touch(path.join(source, "feature"), "installed feature");
    git([...at, "add", "."]);
    git([...at, "commit", "-qm", "feature"]);
    const feature = git([...at, "rev-parse", "HEAD"]);
    const tree = git([...at, "rev-parse", "HEAD^{tree}"]);
    const base = git([
      ...at,
      "commit-tree",
      tree,
      "-p",
      initial,
      "-p",
      feature,
      "-m",
      "local integration",
    ]);
    git([...at, "checkout", "--detach", base]);
    if (extra) {
      touch(path.join(source, "local"), "unreleased work");
      git([...at, "add", "."]);
      git([...at, "commit", "-qm", "local work"]);
    }
    const installed = git([...at, "rev-parse", "HEAD"]);
    const release = git([...at, "commit-tree", tree, "-p", feature, "-m", "release"]);
    const integrate = () =>
      releaseIntegrationCommit(source, installed, release, async (args) => git(args));
    if (extra) {
      await expect(integrate()).rejects.toThrow(
        `Release ${release} lacks installed changes from ${installed}`,
      );
      return;
    }
    const staged = await integrate();
    expect(git([...at, "rev-parse", `${staged}^{tree}`])).toBe(tree);
    const receiver = path.join(root, "receiver");
    git(["clone", "-q", source, receiver]);
    git([...at, "update-ref", "refs/integration", staged]);
    const bundle = path.join(root, "release.bundle");
    git([...at, "bundle", "create", bundle, "refs/integration", `^${installed}`]);
    git(["-C", receiver, "bundle", "verify", bundle]);
    git(["-C", receiver, "fetch", bundle, "refs/integration"]);
    git(["-C", receiver, "merge", "--ff-only", "FETCH_HEAD"]);
    expect(git(["-C", receiver, "rev-parse", "HEAD"])).toBe(staged);
    expect(
      await releaseIntegrationCommit(source, staged, release, async (args) => git(args)),
    ).toMatch(/^[a-f0-9]{40}$/);
  });
}

test("release integration accepts source batches that differ from the release only in proven bookkeeping", async () => {
  const source = path.join(root, "bookkeeping");
  mkdirSync(source, { recursive: true });
  const run = (args: string[]) =>
    execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const git = (args: string[]) => run(["-C", source, ...args]);
  const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
  // The repository's release layout: a private root that pins its workspace as "*", a
  // public workspace that pins the other at the root version, and a lockfile declaring
  // the same dependencies plus one external package.
  const manifests = (
    version: string,
    external: Record<string, string>,
    options: {
      reorderedLock?: boolean;
      internalPin?: string;
      workspaceVersion?: string;
      lockedPin?: string;
    } = {},
  ) => {
    const dependencies = { "@x/a": "*", ...external };
    const internal = { "@x/a": options.internalPin ?? version };
    const workspaceVersion = options.workspaceVersion ?? version;
    const packages = {
      "": { name: "paseo", version, workspaces: ["packages/a", "packages/b"], dependencies },
      "packages/a": { name: "@x/a", version: workspaceVersion },
      "packages/b": {
        name: "@x/b",
        version,
        dependencies: { "@x/a": options.lockedPin ?? internal["@x/a"] },
      },
      ...Object.fromEntries(
        Object.entries(external).map(([name, pin]) => [`node_modules/${name}`, { version: pin }]),
      ),
    };
    const lock = options.reorderedLock
      ? { version, lockfileVersion: 3, packages, name: "paseo", requires: true }
      : { name: "paseo", version, lockfileVersion: 3, requires: true, packages };
    const rootManifest = {
      name: "paseo",
      version,
      private: true,
      workspaces: ["packages/a", "packages/b"],
    };
    return {
      "package.json": json({ ...rootManifest, dependencies }),
      "packages/a/package.json": json({ name: "@x/a", version: workspaceVersion }),
      "packages/b/package.json": json({ name: "@x/b", version, dependencies: internal }),
      "package-lock.json": json(lock),
    };
  };
  const commit = (message: string, files: Record<string, string | null>) => {
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(source, file);
      if (content === null) rmSync(target);
      else touch(target, content);
    }
    git(["add", "-A"]);
    git(["commit", "-qm", message]);
    return git(["rev-parse", "HEAD"]);
  };
  git(["init", "-q"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.com"]);
  const history = "## 26.11.100 - 2026-11-01\n\n- Old\n";
  const fragment = "### Fixes\n\n- Fix x\n\n## Maintenance review\n\nReviewed x.\n";
  const initial = commit("initial", {
    ...manifests("26.11.100", { ext: "1.0.0" }),
    "VORTEO_CHANGELOG.md": `# Changes\n\n${history}`,
    "docs/vorteo-customizations.md": "# Inventory\n\nBody\n",
    "fixtures/demo/package.json": json({ name: "demo", version: "1.0.0" }),
    "app.ts": "export const x = 1;\n",
  });
  // The Host installs a combined batch: a fix with its fragment, a new dependency, the
  // coordinator's own changelog entry and a lockfile with reordered top-level keys.
  const batch = {
    ...manifests("26.11.100", { ext: "1.0.0", b: "2.0.0" }, { reorderedLock: true }),
    "VORTEO_CHANGELOG.md": `# Changes\n\n## Unreleased - 2026-12-03\n\n### Maintenance\n\n- Combine 1 source contributions; retain their release notes below\n\n${history}`,
    "changes/2026-12-03-fix-x.md": fragment,
    "app.ts": "export const x = 2;\n",
  };
  const installed = commit("Combine reviewed source contributions", batch);
  // Main receives the same work as a pull request, then release preparation folds the
  // fragment into the changelog and inventory and bumps every version.
  git(["checkout", "-q", "--detach", initial]);
  commit("Pull request", {
    ...batch,
    ...manifests("26.11.100", { ext: "1.0.0", b: "2.0.0" }),
    "VORTEO_CHANGELOG.md": `# Changes\n\n${history}`,
  });
  const prepared = {
    ...manifests("26.12.700", { ext: "1.0.0", b: "2.0.0" }),
    "VORTEO_CHANGELOG.md": `# Changes\n\n## 26.12.700 - 2026-12-07\n\n### Fixes\n\n- Fix x\n\n${history}`,
    "docs/vorteo-customizations.md":
      "# Inventory\n\nMaintenance review (2026-12-03): Reviewed x.\n\nBody\n",
    "changes/2026-12-03-fix-x.md": null,
  };
  const release = commit("Prepare release 26.12.700", prepared);
  const integrate = (base: string, target = release) =>
    releaseIntegrationCommit(source, base, target, async (args) => run(args));
  const staged = await integrate(installed);
  expect(git(["rev-parse", `${staged}^{tree}`])).toBe(git(["rev-parse", `${release}^{tree}`]));
  expect(git(["rev-parse", `${staged}^1`, `${staged}^2`]).split("\n")).toEqual([
    installed,
    release,
  ]);

  // Each installed change the release would drop is refused, naming the path.
  const refusals: {
    name: string;
    installed: Record<string, string>;
    release?: Record<string, string>;
    path: string;
  }[] = [
    { name: "conflicting code", installed: { "app.ts": "export const x = 3;\n" }, path: "app.ts" },
    {
      name: "a dependency the release lacks",
      installed: manifests(
        "26.11.100",
        { ext: "1.0.0", b: "2.0.0", c: "3.0.0" },
        { reorderedLock: true },
      ),
      path: "package-lock.json",
    },
    {
      // Version masking once equated these two external pins.
      name: "an external pin equal to a version",
      installed: manifests("26.11.100", { ext: "26.11.100", b: "2.0.0" }, { reorderedLock: true }),
      release: manifests("26.12.700", { ext: "26.12.700", b: "2.0.0" }),
      path: "package.json",
    },
    {
      name: "a custom internal range",
      installed: manifests("26.11.100", { ext: "1.0.0", b: "2.0.0" }, { internalPin: "^26.0.0" }),
      path: "packages/b/package.json",
    },
    {
      name: "a workspace version that differs from the root",
      installed: manifests(
        "26.11.100",
        { ext: "1.0.0", b: "2.0.0" },
        { workspaceVersion: "9.9.9" },
      ),
      path: "packages/a/package.json",
    },
    {
      name: "a lock declaration that differs from its manifest",
      installed: manifests("26.11.100", { ext: "1.0.0", b: "2.0.0" }, { lockedPin: "^26.0.0" }),
      path: "package-lock.json",
    },
    {
      // Parsing would hide this; only canonical manifests are compared.
      name: "a text-only manifest edit",
      installed: {
        "packages/a/package.json": JSON.stringify({ name: "@x/a", version: "26.11.100" }) + "\n",
      },
      path: "packages/a/package.json",
    },
    {
      // Node reads export conditions in order, so the release's order would drop one.
      name: "a nested key order the release changes",
      installed: {
        "packages/a/package.json": json({
          name: "@x/a",
          version: "26.11.100",
          exports: { ".": { require: "./r.js", default: "./d.js" } },
        }),
      },
      release: {
        "packages/a/package.json": json({
          name: "@x/a",
          version: "26.12.700",
          exports: { ".": { default: "./d.js", require: "./r.js" } },
        }),
      },
      path: "packages/a/package.json",
    },
    {
      // "- Fix" is only a substring of the release's "- Fix x".
      name: "a fragment matched only by a substring",
      installed: {
        "changes/2026-12-03-fix.md": "### Fixes\n\n- Fix\n\n## Maintenance review\n\nReviewed x.\n",
      },
      path: "changes/2026-12-03-fix.md",
    },
    {
      // The release files "- Fix x" under Fixes, not the installed fragment's Security.
      name: "a fragment filed under another category",
      installed: {
        "changes/2026-12-03-fix-x.md": fragment.replace("### Fixes", "### Security"),
      },
      path: "changes/2026-12-03-fix-x.md",
    },
    {
      name: "a whitespace-only changelog edit",
      installed: {
        "VORTEO_CHANGELOG.md": batch["VORTEO_CHANGELOG.md"].replace("\n\n- Old", "\n\n\n- Old"),
      },
      path: "VORTEO_CHANGELOG.md",
    },
    {
      name: "a manifest outside the workspaces",
      installed: { "fixtures/demo/package.json": json({ name: "demo", version: "2.0.0" }) },
      path: "fixtures/demo/package.json",
    },
    {
      name: "an unconsumed fragment",
      installed: { "changes/2026-12-04-other.md": "- Other\n\n## Maintenance review\n\nOther.\n" },
      path: "changes/2026-12-04-other.md",
    },
    {
      name: "a changelog entry the release lacks",
      installed: {
        "VORTEO_CHANGELOG.md": `${batch["VORTEO_CHANGELOG.md"].replace("## Unreleased", "## Unreleased - 2026-12-04\n\n- Hand note\n\n## Unreleased")}`,
      },
      path: "VORTEO_CHANGELOG.md",
    },
  ];
  for (const refusal of refusals) {
    git(["checkout", "-q", "--detach", installed]);
    const diverged = commit(refusal.name, refusal.installed);
    let target = release;
    if (refusal.release) {
      git(["checkout", "-q", "--detach", release]);
      target = commit(`${refusal.name} in the release`, refusal.release);
    }
    await expect(integrate(diverged, target), refusal.name).rejects.toThrow(refusal.path);
  }
});

test("a release check finds the installed commit in the source-update repository", async () => {
  const run = (args: string[]) =>
    execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const git = async (args: string[]) => run(args);
  // Source updates build the installed commit in the source-update repository; the release
  // checkout fetches only tags, so it never sees that commit (job 05df1e0c on M2).
  const updates = path.join(root, "updates");
  mkdirSync(updates);
  run(["-C", updates, "init", "-q"]);
  run(["-C", updates, "config", "user.name", "Test"]);
  run(["-C", updates, "config", "user.email", "test@example.com"]);
  touch(path.join(updates, "app.ts"), "1\n");
  run(["-C", updates, "add", "-A"]);
  run(["-C", updates, "commit", "-qm", "initial"]);
  const initial = run(["-C", updates, "rev-parse", "HEAD"]);
  touch(path.join(updates, "app.ts"), "2\n");
  run(["-C", updates, "commit", "-qam", "fix"]);
  const fix = run(["-C", updates, "rev-parse", "HEAD"]);
  const tree = run(["-C", updates, "rev-parse", "HEAD^{tree}"]);
  const installed = run([
    "-C",
    updates,
    "commit-tree",
    tree,
    "-p",
    initial,
    "-p",
    fix,
    "-m",
    "Combine",
  ]);
  run(["-C", updates, "update-ref", `refs/vorteo-publications/${installed}`, installed]);
  const source = path.join(root, "source");
  run(["clone", "-q", "--bare", "--no-local", updates, source]);
  // CI runners have no global Git identity.
  run(["-C", source, "config", "user.name", "Test"]);
  run(["-C", source, "config", "user.email", "test@example.com"]);
  const release = run(["-C", source, "commit-tree", tree, "-p", fix, "-m", "release"]);
  await expect(releaseIntegrationCommit(source, installed, release, git)).rejects.toThrow(
    `The installed Host commit ${installed} is not in ${source}`,
  );

  await provideInstalledCommit(source, installed, updates, git);
  expect(run(["-C", source, "rev-parse", INSTALLED_LINEAGE_REF])).toBe(installed);
  const staged = await releaseIntegrationCommit(source, installed, release, git);
  expect(run(["-C", source, "rev-parse", `${staged}^{tree}`])).toBe(tree);

  // Without either ref there, it refuses and keeps each of Git's errors.
  const fresh = path.join(root, "fresh");
  run(["clone", "-q", "--bare", "--no-local", updates, fresh]);
  run(["-C", updates, "update-ref", "-d", `refs/vorteo-publications/${installed}`]);
  await expect(provideInstalledCommit(fresh, installed, updates, git)).rejects.toThrow(
    /refs\/vorteo-publications\/.*couldn't find remote ref.*refs\/vorteo-updates\/approved/,
  );
  // A refused fetch leaves no ref behind that names anything but the installed commit.
  expect(run(["-C", fresh, "for-each-ref", "refs/vorteo-installed/"])).toBe("");
});
