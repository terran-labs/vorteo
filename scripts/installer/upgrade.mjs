// Upgrades an installation this engine made, from any release since the first one
// (26.11.103), to another release in place. install.sh runs it from the target release's
// checkout, so this code reads every older layout itself and never asks the installed
// engine for anything.
//
// The order mirrors the interface upgrade (packages/server/.../release-upgrades.ts): build
// the new release beside the running one, snapshot, then move the Host daemon, the
// coordinator and Dev, each with its own rollback. Identity, owner password, homes,
// agents, ports, routes and data stay where they are; the previous release stays in
// host/releases, so a rollback only repoints a link. The journal at state/upgrade.json
// lets a rerun resume at the step that failed.
//
// An installation adopted from before the installer that kept Host source updates
// (`sourceUpdates` in the coordinator configuration) is converted to this same layout by
// its first upgrade here (see "Conversion from Host source updates" below), so every
// installation upgrades one way afterwards.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createServiceManager, installResult, runSteps } from "./apply.mjs";
import { installCommand } from "./command.mjs";
import { hostClientFile } from "./coordinator-config.mjs";
import {
  convertedCoordinatorConfig,
  describeConversionInputs,
  inspectSourceUpdateConversion,
  writeUnsealedService,
  revertedCoordinatorConfig,
  sha256,
  writeConvertedHostService,
} from "./source-update-conversion.mjs";
import { JOURNAL, readEnvFile } from "./detect.mjs";
import { releaseRevision } from "./host-adoption.mjs";
import {
  WEB_DIST,
  assertSessionHostReleaseSupported,
  buildRelease,
  loadServerModules,
  waitForInstallation,
} from "./host-installation.mjs";
import {
  buildDevImage,
  buildDevRelease,
  currentDevRelease,
  devUpgradeMode,
  pruneDevReleases,
  refreshDeploymentScripts,
} from "./dev-release.mjs";
import { createJournalHandle, readJournal } from "./journal.mjs";
import { PLAN_VERSION } from "./plan.mjs";
import { effectiveConfigModule, installedDevParticipation } from "./dev-participation.mjs";
import { InstallerError, durableWrite, privateWrite, writeJson } from "./primitives.mjs";
import { STEPS, pointLink } from "./steps.mjs";
import { writeSystemSource } from "../lib/system-source.mjs";
import {
  refreshInstalledCompanions,
  refreshInstalledPreviewBrokers,
} from "../lib/refresh-installed-companions.mjs";
import { excludeFromTimeMachine } from "../lib/time-machine-exclusions.mjs";
import { compareVersions as compareCalendarVersions, parseTag } from "../vorteo-version.mjs";

export const UPGRADE_JOURNAL = path.join("state", "upgrade.json");
export const FOLLOW_JOURNAL = path.join("state", "coordinator-follow.json");
/** The conversion from Host source updates under way or last finished (convertStep). */
export const CONVERSION_JOURNAL = path.join("state", "conversion.json");
// True because the follow restarts only the coordinator's own service: the Host daemon,
// session host and Dev run as separate services that keep running.
export const FOLLOW_RESTART_NOTICE =
  "Restarting the coordinator now. Running Host and Dev agents keep working; Installation controls and agent maintenance requests pause until it answers.";
export const FOLLOW_KEEP_OPEN =
  "Keep this terminal open; if it is interrupted, run the same command again.";
// A coordinator that answers once and then crashes must not count as ready.
const COORDINATOR_STABLE_MS = 15_000;

// custom-domain.ts CHANGE_DEADLINE_MS: two readiness windows and a minute.
const CUSTOM_DOMAIN_DEADLINE_MS = 300_000;

let switching = 0;
let hungUp = false;

/**
 * True when a closed terminal must wait: a service switch is under way, and leaving now would
 * strand its link without the readiness check or rollback. The process exits once it ends.
 */
export function deferHangup() {
  if (!switching) return false;
  hungUp = true;
  return true;
}
const COMMIT = /^[0-9a-f]{40}$/;
const SERVER_DIST = "packages/server/dist/server/server";
// Present in releases whose coordinator offers release updates and update policies.
const RELEASE_UPDATES = "packages/server/src/server/execution-installation/release-updates.ts";
const RELEASE_UPGRADES = "packages/server/src/server/execution-installation/release-upgrades.ts";
const COORDINATOR_READY_MS = 120_000;

/**
 * True when release-upgrades.ts source `code` belongs to a coordinator that updates a Dev an
 * upgrade left offline: it resumes a succeeded record marked deferredDev "offline" (resumeDev).
 * Releases through 26.12.1006 lack it and drop the mark, so their Dev would never be updated.
 */
export const updatesOfflineDev = (code) =>
  code.includes("resumeDev(") && code.includes("deferredDev");

export const UPGRADE_STEP_TITLES = {
  "upgrade-check": "Checking the installation",
  "upgrade-release": "Building the new release beside the running one",
  "upgrade-snapshot": "Taking a snapshot",
  "upgrade-settings": "Saving the installation settings",
  "upgrade-host": "Restarting the Host daemon on the new release",
  "upgrade-coordinator": "Restarting the coordinator on the new release",
  "upgrade-convert":
    "Converting to the standard layout and restarting the Host daemon and coordinator on the new release",
  "upgrade-dev-build": "Building Dev's release from the new Host release",
  "upgrade-dev": "Moving Dev to the new release",
  "upgrade-guest-client": "Refreshing the installation client in Dev",
  "upgrade-verify": "Checking readiness and in-app updates",
  "upgrade-finish": "Finishing",
  "follow-check": "Checking the coordinator and Host releases",
  "follow-finish": "Finishing",
};

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Orders two Vorteo versions such as 26.11.103; null when either is not one. */
export function compareVersions(a, b) {
  try {
    return compareCalendarVersions(a, b);
  } catch {
    return null;
  }
}

/** The release a service link selects: its folder, commit and package version. */
export function linkedRelease(link) {
  let release;
  try {
    release = realpathSync(link);
  } catch {
    return null;
  }
  return {
    release,
    revision: releaseRevision(release),
    version: readJson(path.join(release, "package.json"))?.version ?? null,
  };
}

/** The installer journal of a finished or unfinished installation at `root`. */
function loadInstall(root) {
  const file = path.join(root, JOURNAL);
  const data = readJournal(file);
  if (!data?.plan?.paths)
    throw new InstallerError(
      `No installation journal in ${root}.`,
      "Pass the installation folder with --root.",
    );
  // A conversion that finished records the Host's standard link here last. A run killed just
  // before that left the older path, which the finished conversion's own record corrects.
  const converted = readJson(path.join(root, CONVERSION_JOURNAL));
  if (
    converted?.phase === "done" &&
    converted.installationId === data.installationId &&
    data.plan.paths.hostReleaseLink === converted.facts.oldLink
  )
    data.plan.paths.hostReleaseLink = converted.facts.newLink;
  return { file, data };
}

/** The release tag of an installed commit, when anything recorded it. */
function installedTag(install, revision) {
  if (!revision) return null;
  const history = install.data.outputs?.upgrades ?? [];
  const upgraded = history.findLast((item) => item.revision === revision)?.release;
  if (upgraded) return upgraded;
  // Upgrades from the interface record their release in the coordinator's journal.
  const journal = readJson(
    path.join(install.data.plan.paths.coordinatorState, "upgrades", "journal.json"),
  );
  const fromInterface = (journal?.upgrades ?? []).findLast(
    (item) => item.status === "succeeded" && item.sourceCommit === revision,
  )?.release;
  if (fromInterface) return fromInterface;
  const { plan } = install.data;
  // install.sh records the tag it installed; a test checkout records a commit instead.
  if (plan.revision === revision && plan.releaseVersion && !COMMIT.test(plan.releaseVersion))
    return plan.releaseVersion;
  return null;
}

/** Why the installer cannot upgrade this installation, or null. */
function unsupportedReason(install) {
  const { plan } = install.data;
  const config = readJson(plan.paths.coordinatorConfig);
  if (!install.data.completedAt)
    return {
      reason: "This installation never finished installing.",
      fix: "Rerun the installer to finish it, then upgrade.",
    };
  if (!config?.deployment)
    return {
      reason: "The coordinator configuration has no installer deployment record.",
      fix: "Run the installer with --repair, then rerun it.",
    };
  return null;
}

/** The current name and update policy, with the settings the target release can change. */
function currentSettings(plan, targetHasPolicy) {
  const name =
    readJson(path.join(plan.paths.coordinatorState, "installation-name.json"))?.name ?? "Vorteo";
  const settings = { name };
  if (targetHasPolicy) {
    const policy = readJson(path.join(plan.paths.coordinatorState, "update-policy.json"))?.policy;
    settings.updateMode = policy?.mode === "automatic" ? "automatic" : "manual";
    settings.updateChannel = policy?.channel === "beta" ? "beta" : "stable";
  }
  return settings;
}

/** What is installed at `root`, for detect, or undefined without a journal. Reads files only. */
export function describeInstalled(root) {
  let install;
  try {
    install = loadInstall(root);
  } catch {
    return undefined;
  }
  const { plan } = install.data;
  const host = linkedRelease(plan.paths.hostReleaseLink);
  const coordinator = linkedRelease(plan.paths.coordinatorReleaseLink);
  const upgrade = readJournal(path.join(root, UPGRADE_JOURNAL));
  return {
    version: host?.version ?? null,
    revision: host?.revision ?? null,
    release: installedTag(install, host?.revision),
    coordinator: coordinator
      ? { version: coordinator.version, revision: coordinator.revision }
      : null,
    ...(upgrade && !upgrade.completedAt
      ? { unfinishedUpgrade: { to: upgrade.plan.to, startedAt: upgrade.startedAt } }
      : {}),
  };
}

async function git(context, args, cwd) {
  return (await context.run(context.which("git") ?? "git", args, { cwd })).trim();
}

/** The version and update capability of `revision` in the source checkout. */
async function targetRelease(context, source, revision, release) {
  if (!COMMIT.test(revision ?? ""))
    throw new InstallerError("A 40-character revision is required.", "Pass --revision <commit>.");
  try {
    await git(context, ["cat-file", "-e", `${revision}^{commit}`], source);
  } catch {
    throw new InstallerError(
      `${source} does not hold commit ${revision}.`,
      `Rerun the installer; it fetches the release first. With --source, fetch main into that checkout (git -C ${source} fetch origin main), then rerun.`,
    );
  }
  let version = null;
  try {
    version = JSON.parse(await git(context, ["show", `${revision}:package.json`], source)).version;
  } catch {
    /* an unreadable manifest leaves the version unknown */
  }
  let updatePolicy = true;
  try {
    await git(context, ["cat-file", "-e", `${revision}:${RELEASE_UPDATES}`], source);
  } catch {
    updatePolicy = false;
  }
  let offlineDevUpdate = false;
  try {
    offlineDevUpdate = updatesOfflineDev(
      await git(context, ["show", `${revision}:${RELEASE_UPGRADES}`], source),
    );
  } catch {
    /* a release without that file cannot update Dev later */
  }
  return {
    revision,
    version,
    // Only a release tag names a release; a test checkout passes its commit instead.
    release: parseTag(release ?? "") ? release : null,
    updatePolicy,
    offlineDevUpdate,
  };
}

/**
 * newer: the target is a later release. older: it is earlier. same: Host and coordinator
 * already run it. different: same version number, another build. unfinished: an earlier
 * upgrade to this target stopped part way.
 */
export function compareInstalled(installed, target) {
  if (installed.unfinishedUpgrade?.to?.revision === target.revision) return "unfinished";
  if (installed.revision === target.revision && installed.coordinator?.revision === target.revision)
    return "same";
  const order = compareVersions(target.version, installed.version);
  if (order === 1) return "newer";
  if (order === -1) return "older";
  return "different";
}

const SETTING_KEYS = ["name", "updateMode", "updateChannel"];

/** The requested settings that differ from the current ones and the target can change. */
function changedSettings(current, requested = {}) {
  const changes = {};
  for (const key of SETTING_KEYS) {
    if (!(key in current) || requested[key] === undefined) continue;
    if (requested[key] !== current[key]) changes[key] = requested[key];
  }
  if (changes.name !== undefined && (!changes.name || changes.name.length > 64))
    throw new InstallerError(
      "The installation name must have 1 to 64 characters.",
      "Choose another name.",
    );
  if (changes.updateMode && !["manual", "automatic"].includes(changes.updateMode))
    throw new InstallerError("The update mode is manual or automatic.", "Choose one of them.");
  if (changes.updateChannel && !["stable", "beta"].includes(changes.updateChannel))
    throw new InstallerError("The update channel is stable or beta.", "Choose one of them.");
  return changes;
}

export function upgradeSteps({
  devContainer,
  upgrade,
  settings,
  restartCoordinator,
  conversion = false,
}) {
  if (!upgrade)
    return [
      ...(settings ? ["upgrade-settings"] : []),
      ...(restartCoordinator ? ["upgrade-coordinator", "upgrade-verify"] : []),
      "upgrade-finish",
    ];
  return [
    "upgrade-check",
    "upgrade-release",
    // Dev builds from the Host release before anything restarts.
    ...(devContainer ? ["upgrade-dev-build"] : []),
    "upgrade-snapshot",
    ...(settings ? ["upgrade-settings"] : []),
    // A conversion moves both services in one step, so it can take both back together.
    ...(conversion ? ["upgrade-convert"] : ["upgrade-host", "upgrade-coordinator"]),
    ...(devContainer ? ["upgrade-dev", "upgrade-guest-client"] : []),
    "upgrade-verify",
    "upgrade-finish",
  ];
}

function label(side) {
  if (side?.version) return `${side.version}${side.release ? ` (${side.release})` : ""}`;
  return side?.revision ? side.revision.slice(0, 12) : "an unknown release";
}

/** Said in the plan and at the end, so a Dev the upgrade never touches is not a surprise. */
const DEV_UNMANAGED =
  "Dev is not an installer-made deployment; it stays exactly as it is on its current build";

export function summarizeUpgrade(plan) {
  const lines = [];
  if (plan.upgrade) {
    lines.push(
      `Upgrade ${plan.paths.root} from ${label(plan.from)} to ${label(plan.to)}, in place`,
    );
    lines.push(
      `Build ${label(plan.to)} in ${plan.release}; the running release stays until the switch`,
    );
    lines.push("Take a snapshot first, restorable from Settings in the interface");
    lines.push(
      plan.devContainer
        ? "Restart the Host daemon and coordinator, then recreate Dev on the new image; running agent turns stop and agents resume later"
        : "Restart the Host daemon and coordinator; running agent turns stop and agents resume later",
    );
    if (plan.devUnmanaged) lines.push(DEV_UNMANAGED);
    if (plan.devContainer && plan.to.release && plan.offlineDevUpdate)
      lines.push(
        "Leave Dev untouched when it cannot be reached; the coordinator updates it once it reconnects and is idle",
      );
    lines.push(
      "Keep the identity, owner password, homes, agents, Projects folder, ports, routes and data",
    );
    if (plan.conversion) lines.push(...conversionSummary(plan.conversion));
  }
  const { settings } = plan;
  if (settings.name !== undefined) lines.push(`Rename the installation to "${settings.name}"`);
  if (settings.updateMode || settings.updateChannel)
    lines.push(
      `In-app updates: ${[settings.updateMode, settings.updateChannel].filter(Boolean).join(", ")}`,
    );
  if (plan.upgrade)
    lines.push(
      "If a step fails, that part returns to the previous release and a rerun resumes the upgrade",
    );
  return lines;
}

/** What the plan says, before the owner confirms, about leaving Host source updates. */
function conversionSummary(conversion) {
  const { seals, sessionHost, durableSetting } = conversion;
  return [
    ...(conversion.recovers
      ? [
          "An earlier run stopped part way through this conversion: first put back what it changed, restarting the services it changed or stopped",
        ]
      : []),
    "Convert this installation to the standard installer layout: it kept Host source updates from before the installer, and from this upgrade on the installer and the interface upgrade it like any other installation",
    `Move the Host to the standard link: select Host releases through ${conversion.newLink}, beside the releases the installer builds, and start the supervisor through it in ${conversion.hostServiceFile}. The old link ${conversion.oldLink} stays in place, unused, as do the releases in ${conversion.releaseRoot}`,
    ...(conversion.managedLauncher
      ? [
          `Remove the managed launcher settings: PASEO_MANAGED_RELEASE_LINK and PASEO_MANAGED_RELEASE_ROOT leave ${conversion.hostServiceFile}, so the Host starts releases the installer builds`,
        ]
      : []),
    ...(seals
      ? [
          `Turn release seals off: VORTEO_RELEASE_SEALS leaves ${[seals.host && conversion.hostServiceFile, seals.coordinator && conversion.coordinatorServiceFile].filter(Boolean).join(" and ") || "no service file"}${seals.configuration ? ", and releaseSeals leaves the coordinator configuration" : ""}. Releases already sealed stay as they are on disk`,
        ]
      : []),
    ...(sessionHost || durableSetting
      ? [
          `Remove the session host job (running agent sessions end)${sessionHost ? `: ${sessionHost.label} is stopped and ${sessionHost.file} is kept with the backups` : ""}${durableSetting ? `. The durable sessions setting ${durableSetting} is kept there too, so Host workers do not wait for a session host` : ""}`,
        ]
      : []),
    ...(conversion.clientConfig
      ? [
          `Set VORTEO_INSTALLATION_CLIENT_CONFIG to ${conversion.clientConfig} in ${conversion.hostServiceFile}`,
        ]
      : []),
    `Serve the interface from the installed release instead of ${conversion.webDirectory}, which stays on disk. Host source updates and static interface publication into that folder end here`,
    "Durable provider sessions end during the switch because the old session host job points at the legacy release link; turn them back on in Installation controls afterwards",
    `Stop the coordinator and the Host daemon together for the change. Each attempt keeps every file it replaces or removes in ${conversion.backups}; if either service does not become ready, everything goes back to the previous layout and release`,
  ];
}

/**
 * @returns {Promise<object>} what is installed, the target, how they compare, the current
 *   settings, and a plan when one is asked for and possible
 */
/**
 * Refuses a target that would drop a commit a source upgrade installed. Versions alone miss a
 * release tagged from a branch that lacks it, since every commit on main raises the version.
 */
async function refuseDroppingSourceUpgrade(context, installPlan, installed, target, source) {
  if (!installed.revision || installed.revision === target.revision) return;
  const journal = readJson(
    path.join(installPlan.paths.coordinatorState, "source-upgrades", "journal.json"),
  );
  const fromSource = (journal?.upgrades ?? []).some(
    (item) =>
      item.sourceCommit === installed.revision &&
      (item.steps ?? []).some((step) => step.name === "host" && step.status === "succeeded"),
  );
  if (!fromSource) return;
  const commit = installed.revision.slice(0, 12);
  // Without the commit, merge-base fails too, and would wrongly report that the target drops it.
  try {
    await git(context, ["cat-file", "-e", `${installed.revision}^{commit}`], source);
  } catch {
    throw new InstallerError(
      `${source} does not hold commit ${commit}, which a source upgrade installed, so the installer cannot check that ${label(target)} keeps it.`,
      `Fetch main into that checkout (git -C ${source} fetch origin main), then rerun.`,
    );
  }
  try {
    await git(
      context,
      ["merge-base", "--is-ancestor", installed.revision, target.revision],
      source,
    );
  } catch {
    throw new InstallerError(
      `${label(target)} does not contain commit ${commit}, which a source upgrade installed. Upgrading would drop it.`,
      "Fix forward: land the change on main and source-upgrade to it again, or wait for a release that includes it. Restore a snapshot from Settings only to recover damaged installation state.",
    );
  }
}

/**
 * What an upgrade's conversion will change, a refusal, or null without Host source updates.
 * A conversion an earlier run left part way cannot be inspected, since its files are between
 * two layouts: the plan repeats what that run recorded, and the run restores before it converts.
 */
async function plannedConversion(context, installPlan) {
  // One the machine has moved on from is set aside when the upgrade runs, not recovered.
  const open = openConversion(context.root, installPlan.installationId);
  if (open && !conversionDrift(installPlan, open).length) return { ...open.facts, recovers: true };
  return inspectSourceUpdateConversion({
    plan: installPlan,
    manager: createServiceManager(installPlan.services.manager, context),
    context,
  });
}

/**
 * `plan --upgrade --inspect`: every value the conversion reads, the lock and journal state, and
 * the plan or refusal that follows, as lines. Reads only; asks nothing and changes nothing.
 */
export async function describeUpgradeInspection(context, options) {
  const { data } = loadInstall(context.root);
  const lines = await describeConversionInputs({
    plan: data.plan,
    manager: createServiceManager(data.plan.services.manager, context),
    context,
  });
  const lockFile = path.join(context.root, "state", "upgrade.lock");
  const lock = existsSync(lockFile) ? lockState(lockFile) : null;
  let lockLine = "none";
  if (lock)
    lockLine = `process ${lock.pid}, ${lock.held ? "running" : "gone; the next run takes it over"}`;
  lines.push(`upgrade lock: ${lockLine}`);
  const journal = readJson(path.join(context.root, CONVERSION_JOURNAL));
  lines.push(
    `conversion journal: ${journal ? `attempt ${journal.attempt}, ${journal.phase}, reached "${journal.reached}"` : "none"}`,
  );
  let result;
  try {
    result = await createUpgradePlan(context, options);
  } catch (error) {
    return [
      ...lines,
      "",
      `Planning stopped: ${error.message}`,
      ...(error.fix ? [`Fix: ${error.fix}`] : []),
    ];
  }
  lines.push(
    "",
    `Installed ${label(result.installed)}, target ${label(result.target)}: ${result.comparison}.`,
  );
  if (result.unsupported)
    // Every refusal, so one run shows all that is left to settle.
    for (const refusal of result.refusals ?? [result.unsupported])
      lines.push(`The installer would refuse: ${refusal.reason}`, `Fix: ${refusal.fix}`);
  else if (result.summary)
    lines.push("The installer would:", ...result.summary.map((line) => `  - ${line}`));
  else lines.push("Nothing to change.");
  return lines;
}

export async function createUpgradePlan(
  context,
  { source, revision, release, settings: requested, settingsOnly = false },
) {
  const install = loadInstall(context.root);
  const { plan: installPlan } = install.data;
  const installed = describeInstalled(context.root);
  const sourceDirectory = path.resolve(source ?? installPlan.paths.source);
  const target = await targetRelease(context, sourceDirectory, revision, release);
  const comparison = compareInstalled(installed, target);
  const current = currentSettings(installPlan, target.updatePolicy);
  const report = { installed, target, comparison, settings: current };
  const unsupported = unsupportedReason(install);
  if (unsupported) return { ...report, unsupported };
  const upgrade = !settingsOnly && ["newer", "different", "unfinished"].includes(comparison);
  // Settings alone restart at most the coordinator, on the release it runs; only an upgrade
  // converts. Everything the conversion depends on is read here, before the owner is asked.
  const conversion = upgrade ? await plannedConversion(context, installPlan) : null;
  if (conversion?.refusal)
    return { ...report, unsupported: conversion.refusal, refusals: conversion.refusals };
  if (upgrade)
    await refuseDroppingSourceUpgrade(context, installPlan, installed, target, sourceDirectory);
  const settings = changedSettings(current, requested);
  const policyChanged = Boolean(settings.updateMode || settings.updateChannel);
  const hasSettings = Object.keys(settings).length > 0;
  if (!upgrade && !hasSettings) return report;
  // Settings alone apply to what runs now, so a policy change needs a running release
  // that reads it.
  if (!upgrade && policyChanged && comparison !== "same")
    throw new InstallerError(
      "Update settings need the coordinator to run a release that has them.",
      "Upgrade the installation first.",
    );
  const dev = await installedDevParticipation(installPlan);
  const plan = {
    version: PLAN_VERSION,
    kind: "upgrade",
    installationId: installPlan.installationId,
    createdAt: context.now().toISOString(),
    platform: context.platform,
    upgrade,
    from: { version: installed.version, revision: installed.revision, release: installed.release },
    to: { version: target.version, revision: target.revision, release: target.release },
    devContainer: dev.enabled,
    ...(dev.unmanaged ? { devUnmanaged: true } : {}),
    ...(dev.revision ? { devLifecycleRevision: dev.revision } : {}),
    ...(conversion ? { conversion } : {}),
    updatePolicy: target.updatePolicy,
    // Read from the target's own source, so an older tagged release never defers Dev.
    offlineDevUpdate: target.offlineDevUpdate,
    // Settings alone keep the release the coordinator runs now.
    release: upgrade
      ? path.join(installPlan.paths.host, "releases", target.revision)
      : linkedRelease(installPlan.paths.coordinatorReleaseLink).release,
    paths: {
      root: context.root,
      journal: path.join(context.root, UPGRADE_JOURNAL),
      source: sourceDirectory,
      work: path.join(context.root, "state", "upgrade-work"),
    },
    settings,
    steps: upgradeSteps({
      devContainer: dev.enabled,
      upgrade,
      settings: hasSettings,
      restartCoordinator: policyChanged,
      conversion: Boolean(conversion),
    }),
  };
  return { ...report, plan, summary: summarizeUpgrade(plan) };
}

// Steps -------------------------------------------------------------------------------

async function modules(s) {
  if (!s.context.upgradeModules) {
    const server = await loadServerModules(s.plan.release);
    const snapshots = await import(
      pathToFileURL(path.join(s.plan.release, SERVER_DIST, "execution-installation/snapshots.js"))
    );
    s.context.upgradeModules = { ...server, snapshots };
  }
  return s.context.upgradeModules;
}

const config = (s) =>
  s.effectiveConfig ?? JSON.parse(readFileSync(s.install.plan.paths.coordinatorConfig, "utf8"));
const interfaceJournal = (s) =>
  path.join(s.install.plan.paths.coordinatorState, "upgrades", "journal.json");
const UPGRADES_DIST = path.join(SERVER_DIST, "execution-installation", "release-upgrades.js");

/**
 * True when an interface upgrade that looks active can never finish: the coordinator runs
 * a release from before 26.11.300, whose upgrade journal refused the installer's Host build
 * ID so the upgrade stayed running, and no Host build it launched is still running.
 */
async function stuckInterfaceUpgrade(s) {
  const coordinator = linkedRelease(s.install.plan.paths.coordinatorReleaseLink);
  let code = "";
  try {
    code = readFileSync(path.join(coordinator.release, UPGRADES_DIST), "utf8");
  } catch {
    return false;
  }
  if (code.includes("installer-[0-9a-f]")) return false;
  return !(await hostBuildRunning(s));
}

const activeInterfaceUpgrades = (s) =>
  (readJson(interfaceJournal(s))?.upgrades ?? []).filter(
    (item) =>
      ["approved", "running"].includes(item.status) && !s.outputs.supersede?.includes(item.id),
  );

const sourceJournal = (s) =>
  path.join(s.install.plan.paths.coordinatorState, "source-upgrades", "journal.json");

function assertNoDetachedInstaller(s) {
  for (const file of [interfaceJournal(s), sourceJournal(s)]) {
    const unresolved = upgradeHistory(file)?.upgrades?.find(
      (item) =>
        item.private?.hostJobId === `installer-${item.id}` &&
        item.hostInstallerSettled !== true &&
        !item.steps?.some((step) => step.name === "host" && step.status === "succeeded"),
    );
    if (unresolved)
      throw new InstallerError(
        "A detached Host installer still owns release selection.",
        "Wait for Installation controls to reconcile its terminal outcome before another upgrade.",
      );
  }
}

/** A source upgrade of one commit from main, approved or running in the interface. */
const activeSourceUpgrade = (s) =>
  (readJson(sourceJournal(s))?.upgrades ?? []).find(
    (item) =>
      ["approved", "running"].includes(item.status) && !s.outputs.supersede?.includes(item.id),
  );

const SOURCE_UPGRADE_FIX =
  'Wait for it to finish. One that is only approved can be cancelled by the owner with POST /api/installation/owner/source-upgrades/<id>/decision and {"revision": "<revision>", "decision": "cancel"} from /api/installation/owner/source-upgrades/query; one already running cannot be cancelled. If the coordinator has been stopped for 10 minutes with no Host build or coordinator handoff running, rerun the installer: it then replaces the source upgrade.';

/** A coordinator journal untouched this long, with nothing running for it, is abandoned. */
const SOURCE_UPGRADE_STALE_MS = 10 * 60_000;

const regexpEscape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True while a process whose arguments match `pattern` (a pgrep -f regular expression) runs. */
async function processRunning(s, pattern) {
  try {
    await s.context.run("pgrep", ["-f", pattern]);
    return true;
  } catch {
    return false;
  }
}

/**
 * True while a Host release build for this installation runs, with or without --build-only:
 * the coordinator launches `host-release --build-only --root <root>` and
 * `host-release --root <root>` (release-upgrade-runtime.ts).
 */
const hostBuildPattern = (s) => `host-release.*--root ${regexpEscape(s.install.plan.paths.root)}`;
const hostBuildRunning = (s) => processRunning(s, hostBuildPattern(s));

/** A coordinator restarting itself through its handoff helper (coordinator-handoff.ts). */
const handoffPattern = (s) => `coordinator-handoff-main\\.js .*${regexpEscape(config(s).stateDir)}`;

/** `hold` says why the installer may not replace it, with its own fix when it has one. */
function refuseSourceUpgrade(s, hold) {
  const source = activeSourceUpgrade(s);
  if (source)
    throw new InstallerError(
      [
        `A source upgrade to commit ${String(source.sourceCommit).slice(0, 12)} started from the interface is ${source.status}.`,
        hold?.reason,
      ]
        .filter(Boolean)
        .join(" "),
      hold?.fix ?? SOURCE_UPGRADE_FIX,
    );
}

/**
 * Why an active source upgrade may still advance, or null when it never can, so the installer,
 * the recovery tool, may replace it: its journal has not changed for 10 minutes, no Host build
 * or coordinator handoff helper for this installation runs, and no coordinator answers health
 * for the same two minutes the coordinator step waits. A coordinator restarting through its
 * handoff fails the probe for up to two minutes, so one failed probe never counts.
 * @returns {Promise<{reason: string, fix?: string} | null>}
 */
async function sourceUpgradeHold(s) {
  let modified;
  try {
    modified = statSync(sourceJournal(s)).mtimeMs;
  } catch {
    return { reason: "Its record could not be read." };
  }
  if (s.context.now().getTime() - modified < SOURCE_UPGRADE_STALE_MS)
    return { reason: "Its record changed in the last 10 minutes." };
  const build = hostBuildPattern(s);
  if (await processRunning(s, build))
    return {
      reason: `A Host build for this installation is still running (pgrep -f '${build}' lists it).`,
      fix: "Wait for the build to finish. If it is hung, stop the process that command lists, then rerun the installer: it then replaces the source upgrade.",
    };
  const handoff = handoffPattern(s);
  if (await processRunning(s, handoff))
    return {
      reason: `A coordinator handoff for this installation is still running (pgrep -f '${handoff}' lists it).`,
    };
  try {
    await waitFor(
      s,
      () => coordinatorHealth(s, s.install.plan.ports.coordinator),
      COORDINATOR_READY_MS,
    );
    return { reason: "The coordinator is running and can still advance it." };
  } catch {
    return null;
  }
}

/** True when a coordinator journal has not changed for 10 minutes. */
function settled(s, file) {
  try {
    return s.context.now().getTime() - statSync(file).mtimeMs >= SOURCE_UPGRADE_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * How an interface upgrade's Dev step reads while it waits for Dev's agents to finish
 * (release-upgrades.ts). Releases 26.12.1003 to 26.12.1006 wait there for as long as Dev
 * cannot be reached, and their coordinator can neither cancel that upgrade nor start another.
 */
const DEV_WAIT = "Waiting for current Dev work";

/**
 * True when an interface upgrade has moved the Host and coordinator and only waits for Dev's
 * work, before it began replacing Dev. Ending it there undoes nothing and leaves Dev as it is.
 */
function waitsOnDev(item) {
  const steps = item.steps ?? [];
  const dev = steps.find((step) => step.name === "dev");
  return (
    item.status === "running" &&
    dev?.status === "running" &&
    String(dev.detail).startsWith(DEV_WAIT) &&
    item.private?.devReplacing !== true &&
    steps.every((step) => step === dev || ["succeeded", "skipped"].includes(step.status))
  );
}

const INTERFACE_UPGRADE_FIX =
  "Wait for it to finish or cancel it in Settings, then rerun the installer to resume.";
const DEV_WAIT_FIX = `${INTERFACE_UPGRADE_FIX} If it waits for a Dev that cannot be reached, rerun the installer for a tagged release whose coordinator updates an offline Dev later, once the upgrade has waited 10 minutes: the installer then replaces it and keeps its finished steps.`;

/** The upgrades the check found waiting on Dev, while they are still active. */
const replacedDevWaits = (s) =>
  (readJson(interfaceJournal(s))?.upgrades ?? []).filter(
    (item) =>
      ["approved", "running"].includes(item.status) &&
      s.outputs.supersedeDevWait?.includes(item.id),
  );

/**
 * Confirms that each upgrade to replace still waits on Dev, unchanged for 10 minutes, and that
 * Dev cannot be reached: with Dev in reach its agents are only busy and the upgrade can finish.
 */
async function reviewDevWaits(s) {
  const waits = replacedDevWaits(s);
  if (!waits.length) return;
  const upgrade = `The upgrade to ${waits[0].release} started from the interface`;
  if (!waits.every(waitsOnDev))
    throw new InstallerError(`${upgrade} no longer waits for Dev.`, INTERFACE_UPGRADE_FIX);
  if (!settled(s, interfaceJournal(s)))
    throw new InstallerError(
      `${upgrade} changed in the last 10 minutes.`,
      "Rerun the installer once it has waited on Dev for 10 minutes without a change.",
    );
  if (!(await devOffline(s)))
    throw new InstallerError(
      `${upgrade} can finish: Dev can be reached again.`,
      INTERFACE_UPGRADE_FIX,
    );
}

/**
 * A coordinator journal the installer is about to rewrite, or null when there is none yet. One
 * that exists and cannot be read is refused and left as it is: a fresh journal in its place
 * would erase the installation's upgrade history, and the coordinator cannot read it either.
 */
function upgradeHistory(file) {
  const damaged = (reason) =>
    new InstallerError(
      `The coordinator's upgrade history in ${file} cannot be read (${reason}). The installer left it as it is.`,
      "Repair that file or move it aside, then rerun the installer. With it moved aside, the coordinator starts an empty history.",
    );
  let journal;
  try {
    journal = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw damaged(error.message);
  }
  const records = journal?.upgrades ?? journal?.updates;
  if (!Array.isArray(records) || !records.every((item) => item && typeof item === "object"))
    throw damaged("it holds no list of upgrades");
  return journal;
}

/** A coordinator journal's records: `upgrades`, or `updates` in the Lab update journal. */
const recordsOf = (journal) => journal?.upgrades ?? journal?.updates ?? [];

/** True when the coordinator step rewrites the coordinator's journals (takeOver). */
const takesOver = (s) => Boolean(s.outputs.supersede?.length || s.outputs.devDeferred);

/**
 * Reads both coordinator journals in full before the installer rewrites them. Refuses unless
 * every approved or running upgrade is one the check chose to replace and each that waited on
 * Dev still does. Returns what identifies those upgrades: the takeover reviews again once the
 * coordinator has stopped, and goes ahead only when none ended, advanced or began meanwhile.
 */
function reviewTakeover(s) {
  assertNoDetachedInstaller(s);
  const active = [interfaceJournal(s), sourceJournal(s)].flatMap((file) =>
    (upgradeHistory(file)?.upgrades ?? [])
      .filter((item) => ["approved", "running"].includes(item.status))
      .map((item) => ({ source: file === sourceJournal(s), item })),
  );
  for (const { source, item } of active) {
    const upgrade = source
      ? `A source upgrade to commit ${String(item.sourceCommit).slice(0, 12)}`
      : `An upgrade to ${item.release}`;
    if (!s.outputs.supersede?.includes(item.id))
      throw new InstallerError(
        `${upgrade} started from the interface is ${item.status}.`,
        source ? SOURCE_UPGRADE_FIX : INTERFACE_UPGRADE_FIX,
      );
    if (s.outputs.supersedeDevWait?.includes(item.id) && !waitsOnDev(item))
      throw new InstallerError(
        `${upgrade} started from the interface no longer waits for Dev.`,
        INTERFACE_UPGRADE_FIX,
      );
  }
  return active
    .map(({ source, item }) =>
      JSON.stringify([source, item.id, item.revision ?? null, item.status]),
    )
    .sort();
}

/**
 * An interface upgrade approved while this one built would change the same links. Old
 * coordinators cannot be told to hold off, so each restart checks again first. Every restart
 * step calls this, so a journal the takeover could not rewrite safely stops the upgrade before
 * the Host daemon restarts.
 */
async function assertNoInterfaceUpgrade(s) {
  assertNoDetachedInstaller(s);
  assertNoLabUpdate(s);
  const [active] = activeInterfaceUpgrades(s);
  if (active)
    throw new InstallerError(
      `An upgrade to ${active.release} was started from the interface and is ${active.status}.`,
      INTERFACE_UPGRADE_FIX,
    );
  await reviewDevWaits(s);
  refuseSourceUpgrade(s);
  s.reviewedTakeover = takesOver(s) ? reviewTakeover(s) : undefined;
}

/**
 * The approved or running interface upgrades this upgrade replaces, with a note for the owner.
 * Two upgrades at once would fight over the links, so the interface's goes first unless it can
 * never finish (stuckInterfaceUpgrade) or only waits on Dev (`devWait`). The second kind is
 * replaced when Dev is still out of reach once the release is built (reviewDevWaits) and the
 * target's coordinator can update Dev later (devDeferred).
 */
async function replacedInterfaceUpgrades(s) {
  const active = activeInterfaceUpgrades(s);
  if (!active.length) return { active, devWait: false, note: "" };
  const { release, status } = active[0];
  if (await stuckInterfaceUpgrade(s))
    return {
      active,
      devWait: false,
      note: ` The stuck interface upgrade to ${release} is replaced.`,
    };
  const waits = active.every(waitsOnDev);
  if (waits && canDeferDev(s) && settled(s, interfaceJournal(s)))
    return {
      active,
      devWait: true,
      note: ` The interface upgrade to ${release} waits on Dev; it is replaced, keeping its finished steps, if Dev still cannot be reached.`,
    };
  throw new InstallerError(
    `An upgrade to ${release} started from the interface is ${status}.`,
    waits ? DEV_WAIT_FIX : INTERFACE_UPGRADE_FIX,
  );
}

async function check(s) {
  assertNoDetachedInstaller(s);
  const { install, context } = s;
  assertNoLabUpdate(s);
  const { active, devWait, note } = await replacedInterfaceUpgrades(s);
  const source = activeSourceUpgrade(s);
  if (source) {
    const hold = await sourceUpgradeHold(s);
    if (hold) refuseSourceUpgrade(s, hold);
  }
  const replaced = [...active, ...(source ? [source] : [])];
  if (replaced.length)
    s.journal.output({
      supersede: replaced.map((item) => item.id),
      ...(devWait ? { supersedeDevWait: active.map((item) => item.id) } : {}),
    });
  // Without Docker, Dev waits for the new coordinator when it can update Dev later; any other
  // target has to update Dev now.
  if (!canDeferDev(s)) refuseTouchingDev(s, false);
  if (s.plan.devContainer && !canDeferDev(s)) {
    try {
      await context.run(install.plan.executables.docker, [
        "info",
        "--format",
        "{{.ServerVersion}}",
      ]);
    } catch {
      throw new InstallerError(
        "Docker is not running, and Dev needs it for the upgrade.",
        "Start Docker, then rerun the installer.",
      );
    }
  }
  for (const link of [
    install.plan.paths.hostReleaseLink,
    install.plan.paths.coordinatorReleaseLink,
  ])
    if (!linkedRelease(link))
      throw new InstallerError(
        `${link} does not point at a release.`,
        "Run the installer with --repair, then rerun it.",
      );
  return { message: `Upgrading from ${label(s.plan.from)} to ${label(s.plan.to)}.${note}` };
}

/**
 * An upgrade may build from a checkout other than the installation's own source folder. The
 * installed commit is then fetched into that folder under its own ref, because a Lab starts its
 * live checkout there from the installed build. Not fatal: live dev readiness reports a commit
 * that is still missing, and the upgrade itself does not need it. One ref is kept per upgrade.
 */
async function recordInstalledSource(s) {
  const { plan, install, context } = s;
  const own = install.plan.paths.source;
  if (path.resolve(own) === path.resolve(plan.paths.source)) return null;
  if (!existsSync(path.join(own, ".git"))) return null;
  const revision = plan.to.revision;
  const ref = `refs/vorteo/installed/${revision}`;
  const gitPath = context.which("git") ?? install.plan.executables.git;
  try {
    // Fetching from a shallow build checkout needs --update-shallow. It is passed only when the
    // source folder is shallow already, because it would cut a full folder's history. A full
    // folder then gets no ref from a shallow checkout, which the check below reports.
    const shallow =
      (await context.run(gitPath, ["-C", own, "rev-parse", "--is-shallow-repository"])).trim() ===
      "true";
    await context.run(gitPath, [
      "-C",
      own,
      "fetch",
      "--no-tags",
      "--no-prune",
      ...(shallow ? ["--update-shallow"] : []),
      plan.paths.source,
      `+${revision}:${ref}`,
    ]);
    // Fails when the fetch left no ref behind.
    await context.run(gitPath, ["-C", own, "rev-parse", "--verify", "--quiet", ref]);
    return null;
  } catch {
    return ` The source folder ${own} could not record commit ${revision}; a Lab cannot start its live checkout until it holds that commit.`;
  }
}

async function releaseStep(s) {
  const { plan, install, context } = s;
  const marker = path.join(plan.release, ".installer-release.json");
  // Before the skip, so a resumed or prebuilt upgrade records its commit too.
  const unrecorded = await recordInstalledSource(s);
  if (readJson(marker)?.revision === plan.to.revision)
    return { skip: `The new release is already built.${unrecorded ?? ""}` };
  // A build that stopped part way leaves a folder without its marker; start it again.
  rmSync(plan.release, { recursive: true, force: true });
  const nodeDirectory = path.dirname(install.plan.executables.node);
  const tools = {
    npm: install.plan.executables.npm,
    git: context.which("git") ?? install.plan.executables.git,
  };
  await buildRelease({
    release: plan.release,
    revision: plan.to.revision,
    sourceDirectory: plan.paths.source,
    logDir: install.plan.paths.logs,
    runCommand: (command, args, options = {}) =>
      context.run(tools[command] ?? command, args, {
        ...options,
        env: { ...process.env, ...options.env, PATH: `${nodeDirectory}:${process.env.PATH ?? ""}` },
      }),
  });
  writeJson(marker, { revision: plan.to.revision, builtAt: context.now().toISOString() });
  excludeFromTimeMachine([plan.release], { platform: context.platform });
  return { message: `Built ${label(plan.to)} in ${plan.release}.${unrecorded ?? ""}` };
}

async function snapshot(s) {
  if (s.outputs.snapshotId) return { skip: `Snapshot ${s.outputs.snapshotId} already saved.` };
  const { snapshots } = await modules(s);
  const current = config(s);
  const root = snapshots.snapshotRoot(current);
  if (!root) return { skip: "This installation has no snapshot folder." };
  const store = snapshots.createInstallationSnapshots({
    root,
    sources: () => {
      const sources = snapshots.snapshotSources(current, s.install.plan.paths.coordinatorConfig);
      // Releases before this one copy Dev's home as a folder, which Linux keeps private.
      return snapshots.devHomeThroughContainer
        ? snapshots.devHomeThroughContainer(sources, {
            platform: s.install.plan.platform,
            docker: s.install.plan.executables.docker ?? null,
            container: s.install.outputs.instance ? `${s.install.outputs.instance}-paseo-1` : null,
          })
        : sources;
    },
    ports: { now: () => s.context.now(), ...snapshots.dockerSnapshotPorts },
  });
  const taken = await store.take({
    reason: "upgrade",
    ...(s.plan.to.release ? { release: s.plan.to.release } : {}),
    // A deferred Dev is not changed here; the coordinator snapshots it before its own update.
    ...((await devDeferred(s)) ? { offlineDev: true } : {}),
  });
  store.prune([taken.id]);
  s.journal.output({ snapshotId: taken.id });
  return { message: `Snapshot ${taken.id} saved; restore it from Settings if you need to.` };
}

async function settingsStep(s) {
  const { plan, install } = s;
  const state = install.plan.paths.coordinatorState;
  const done = [];
  if (plan.settings.name !== undefined) {
    writeJson(path.join(state, "installation-name.json"), { name: plan.settings.name });
    done.push(`named "${plan.settings.name}"`);
  }
  if (plan.settings.updateMode || plan.settings.updateChannel) {
    // The format of release-updates.ts createUpdatePolicyStore; the coordinator reads it
    // when it starts, which the next step does.
    const file = path.join(state, "update-policy.json");
    const policy = readJson(file)?.policy ?? {};
    const next = {
      mode: plan.settings.updateMode ?? (policy.mode === "automatic" ? "automatic" : "manual"),
      channel: plan.settings.updateChannel ?? (policy.channel === "beta" ? "beta" : "stable"),
    };
    writeJson(file, { version: 1, policy: next });
    done.push(`in-app updates ${next.mode} on the ${next.channel} channel`);
  }
  return { message: `Saved the settings: ${done.join(", ")}.` };
}

/**
 * Stops `service` and returns only once its manager confirms it no longer runs. The callers
 * edit files the service writes, so a stop that cannot be confirmed throws instead.
 */
const STOP_WAIT_POLLS = 180;

async function stopService(s, service) {
  const { manager } = s;
  await manager.stop(service);
  if (manager.kind !== "launchd") return;
  // launchd unloads after bootout returns, and bootstrapping the label sooner fails. It kills a
  // job that ignores the stop once its ExitTimeOut passes: 20 seconds by default, 30 in the
  // Host and session host definitions (launchd.mjs HOST_EXIT_TIMEOUT_SECONDS). The wait runs
  // past that, so one still loaded at its end has not stopped.
  for (let wait = 0; await manager.isRegistered(service); wait += 1) {
    if (wait === STOP_WAIT_POLLS)
      throw new Error("launchd still had it loaded 45 seconds after the stop");
    await s.context.sleep(250);
  }
}

/**
 * Returns a service to `previous`, the release it ran before a failed switch, and says how
 * that went. `undo` reverses what the switch changed while the service was stopped; it runs
 * with the service stopped again, so neither release's process rewrites what it puts back.
 * When that stop cannot be confirmed or `undo` fails, the change stays and the service still
 * starts: a rerun of the step makes the same change again.
 */
async function returnService(s, { link, service, ready, previous, undo, name, target }) {
  const { manager } = s;
  if (!previous && !undo) return "";
  try {
    if (previous) {
      await s.beforeSwitch?.(name);
      const selected = realpathSync(link);
      if (selected !== target)
        throw new Error(
          `The ${name} release link now selects ${path.basename(selected)} and was left in place.`,
        );
      pointLink(link, previous);
    }
    let kept;
    if (undo) {
      try {
        await stopService(s, service);
        undo();
      } catch (error) {
        kept = error;
      }
    }
    // A stop that succeeded before the failure left launchd without the job.
    if (await manager.isRegistered(service)) await manager.restart(service);
    else await manager.start(service);
    await ready();
    const runs = previous ? ` It runs ${previous} again.` : "";
    return kept
      ? `${runs} What the switch changed while it was stopped was not put back (${kept.message.replace(/\.$/, "")}).`
      : runs;
  } catch (rollbackError) {
    return ` Returning it to ${previous ?? "its state before the switch"} failed too (${rollbackError.message}); run the installer with --repair.`;
  }
}

/**
 * Points `link` at the new release and restarts `service`, remembering the previous
 * release once. When `ready` fails, the link and service go back and the step fails.
 * `between` runs while the service is stopped, instead of a plain restart, and `undo`
 * reverses it when the switch fails.
 */
async function switchService(s, { link, service, output, ready, name, between, undo }) {
  const { plan, journal, manager } = s;
  // Compared resolved: a home or temporary folder can itself sit behind a symlink.
  const target = realpathSync(plan.release);
  const current = realpathSync(link);
  if (!s.outputs[output] && current !== target) journal.output({ [output]: current });
  const previous = s.outputs[output];
  // Last checks run before the link moves: a refusal after it would restart the service.
  await s.beforeSwitch?.(name);
  switching += 1;
  // True once the stop is confirmed and `between` may have changed something to undo.
  let stopped = false;
  try {
    pointLink(link, plan.release);
    s.beforeRestart?.(name);
    if (between) {
      await stopService(s, service);
      stopped = true;
      between();
      await manager.start(service);
    } else await manager.restart(service);
    await ready();
  } catch (error) {
    const restored = await returnService(s, {
      link,
      service,
      ready,
      previous: previous && previous !== target ? previous : undefined,
      undo: stopped ? undo : undefined,
      name,
      target,
    });
    throw new InstallerError(
      `The ${name} did not become ready on ${label(plan.to)}: ${error.message.replace(/\.$/, "")}.${restored}`,
      // A refused takeover says what to do about the upgrade that stopped it.
      error.fix ??
        `Its logs are in ${s.install.plan.paths.logs}. Fix the problem, then rerun the installer to resume the upgrade.`,
      { cause: error },
    );
  } finally {
    // The terminal closed during the switch, which has now finished either way. The run
    // exits once the step is journaled (exitAfterHangup), so a rerun never repeats it.
    switching -= 1;
  }
}

/**
 * Ends the process after a deferred hangup, called by runSteps once a step is journaled.
 * Exiting earlier would leave a finished switch recorded as unfinished, and the rerun would
 * restart that service again, interrupting the Host's agents a second time after a Host switch.
 */
function exitAfterHangup() {
  if (!switching && hungUp) process.exit(129);
  return false;
}

async function waitFor(s, probe, timeoutMs) {
  const deadline = Date.now() + (s.context.readyTimeoutMs ?? timeoutMs);
  let last;
  for (;;) {
    try {
      return await probe();
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw last;
    await s.context.sleep(s.context.readyTimeoutMs ? 10 : 1000);
  }
}

function assertSupportedDevParticipation(s) {
  if (s.plan.devLifecycleRevision && !existsSync(path.join(s.plan.release, effectiveConfigModule)))
    throw new InstallerError(
      "The target release does not support the current Dev participation setting.",
      "Choose a release that supports optional Dev environments.",
    );
}

/** Waits until the Host daemon answers its status over the pinned connection. */
async function hostReady(s, current) {
  const { connectInstallationDaemon } = await modules(s);
  return waitFor(
    s,
    async () => {
      const client = await connectInstallationDaemon(current, "host");
      try {
        await client.getDaemonStatus({ timeout: 5000 });
      } finally {
        await client.close();
      }
    },
    COORDINATOR_READY_MS,
  );
}

/** What the companion refresh needs to know about this installation. */
function companionScope(s, current) {
  const { paths, executables } = s.install.plan;
  return {
    release: s.plan.release,
    home: s.context.home,
    installRoot: s.context.root,
    hostRoot: paths.host,
    hostHome: paths.hostHome,
    hostReleaseLink: paths.hostReleaseLink,
    coordinatorReleaseLink: paths.coordinatorReleaseLink,
    node: executables.node,
    coordinatorConfig: current,
    verifyTimeoutMs: s.context.brokerVerifyTimeoutMs,
  };
}

/**
 * Keeps, for the last line of the upgrade, every preview broker a refresh did not bring to
 * this release or could not confirm. `brokers` replaces what was kept for the same folders.
 */
function recordBrokerWarnings(s, brokers) {
  const kept = (s.outputs.brokerWarnings ?? []).filter(
    (warning) => !brokers.some((entry) => entry.root === warning.root),
  );
  s.journal.output({
    brokerWarnings: [
      ...kept,
      ...brokers
        .filter((entry) => entry.warning)
        .map(({ root, status, message }) => ({ root, status, message })),
    ],
  });
}

/**
 * Refreshes the brokers a coordinator pin held back while the coordinator still ran the
 * release that pin's code is in. The coordinator has just moved, so such a pin is stale now.
 */
function refreshBrokersHeldByPins(s) {
  const held = (s.outputs.brokerWarnings ?? []).filter(
    (warning) => warning.status === "skipped-pinned",
  );
  if (held.length === 0) return "";
  try {
    const brokers = refreshInstalledPreviewBrokers(companionScope(s, config(s))).filter((entry) =>
      held.some((warning) => warning.root === entry.root),
    );
    recordBrokerWarnings(s, brokers);
    const said = brokers.map((entry) => entry.message).filter(Boolean);
    return said.length > 0 ? ` ${said.join(" ")}` : "";
  } catch (error) {
    return ` Preview brokers could not be checked again (${error instanceof Error ? error.message : String(error)}).`;
  }
}

/** Points the installed `vorteo` command and companions at the Host's release link. */
function refreshHostCompanions(s, current) {
  const { paths, executables } = s.install.plan;
  const commandMessage = installCommand({
    home: s.context.home,
    root: s.context.root,
    source: paths.hostReleaseLink,
    node: executables.node,
    env: s.context.env,
    platform: s.context.platform,
  });
  const companions = refreshInstalledCompanions(companionScope(s, current));
  recordBrokerWarnings(s, companions.brokers);
  return `${commandMessage}${companions.summary ? ` ${companions.summary}` : ""}`;
}

async function hostStep(s) {
  assertSupportedDevParticipation(s);
  assertSessionHostReleaseSupported({
    coordinatorService: s.install.plan.services.coordinator,
    manager: s.manager,
    release: s.plan.release,
  });
  await assertNoInterfaceUpgrade(s);
  const current = config(s);
  await switchService(s, {
    link: s.install.plan.paths.hostReleaseLink,
    service: s.install.plan.services.host,
    output: "previousHost",
    name: "Host daemon",
    ready: () => hostReady(s, current),
  });
  return {
    message: `The Host daemon runs ${label(s.plan.to)}. ${refreshHostCompanions(s, current)}`,
  };
}

async function coordinatorHealth(s, port) {
  const response = await s.context.fetch(`http://127.0.0.1:${port}/api/installation/health`, {
    signal: AbortSignal.timeout(3000),
  });
  const body = await response.json();
  if (!response.ok || body.installationId !== s.install.plan.installationId)
    throw new Error("the coordinator answered for another installation");
  return body;
}

/**
 * Ends the upgrades `ids` name in one coordinator journal, which is written only when one of
 * them was still active. With `keep` they only waited on Dev: each ends as the coordinator's
 * own "cancel remaining steps" does, its finished steps standing.
 */
function supersedeIn(file, ids, detail, keep) {
  const journal = upgradeHistory(file);
  const ended = (journal?.upgrades ?? []).filter(
    (item) => ids.includes(item.id) && ["approved", "running"].includes(item.status),
  );
  if (!ended.length) return;
  for (const item of ended) {
    item.status = keep ? "cancelled" : "failed";
    item.detail = keep ? `${detail} Completed steps were kept.` : detail;
    // The coordinator offers to retry a failed upgrade that kept its wait.
    delete item.safeWait;
    for (const step of item.steps ?? [])
      if (["pending", "running"].includes(step.status))
        Object.assign(step, { status: keep ? "skipped" : "failed", detail: item.detail });
  }
  writeJson(file, journal);
}

/** Ends replaced interface and source upgrades while the coordinator is stopped. */
function supersede(s, ids, keep = false) {
  const detail = `Replaced by the installer's upgrade to ${label(s.plan.to)}.`;
  for (const file of [interfaceJournal(s), sourceJournal(s)]) supersedeIn(file, ids, detail, keep);
}

/**
 * Records this upgrade in the coordinator's journal as one that moved the Host and left an
 * offline Dev for later (release-upgrades.ts deferredDev). The new coordinator reads it when it
 * starts and updates Dev itself once Dev reconnects and is idle, so the record must pass that
 * journal's schema.
 *
 * A record already there under this upgrade's ID is from an earlier run of the step. It stands
 * once a coordinator has saved it, which gives it a new revision: that coordinator advanced or
 * finished the catch-up. One that still has the installer's revision is written again. It may
 * have lost `deferredDev`: after a failed switch that could not take the record back, a previous
 * coordinator that does not know the key writes the journal without it, and no coordinator
 * would then ever update Dev.
 */
function recordDeferredDev(s) {
  const { plan, outputs } = s;
  const file = interfaceJournal(s);
  // Only a journal that does not exist yet is started here; a damaged one is refused.
  const journal = upgradeHistory(file) ?? { version: 1, upgrades: [] };
  const existing = journal.upgrades.find((item) => item.id === outputs.devCatchUp);
  if (existing && existing.revision !== outputs.devCatchUpRevision) return;
  const now = s.context.now().toISOString();
  const done = (name, detail) => ({
    name,
    status: "succeeded",
    detail,
    startedAt: now,
    finishedAt: now,
  });
  const snapshotId = /^\d{8}T\d{6}(?:\d{3})?Z(?:-\d+)?$/.test(outputs.snapshotId ?? "")
    ? outputs.snapshotId
    : undefined;
  const record = {
    id: outputs.devCatchUp,
    revision: outputs.devCatchUpRevision,
    release: plan.to.release,
    sourceCommit: plan.to.revision,
    previousCommit: COMMIT.test(plan.from.revision ?? "") ? plan.from.revision : null,
    createdAt: now,
    status: "succeeded",
    detail: `Host upgraded to ${plan.to.release} by the installer. Dev will update when it reconnects and is idle.`,
    approvedAt: now,
    ...(snapshotId ? { snapshotId } : {}),
    steps: [
      snapshotId
        ? done("snapshot", `Snapshot ${snapshotId} saved.`)
        : { name: "snapshot", status: "skipped", detail: "No snapshot was taken." },
      done("fetch", `Built ${plan.to.release} with the installer.`),
      done("host", `The Host runs ${plan.to.revision.slice(0, 12)}.`),
      done("coordinator", `The coordinator runs ${plan.to.revision.slice(0, 12)}.`),
      {
        name: "dev",
        status: "skipped",
        detail: "Dev is unreachable. It will update automatically when online and idle.",
        finishedAt: now,
      },
    ],
    origin: "owner",
    private: {},
    deferredDev: "offline",
  };
  if (existing) journal.upgrades.splice(journal.upgrades.indexOf(existing), 1, record);
  else journal.upgrades.push(record);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeJson(file, journal);
}

/** A coordinator journal's bytes and times, or only its path when it does not exist. */
function journalCopy(file) {
  try {
    const { atime, mtime } = statSync(file);
    return { file, data: readFileSync(file), atime, mtime };
  } catch (error) {
    if (error.code === "ENOENT") return { file };
    throw error;
  }
}

/**
 * What the installer changes in the coordinator's journals, done while no coordinator runs to
 * rewrite them: it ends the upgrades it replaces and hands a deferred Dev to the new coordinator.
 * Nothing is written unless both journals still hold exactly the upgrades reviewed before the
 * coordinator stopped, which had its last chance to end, advance or start one as it did.
 */
function takeOver(s) {
  if (reviewTakeover(s).join() !== s.reviewedTakeover?.join())
    throw new Error("an upgrade started from the interface changed while the coordinator stopped");
  const { supersede: ids = [], supersedeDevWait: waits = [] } = s.outputs;
  // An upgrade that could never finish stays ended even when the switch fails, as it always
  // has: no coordinator may resume it and move the Host back to its older target.
  supersede(
    s,
    ids.filter((id) => !waits.includes(id)),
  );
  // What follows only holds once the new coordinator runs, so a failed switch takes it back.
  s.takenOver = [interfaceJournal(s), sourceJournal(s)].map((file) => ({
    before: journalCopy(file),
  }));
  supersede(s, waits, true);
  if (s.outputs.devDeferred) recordDeferredDev(s);
  for (const taken of s.takenOver) taken.after = journalCopy(taken.before.file);
}

/** The statuses of which the coordinator admits one upgrade at a time (upgradeIsActive). */
const ADMITTED = new Set(["pending", "approved", "running"]);
const sameBytes = (a, b) => (a && b ? a.equals(b) : a === b);
const recordsIn = (bytes) => (bytes ? recordsOf(JSON.parse(String(bytes))) : []);

/**
 * Takes back the cancelled Dev waits and the deferred Dev record when the new coordinator does
 * not become ready. The previous coordinator then waits on Dev as before, and no record claims
 * a finished upgrade to a release that never ran. The new coordinator ran for a moment and may
 * have written its journals, so:
 * - a journal the takeover did not change is not written;
 * - a journal nothing wrote since goes back as it was, times too: the rerun reads them for the
 *   10-minute rule;
 * - in any other, only the records the takeover wrote go back, and each only while it still has
 *   the revision and status the takeover gave it. A record the coordinator added, advanced or
 *   dropped is the coordinator's and stays as it is. A wait also stays cancelled, its finished
 *   steps kept, when the coordinator has taken on another upgrade since: it admits one at a
 *   time, and the later decision is the one that holds.
 */
function undoTakeover(s) {
  for (const { before, after } of s.takenOver ?? []) {
    const { file, data, atime, mtime } = before;
    const now = journalCopy(file).data;
    // A takeover that failed part-way wrote with no coordinator running since.
    const wrote = after ? after.data : now;
    if (sameBytes(wrote, data)) continue;
    if (sameBytes(now, wrote)) {
      if (data === undefined) rmSync(file, { force: true });
      else {
        privateWrite(file, data);
        utimesSync(file, atime, mtime);
      }
      continue;
    }
    const journal = upgradeHistory(file);
    if (!journal) continue;
    const records = recordsOf(journal);
    const was = new Map(recordsIn(data).map((item) => [item.id, item]));
    let changed = false;
    for (const mine of recordsIn(wrote)) {
      const original = was.get(mine.id);
      if (JSON.stringify(original) === JSON.stringify(mine)) continue;
      const index = records.findIndex(
        (item) =>
          item.id === mine.id && item.revision === mine.revision && item.status === mine.status,
      );
      if (index < 0) continue;
      const competes =
        ADMITTED.has(original?.status) &&
        records.some((item, at) => at !== index && ADMITTED.has(item.status));
      if (competes) continue;
      records.splice(index, 1, ...(original ? [original] : []));
      changed = true;
    }
    if (changed) writeJson(file, journal);
  }
  delete s.takenOver;
}

/**
 * Waits for a coordinator that is ready and stays up: a process other than `before`, the one
 * that answered before the restart, and not fenced by a coordinator update.
 */
async function coordinatorReady(s, port, before) {
  // As coordinator-handoff.ts waitForCoordinator. A fenced one answers without a top-level pid.
  const pid = await waitFor(
    s,
    async () => {
      const health = await coordinatorHealth(s, port);
      if (typeof health.pid !== "number" || health.bootstrap?.fenced)
        throw new Error("the coordinator answers but is not ready");
      if (before !== null && health.pid === before)
        throw new Error("the previous coordinator is still answering");
      return health.pid;
    },
    COORDINATOR_READY_MS,
  );
  // The same process must still answer a little later; launchd restarts one that crashes.
  await s.context.sleep(s.context.readyTimeoutMs ? 10 : COORDINATOR_STABLE_MS);
  // A busy coordinator may miss one probe; only a new pid, a fence or silence fails it.
  let again;
  for (let attempt = 0; attempt < 3 && !again; attempt += 1) {
    try {
      again = await coordinatorHealth(s, port);
    } catch {
      if (attempt < 2) await s.context.sleep(s.context.readyTimeoutMs ? 1 : 2_000);
    }
  }
  if (again?.pid !== pid || again.bootstrap?.fenced)
    throw new Error("the coordinator stopped answering after it started");
}

async function coordinatorStep(s) {
  assertSupportedDevParticipation(s);
  await assertNoInterfaceUpgrade(s);
  if ((await devDeferred(s)) && !s.outputs.devCatchUp)
    s.journal.output({
      devCatchUp: s.context.randomId(),
      devCatchUpRevision: s.context.randomId(),
    });
  const port = s.install.plan.ports.coordinator;
  let before = null;
  try {
    before = (await coordinatorHealth(s, port)).pid ?? null;
  } catch {
    /* not running; any answer after the restart is the new one */
  }
  await switchService(s, {
    link: s.install.plan.paths.coordinatorReleaseLink,
    service: s.install.plan.services.coordinator,
    output: "previousCoordinator",
    name: "coordinator",
    // A stuck interface upgrade would resume in the new coordinator and move the Host back
    // to its older target. End it while no coordinator runs to rewrite the journal.
    ...(takesOver(s) ? { between: () => takeOver(s), undo: () => undoTakeover(s) } : {}),
    ready: () => coordinatorReady(s, port, before),
  });
  return { message: `The coordinator runs ${label(s.plan.to)}.${refreshBrokersHeldByPins(s)}` };
}

// Conversion from Host source updates ---------------------------------------------------
//
// An installation adopted from before the installer could keep `sourceUpdates`: its Host
// then moved only through the coordinator's Host source updates, which built releases in
// their own root, published the interface to their own folder and could start the Host
// through a launcher that accepts only those releases. Its first upgrade here converts it
// to the layout every other installation has, in one step that moves both services:
//
//   1. Inspect again, refuse while the coordinator drives other work, and write both new
//      files beside their backups in this attempt's folder: the configuration, read with the
//      target release's own reader, and the Host launcher, read back through plutil.
//   2. Journal the attempt (state/conversion.json): the hash of each file before and after,
//      where the links pointed, and each mutation as it is about to start.
//   3. Stop the coordinator, then the Host. The configuration is written only while no
//      coordinator runs, since a coordinator reads it when it starts and saves it again for a
//      settings change; the launcher and the Host's link change only while no supervisor
//      runs, since a managed supervisor refuses a release outside its root.
//   4. Write the launcher, select the release through the standard link, start the Host and
//      wait for it; write the configuration, move the coordinator's link, start the
//      coordinator and wait for it. The old Host link is never repointed.
//
// When either service does not become ready, both stop again and everything goes back
// (restoreConversion). A run that was killed leaves the journal open, and the next run does
// the same before any step, from the journal alone: it compares each file and link with what
// the journal recorded, so it is right wherever the kill landed.

const CONFIG_MODULE = path.join(SERVER_DIST, "execution-installation", "config.js");

/** `release`'s own configuration reader, which its coordinator runs on the file at startup. */
async function configReader(s, release) {
  if (s.context.configReader) return s.context.configReader;
  const module = await import(pathToFileURL(path.join(release, CONFIG_MODULE)));
  return module.readInstallationConfig;
}

const conversionFile = (root) => path.join(root, CONVERSION_JOURNAL);

/** The conversion a run started and neither finished nor took back, or null. */
function openConversion(root, installationId) {
  const record = readJson(conversionFile(root));
  return record?.phase === "intent" && record.installationId === installationId ? record : null;
}

/** Where a symlink points, as written, or null when nothing is there. */
function linkTarget(link) {
  try {
    return lstatSync(link).isSymbolicLink() ? readlinkSync(link) : "";
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function resolvedLink(link) {
  try {
    return realpathSync(link);
  } catch {
    return null;
  }
}

const hashOf = (file) => {
  const { data } = journalCopy(file);
  return data ? sha256(data) : null;
};

/**
 * Inspects once more, then writes this attempt's backups and both converted files into its own
 * folder and returns the journal record with the bytes to install. Nothing the installation
 * runs on has changed when this returns or throws. Each attempt has its own folder, so a
 * backup is always of what that attempt replaced, and earlier attempts keep theirs.
 */
async function prepareConversion(s) {
  const { plan, install, manager, context } = s;
  const { paths } = install.plan;
  const facts = await inspectSourceUpdateConversion({ plan: install.plan, manager, context });
  if (!facts)
    throw new InstallerError(
      `${paths.coordinatorConfig} no longer has the Host source updates this upgrade planned to convert.`,
      "Rerun the installer to plan the upgrade again.",
    );
  if (facts.refusal) throw new InstallerError(facts.refusal.reason, facts.refusal.fix);
  // Work the coordinator drives, which stopping it would strand.
  const conflict = await coordinatorLifecycleConflict(s);
  if (conflict)
    throw new InstallerError(
      `${conflict} The installation was not converted.`,
      "Wait for it to finish or cancel it in Installation controls, then rerun the installer to resume.",
    );
  if (!existsSync(path.join(plan.release, WEB_DIST, "index.html")))
    throw new InstallerError(
      `${plan.release} has no built interface in ${WEB_DIST}, which the converted installation serves.`,
      "Report this message; the installation was not changed.",
    );
  const attempt = (readJson(conversionFile(context.root))?.attempt ?? 0) + 1;
  const stamp = context.now().toISOString().replace(/[-:.]/g, "");
  const folder = path.join(facts.backups, `attempt-${attempt}-${stamp}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const keep = (file) => {
    const bytes = readFileSync(file);
    const backup = path.join(folder, path.basename(file));
    // On disk before the journal names it and long before the file it protects changes.
    durableWrite(backup, bytes);
    return { path: file, backup, before: sha256(bytes) };
  };
  const files = { config: keep(paths.coordinatorConfig), hostService: keep(facts.hostServiceFile) };
  const candidate = path.join(folder, `converted-${path.basename(paths.coordinatorConfig)}`);
  writeJson(
    candidate,
    convertedCoordinatorConfig(JSON.parse(readFileSync(files.config.backup, "utf8")), {
      newLink: facts.newLink,
      coordinatorReleaseLink: paths.coordinatorReleaseLink,
    }),
  );
  try {
    (await configReader(s, plan.release))(candidate);
  } catch (error) {
    throw new InstallerError(
      `The converted coordinator configuration is invalid for ${label(plan.to)}: ${error.message}`,
      `Report this message; ${paths.coordinatorConfig} is unchanged.`,
      { cause: error },
    );
  }
  const nextConfig = readFileSync(candidate);
  let nextHost;
  try {
    nextHost = await writeConvertedHostService(context, facts, {
      source: files.hostService.backup,
      target: path.join(folder, `converted-${path.basename(facts.hostServiceFile)}`),
    });
  } catch (error) {
    throw new InstallerError(
      `The Host service file could not be converted: ${error.message.replace(/\.$/, "")}.`,
      `Report this message; ${facts.hostServiceFile} is unchanged.`,
      { cause: error },
    );
  }
  files.config.after = sha256(nextConfig);
  files.hostService.after = sha256(nextHost);
  let nextCoordinator;
  if (facts.seals?.coordinator) {
    files.coordinatorService = keep(facts.coordinatorServiceFile);
    try {
      nextCoordinator = await writeUnsealedService(context, {
        source: files.coordinatorService.backup,
        target: path.join(folder, `converted-${path.basename(facts.coordinatorServiceFile)}`),
      });
    } catch (error) {
      throw new InstallerError(
        `The coordinator service file could not be converted: ${error.message.replace(/\.$/, "")}.`,
        `Report this message; ${facts.coordinatorServiceFile} is unchanged.`,
        { cause: error },
      );
    }
    files.coordinatorService.after = sha256(nextCoordinator);
  }
  // Removed, not rewritten: after the change these files are absent.
  if (facts.sessionHost)
    files.sessionHostService = { ...keep(facts.sessionHost.file), after: null };
  if (facts.durableSetting) files.durableSetting = { ...keep(facts.durableSetting), after: null };
  const record = {
    version: 1,
    installationId: install.plan.installationId,
    attempt,
    phase: "intent",
    startedAt: context.now().toISOString(),
    reached: "prepared",
    release: plan.release,
    to: plan.to,
    folder,
    facts,
    previous: {
      host: realpathSync(facts.oldLink),
      coordinator: realpathSync(paths.coordinatorReleaseLink),
    },
    files,
    ...(facts.sessionHostState
      ? {
          sessionHostState: {
            path: facts.sessionHostState,
            kept: path.join(folder, "session-host"),
          },
        }
      : {}),
  };
  return { record, nextConfig, nextHost, nextCoordinator };
}

/** Writes the conversion journal so that a power cut leaves the old one or the new one. */
function saveConversion(root, record) {
  durableWrite(conversionFile(root), JSON.stringify(record, null, 2) + "\n");
}

/** A path in `folder` that no file has yet, so nothing kept there is ever overwritten. */
function unusedPath(folder, name) {
  for (let count = 1; ; count += 1) {
    const candidate = path.join(folder, count === 1 ? name : `${count}-${name}`);
    if (!existsSync(candidate)) return candidate;
  }
}

/**
 * What is no longer as `record`'s attempt left it, among the things that attempt journaled it
 * was about to change: each file must be the one it found or the one it wrote, each link must
 * select what it selected before or the release the attempt installed. Anything else means the
 * installation moved on after that run died, for example through an upgrade from the
 * interface, and undoing the attempt now would undo that too.
 */
function conversionDrift(installPlan, record) {
  const { facts, files, previous, mutations = {} } = record;
  const target = resolvedLink(record.release);
  const drift = [];
  for (const key of Object.keys(files)) {
    const now = hashOf(files[key].path);
    if (mutations[key] && now !== files[key].before && now !== (files[key].after ?? null))
      drift.push(`${files[key].path} is neither the file that run found nor what it left`);
  }
  const moved = (link, allowed) => {
    const now = resolvedLink(link);
    if (!allowed.includes(now)) drift.push(`${link} selects ${now ?? "nothing"}`);
  };
  if (mutations.coordinatorLink)
    moved(installPlan.paths.coordinatorReleaseLink, [previous.coordinator, target]);
  if (mutations.hostLink)
    moved(facts.newLink, [target, facts.newLink === facts.oldLink ? previous.host : null]);
  return drift;
}

/** Throws, before anything stops, unless every backup a restore would install is intact. */
function assertBackups(record) {
  for (const key of Object.keys(record.files)) {
    const { path: file, backup, before } = record.files[key];
    if (!record.mutations?.[key] || hashOf(file) === before) continue;
    if (hashOf(backup) !== before)
      throw new InstallerError(
        `${backup}, the copy kept of ${file} from before the conversion, is missing or damaged.`,
        `Nothing was stopped or changed. Put ${file} back by hand from another copy, or report this message.`,
      );
  }
  for (const copy of (record.takeover ?? []).flatMap((taken) => [taken.before, taken.after]))
    if (copy && !existsSync(copy))
      throw new InstallerError(
        `${copy}, a copy kept of the coordinator's upgrade history, is missing.`,
        "Nothing was stopped or changed. Report this message.",
      );
}

/**
 * Keeps what a takeover changed in the coordinator's journals (takeOver) in the attempt's
 * folder and names it in the conversion journal, so a later run can take it back too.
 */
function journalTakeover(s, record) {
  record.takeover = (s.takenOver ?? []).map(({ before, after }, index) => {
    const keep = (copy, tag) => {
      if (!copy?.data) return null;
      const file = path.join(
        record.folder,
        `takeover-${tag}-${index}-${path.basename(before.file)}`,
      );
      durableWrite(file, copy.data);
      return file;
    };
    return {
      file: before.file,
      before: keep(before, "before"),
      atime: before.atime ?? null,
      mtime: before.mtime ?? null,
      after: keep(after, "after"),
    };
  });
}

/** The takeover a journal recorded, in the form undoTakeover reads. */
function journaledTakeover(record) {
  return (record.takeover ?? []).map((taken) => {
    const entry = { before: { file: taken.file } };
    if (taken.before)
      Object.assign(entry.before, {
        data: readFileSync(taken.before),
        atime: new Date(taken.atime),
        mtime: new Date(taken.mtime),
      });
    if (taken.after) entry.after = { file: taken.file, data: readFileSync(taken.after) };
    return entry;
  });
}

/**
 * Puts one file back from this attempt's backup and returns what to tell the owner, if
 * anything. A file that is neither what the attempt found nor what it wrote was changed by
 * something else meanwhile: it is kept beside the backup under a name of its own, never
 * overwritten unseen, and `merge` may carry its changes into the restored file.
 */
async function restoreKept(record, { path: file, backup, before, after }, merge) {
  const current = journalCopy(file).data;
  const now = current ? sha256(current) : null;
  if (now === before) return [];
  const original = readFileSync(backup);
  if (now === after || now === null) {
    durableWrite(file, original);
    return [];
  }
  const kept = unusedPath(record.folder, `changed-during-conversion-${path.basename(file)}`);
  durableWrite(kept, current);
  let merged;
  try {
    merged = await merge?.(current, original);
  } catch (error) {
    durableWrite(file, original);
    return [
      `${file} was saved again during the conversion, and its changes could not be carried into the previous layout (${error.message.replace(/\.$/, "")}). The file from before the conversion was restored; the file as it was saved is ${kept}. Compare the two to make that change again.`,
    ];
  }
  durableWrite(file, merged ?? original);
  return [
    merged
      ? `${file} was saved again during the conversion. Its changes were kept and the Host source update settings put back; the file as it was saved is ${kept}.`
      : `${file} changed during the conversion. The file from before the conversion was restored; the changed file is ${kept}.`,
  ];
}

/**
 * The configuration to restore when a coordinator saved the converted one again, for a settings
 * change, before the conversion was taken back. Restoring the backup alone would drop that
 * change without a word, and leaving the file would start the previous coordinator on a layout
 * it does not run. So the fields the conversion changed go back onto the saved file, and the
 * previous release's own reader must accept the result. When it does not, restoreKept installs
 * the backup, which that release ran on, and says where the saved file is. Stopping instead
 * would leave the installation without a coordinator until someone repaired it by hand.
 */
async function mergedConfiguration(s, record, current, original) {
  const merged = revertedCoordinatorConfig(
    JSON.parse(String(current)),
    JSON.parse(String(original)),
  );
  const candidate = unusedPath(record.folder, `merged-${path.basename(record.files.config.path)}`);
  writeJson(candidate, merged);
  (await configReader(s, record.previous.coordinator))(candidate);
  return readFileSync(candidate);
}

/**
 * Loads the jobs of the previous layout and checks them; returns what is wrong, if anything.
 */
async function loadRestoredJobs(s, record) {
  const { manager } = s;
  const { services, ports } = s.install.plan;
  const { facts } = record;
  const failures = [];
  const attempt = async (what, work) => {
    try {
      await work();
    } catch (error) {
      failures.push(`${what} (${error.message.replace(/\.$/, "")})`);
    }
  };
  // The session host comes first, so the Host's workers find it, and only when it was loaded
  // before the conversion: a job its owner had stopped stays stopped. A journal from before
  // that was recorded loads it, as that release did.
  const jobs = [
    ...(facts.sessionHost && facts.sessionHost.loaded !== false
      ? [["the session host job", facts.sessionHost.label, null]]
      : []),
    ["the Host daemon", services.host, () => hostReady(s, config(s))],
    ["the coordinator", services.coordinator, () => coordinatorReady(s, ports.coordinator, null)],
  ];
  // Starting is a no-op for a job that is still loaded, which is wrong for one whose stop had
  // not finished: it unloads a moment later. So after the readiness checks each job must still
  // be loaded, and one that is not is loaded on a second pass. What is reported is what a last
  // look at launchd shows, not what was asked of it.
  for (let pass = 1; pass <= 2; pass += 1) {
    failures.length = 0;
    for (const [what, service] of jobs)
      await attempt(`${what} could not be loaded`, () => manager.start(service));
    for (const [what, , ready] of jobs) if (ready) await attempt(`${what} does not answer`, ready);
    const unloaded = [];
    for (const [what, service] of jobs)
      if (!(await manager.isRegistered(service))) unloaded.push(`${what} is not loaded`);
    if (!unloaded.length) break;
    if (pass === 2) failures.push(...unloaded);
  }
  return failures;
}

/**
 * Takes a conversion back. Only what the attempt journaled it was about to change is undone,
 * and only a service whose files or link were changed is stopped; one the attempt merely
 * stopped is started again. It reads the installation as it is, so it serves a failed switch
 * and a run that was killed alike, and is safe to repeat.
 *
 * Both services are loaded again whatever the other does: a Host that does not answer on the
 * previous layout must not leave the installation without its coordinator. Returns what the
 * owner must be told; throws once both are loaded when either does not answer, leaving the
 * record open so the next run checks again.
 */
async function restoreConversion(s, record) {
  const { paths, services } = s.install.plan;
  const { facts, previous, mutations = {} } = record;
  assertBackups(record);
  const notes = [];
  const touched = (...keys) => keys.some((key) => mutations[key]);
  if (touched("config", "coordinatorService", "coordinatorLink", "takeover"))
    await stopService(s, services.coordinator);
  if (
    touched("hostService", "hostLink", "sessionHostService", "durableSetting", "sessionHostState")
  )
    await stopService(s, services.host);
  if (mutations.takeover) {
    // In memory for a switch that just failed; from the journal for a run that was killed.
    s.takenOver ??= journaledTakeover(record);
    undoTakeover(s);
  }
  if (mutations.config)
    notes.push(
      ...(await restoreKept(record, record.files.config, (current, original) =>
        mergedConfiguration(s, record, current, original),
      )),
    );
  for (const key of Object.keys(record.files))
    if (key !== "config" && mutations[key])
      notes.push(...(await restoreKept(record, record.files[key])));
  if (
    mutations.coordinatorLink &&
    resolvedLink(paths.coordinatorReleaseLink) !== previous.coordinator
  )
    pointLink(paths.coordinatorReleaseLink, previous.coordinator);
  if (mutations.hostLink) {
    if (facts.newLink === facts.oldLink) pointLink(facts.oldLink, previous.host);
    // The standard link did not exist before; the old one was never moved.
    else if (linkTarget(facts.newLink)) rmSync(facts.newLink, { force: true });
  }
  if (mutations.sessionHostState) restoreSessionHostState(record);
  // Everything is back: a rerun after a failure below only loads and checks the services.
  Object.assign(record, { mutations: {}, takeover: [], reached: "restored the previous layout" });
  saveConversion(s.context.root, record);
  const failures = await loadRestoredJobs(s, record);
  if (failures.length)
    throw new Error(
      `the configuration, service file and links are as before the conversion, but ${failures.join(" and ")}`,
    );
  Object.assign(record, { phase: "restored", restoredAt: s.context.now().toISOString() });
  saveConversion(s.context.root, record);
  return notes;
}

/**
 * Sets aside the journal of a conversion the installation has moved on from, changing nothing
 * it describes. When the configuration on disk is the converted one, the installer's own
 * record of the Host link follows it, since every later step reads that record.
 */
function abandonConversion(base, record, drift, emit) {
  const { context, install } = base;
  const file = conversionFile(context.root);
  const aside = unusedPath(
    path.dirname(file),
    `conversion-abandoned-${context.now().toISOString().replace(/[-:.]/g, "")}.json`,
  );
  Object.assign(record, { phase: "abandoned", drift });
  durableWrite(aside, JSON.stringify(record, null, 2) + "\n");
  rmSync(file, { force: true });
  const current = readJson(install.plan.paths.coordinatorConfig);
  const converted =
    !current?.sourceUpdates && current?.deployment?.hostReleaseLink === record.facts.newLink;
  if (converted && install.plan.paths.hostReleaseLink !== record.facts.newLink) {
    install.plan.paths.hostReleaseLink = record.facts.newLink;
    base.installJournal.save();
  }
  emit({
    status: "note",
    message: `An earlier run stopped while converting this installation (${record.reached}), and the installation has changed since: ${drift.join("; ")}. Nothing was put back. That run's journal is kept as ${aside} and its backups in ${record.folder}. The installation ${converted ? "is on the standard layout" : "still has Host source updates"}; this run continues from what it finds.`,
  });
}

/** Restores, before any step, the conversion an earlier run was killed in. */
async function recoverConversion(base, emit) {
  const { context, install } = base;
  const record = openConversion(context.root, install.plan.installationId);
  if (!record) return;
  const drift = conversionDrift(install.plan, record);
  if (drift.length) return abandonConversion(base, record, drift, emit);
  emit({
    status: "note",
    message: `An earlier run stopped while converting this installation (${record.reached}). Putting back what it changed; services it changed or stopped restart.`,
  });
  const s = {
    ...base,
    // Readiness is checked with the release that attempt built, which exists.
    plan: { ...base.plan, release: record.release },
    context: { ...context },
    outputs: {},
    manager: createServiceManager(install.plan.services.manager, context),
  };
  // A closed terminal waits for both services to be back, as during a service switch.
  switching += 1;
  try {
    for (const message of await restoreConversion(s, record)) emit({ status: "note", message });
  } catch (error) {
    if (error instanceof InstallerError) throw error;
    throw new InstallerError(
      `The conversion an earlier run left part way was not fully taken back: ${error.message.replace(/\.$/, "")}.`,
      `Its backups are in ${record.folder} and the service logs in ${install.plan.paths.logs}. Fix the problem, then rerun the installer; it checks again before anything else.`,
      { cause: error },
    );
  } finally {
    switching -= 1;
  }
  emit({ status: "note", message: "The previous layout is back and both services answer." });
}

/** Records the standard Host link where later runs and commands read it, and reports. */
async function settleConversion(s, record) {
  const { install, plan } = s;
  // The same object the install journal saves (runUpgrade).
  install.plan.paths.hostReleaseLink = record.facts.newLink;
  s.installJournal.save();
  if (s.effectiveConfig) s.effectiveConfig = (await installedDevParticipation(install.plan)).config;
  const current = config(s);
  return {
    message: `The Host daemon and coordinator run ${label(plan.to)} on the standard layout; Host releases are selected through ${record.facts.newLink}. What this replaced is kept in ${record.folder}. ${refreshHostCompanions(s, current)}`,
  };
}

/** Removes the durable sessions setting and the session host job; their copies are kept. */
async function endDurableSessions(s, record, { reach, unchanged }) {
  const { files, facts } = record;
  // Both are compared with their backups once the Host has stopped, like the other files: a
  // change since the backup must not be replaced by a stale copy on a rollback.
  if (files.durableSetting) {
    unchanged(files.durableSetting);
    reach("turning durable sessions off", "durableSetting");
    rmSync(files.durableSetting.path, { force: true });
  }
  if (files.sessionHostService) {
    unchanged(files.sessionHostService);
    reach("removing the session host job", "sessionHostService");
    await stopService(s, facts.sessionHost.label);
    rmSync(files.sessionHostService.path, { force: true });
  }
  if (record.sessionHostState) {
    const { path: folder, kept } = record.sessionHostState;
    reach("setting the session host's files aside", "sessionHostState");
    try {
      renameSync(folder, kept);
    } catch (error) {
      // Another volume: the folder stays where it is, as it did before this was moved.
      if (error.code !== "EXDEV") throw error;
      delete record.mutations.sessionHostState;
    }
  }
}

/** Puts the session host's folder back, keeping one a Host created meanwhile beside it. */
function restoreSessionHostState(record) {
  const { path: folder, kept } = record.sessionHostState ?? {};
  if (!kept || !existsSync(kept)) return;
  if (existsSync(folder))
    renameSync(folder, unusedPath(record.folder, "session-host-created-during-conversion"));
  renameSync(kept, folder);
}

/**
 * The Host and coordinator switch of an upgrade that converts from Host source updates; see
 * the section comment for the order and why. A failure anywhere takes everything back.
 */
async function convertStep(s) {
  const { plan, install, manager, context } = s;
  const { paths, services, ports } = install.plan;
  assertSupportedDevParticipation(s);
  const file = conversionFile(context.root);
  if (!readJson(paths.coordinatorConfig)?.sourceUpdates) {
    // A run killed after the conversion finished and before this step was journaled.
    const done = readJson(file);
    const target = realpathSync(plan.release);
    if (
      done?.phase === "done" &&
      resolvedLink(done.facts.newLink) === target &&
      resolvedLink(paths.coordinatorReleaseLink) === target
    )
      return settleConversion(s, done);
    throw new InstallerError(
      `${paths.coordinatorConfig} no longer has the Host source updates this upgrade planned to convert.`,
      "Rerun the installer to plan the upgrade again.",
    );
  }
  await assertNoInterfaceUpgrade(s);
  if ((await devDeferred(s)) && !s.outputs.devCatchUp)
    s.journal.output({
      devCatchUp: context.randomId(),
      devCatchUpRevision: context.randomId(),
    });
  const { record, nextConfig, nextHost, nextCoordinator } = await prepareConversion(s);
  const { facts, files, previous } = record;
  const current = config(s);
  const before = await coordinatorPid(s);
  if (!s.outputs.previousHost) s.journal.output({ previousHost: previous.host });
  if (!s.outputs.previousCoordinator)
    s.journal.output({ previousCoordinator: previous.coordinator });
  // Last checks before anything stops, as before any service switch.
  await s.beforeSwitch?.("coordinator");
  // Journaled, durably, before each mutation: a later run undoes exactly what is named here.
  record.mutations = {};
  const reach = (reached, mutation) => {
    record.reached = reached;
    if (mutation) record.mutations[mutation] = true;
    saveConversion(context.root, record);
  };
  const unchanged = ({ path: kept, before: hash }) => {
    if (hashOf(kept) !== hash) throw new Error(`${kept} changed while its service stopped`);
  };
  let failing = "coordinator";
  switching += 1;
  try {
    reach("stopping the coordinator");
    await stopService(s, services.coordinator);
    // The coordinator had its last chance to save its configuration as it stopped.
    unchanged(files.config);
    if (files.coordinatorService) unchanged(files.coordinatorService);
    if (takesOver(s)) {
      reach("ending the upgrades this one replaces", "takeover");
      try {
        takeOver(s);
      } finally {
        journalTakeover(s, record);
        saveConversion(context.root, record);
      }
    }
    failing = "Host daemon";
    reach("stopping the Host daemon");
    await stopService(s, services.host);
    unchanged(files.hostService);
    // With the Host stopped, the sessions its workers kept in the session host have no owner:
    // they end here, where agent turns stop anyway. The setting goes first, so no worker of
    // either release waits for a session host that is gone.
    await endDurableSessions(s, record, { reach, unchanged });
    reach("writing the Host service file", "hostService");
    durableWrite(files.hostService.path, nextHost);
    // The marker of a managed supervisor, which the Host no longer is. Nothing reads it on a
    // converted installation; a managed supervisor writes it again if the conversion goes back.
    const marker = path.join(paths.hostHome, "managed-supervisor.json");
    if (existsSync(marker)) {
      durableWrite(unusedPath(record.folder, path.basename(marker)), readFileSync(marker));
      rmSync(marker, { force: true });
    }
    reach("selecting the Host release", "hostLink");
    pointLink(facts.newLink, plan.release);
    reach("starting the Host daemon");
    await manager.start(services.host);
    await hostReady(s, current);
    failing = "coordinator";
    reach("writing the coordinator configuration", "config");
    durableWrite(files.config.path, nextConfig);
    if (files.coordinatorService) {
      reach("writing the coordinator service file", "coordinatorService");
      durableWrite(files.coordinatorService.path, nextCoordinator);
    }
    reach("selecting the coordinator release", "coordinatorLink");
    pointLink(paths.coordinatorReleaseLink, plan.release);
    reach("starting the coordinator");
    await manager.start(services.coordinator);
    await coordinatorReady(s, ports.coordinator, before);
    Object.assign(record, { phase: "done", completedAt: context.now().toISOString() });
    reach("done");
  } catch (error) {
    let restored;
    try {
      const notes = await restoreConversion(s, record);
      restored = ` Everything was put back: the Host daemon runs ${previous.host} and the coordinator ${previous.coordinator} again, on the configuration and service file from before the conversion.${notes.map((note) => ` ${note}`).join("")}`;
    } catch (restoreError) {
      restored = ` Taking the conversion back did not finish: ${restoreError.message.replace(/\.$/, "")}. Both services were started where they could be. Rerun the installer: it checks again before anything else. The files this attempt replaced are in ${record.folder}.`;
    }
    throw new InstallerError(
      `The ${failing} did not become ready on ${label(plan.to)} in the standard layout: ${error.message.replace(/\.$/, "")}.${restored}`,
      error.fix ??
        `Its logs are in ${paths.logs}. Fix the problem, then rerun the installer to resume the upgrade.`,
      { cause: error },
    );
  } finally {
    switching -= 1;
  }
  return settleConversion(s, record);
}

function devEnvironment(s) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")),
  );
  const docker = s.install.plan.executables.docker;
  env.PATH = `${path.dirname(docker)}:${env.PATH ?? "/usr/bin:/bin"}`;
  return env;
}

const devImage = (s) =>
  readEnvFile(path.join(s.install.plan.paths.container, ".env")).PASEO_IMAGE ?? null;

/**
 * The image ID Dev's container runs, or null. update.sh writes .env before it recreates
 * the container, so after an interruption only the container tells what runs.
 */
async function runningImage(s) {
  try {
    return await s.context.run(s.install.plan.executables.docker, [
      "inspect",
      "--format",
      "{{.Image}}",
      `${s.install.outputs.instance}-paseo-1`,
    ]);
  } catch {
    return null;
  }
}

async function imageId(s, reference) {
  try {
    return await s.context.run(s.install.plan.executables.docker, [
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      reference,
    ]);
  } catch {
    return reference;
  }
}

/** Asks Dev's daemon for its status over the coordinator's route to it. */
async function reachDev(s) {
  const { connectInstallationDaemon } = await modules(s);
  const client = await connectInstallationDaemon(config(s), "container");
  try {
    await client.getDaemonStatus({ timeout: 15_000 });
  } finally {
    await client.close();
  }
}

/** Waits until the coordinator reaches Dev's daemon. */
async function waitForDev(s) {
  await waitFor(s, () => reachDev(s), COORDINATOR_READY_MS);
}

/**
 * True when Dev cannot be updated now: Docker is stopped, or it runs and Dev's daemon does not
 * answer, as when its gateway is down. Needs the built release, and never starts anything.
 */
async function devOffline(s) {
  try {
    await s.context.run(s.install.plan.executables.docker, [
      "info",
      "--format",
      "{{.ServerVersion}}",
    ]);
    await reachDev(s);
    return false;
  } catch {
    return true;
  }
}

/**
 * True when the target's coordinator can update Dev on its own later, which it does from a
 * record of a tagged release (recordDeferredDev) when its source has that code
 * (updatesOfflineDev). A tag alone is not enough: releases through 26.12.1006 drop the mark.
 */
const canDeferDev = (s) =>
  Boolean(s.plan.upgrade && s.plan.devContainer && s.plan.to.release && s.plan.offlineDevUpdate);

/**
 * True when this upgrade leaves Dev alone: Dev was offline when its first Dev step ran. Decided
 * once and kept for reruns, since the snapshot then omits Dev and the coordinator's journal
 * promises the later update; Dev coming back meanwhile only makes that update start sooner.
 */
async function devDeferred(s) {
  if (!canDeferDev(s)) return refuseTouchingDev(s, false);
  if (s.outputs.devDeferred === undefined) {
    // Refused before it is recorded: a rerun without --leave-dev decides again.
    const offline = (await devOffline(s)) || refuseTouchingDev(s, true);
    s.journal.output({ devDeferred: offline });
  }
  return s.outputs.devDeferred || refuseTouchingDev(s, true);
}

/**
 * Returns false, the answer for an upgrade that updates Dev itself, unless the run was started
 * with --leave-dev: that one stops here instead. The first Dev step asks before the snapshot
 * and every restart, so a refused run has built a release and changed nothing else. `deferrable`
 * says the target could have left Dev for later, had Dev been out of reach.
 */
function refuseTouchingDev(s, deferrable) {
  if (!s.leaveDev || !s.plan.upgrade || !s.plan.devContainer) return false;
  throw new InstallerError(
    deferrable
      ? "This run was told to leave Dev alone, and Dev can be reached, so the upgrade would update it now."
      : "This run was told to leave Dev alone, and the target cannot update Dev later on its own.",
    deferrable
      ? "Run the upgrade without --leave-dev to update Dev with it."
      : "Upgrade to a tagged release whose coordinator updates an offline Dev later, or run without --leave-dev.",
  );
}

const DEV_DEFERRED =
  "Dev cannot be reached and was left as it is. The coordinator updates it once it reconnects and is idle.";

/**
 * Moves Dev to the release, refreshing the deployment's lifecycle scripts first. When the
 * image is unchanged and Dev mounts its releases, only Dev's daemon restarts on a
 * Host-built release (dev-release.mjs); otherwise the image is rebuilt.
 */
/** What dev-release.mjs needs for this upgrade. */
function devInput(s) {
  const { plan, install, context } = s;
  return {
    run: (command, args, options = {}) =>
      context.run(command, args, { env: devEnvironment(s), ...options }),
    docker: install.plan.executables.docker,
    git: context.which("git") ?? install.plan.executables.git,
    npm: install.plan.executables.npm,
    node: install.plan.executables.node,
    // The Host release this upgrade built; Dev installs its compiled packages.
    hostRelease: plan.release,
    source: plan.paths.source,
    commit: plan.to.revision,
    deployment: install.plan.paths.container,
  };
}

/**
 * Builds Dev's release, or its image when the image itself changed, from the Host release
 * the previous step built. It runs before the snapshot and every restart, so agents are
 * interrupted only once all builds have passed. The Dev step reuses what it recorded.
 */
async function devBuildStep(s) {
  const { journal } = s;
  const input = devInput(s);
  // An interface upgrade would build into the same release folder.
  await assertNoInterfaceUpgrade(s);
  if (await devDeferred(s)) return { skip: DEV_DEFERRED };
  if (!s.outputs.devMode) journal.output({ devMode: (await devUpgradeMode(input)).mode });
  if (s.outputs.devMode === "release") {
    if (!s.outputs.devPreviousRelease)
      journal.output({ devPreviousRelease: currentDevRelease(input.deployment) });
    const { packedFrom } = await buildDevRelease(input);
    return { message: `Built Dev's release from ${packedFrom}.` };
  }
  if (!s.outputs.devPreviousImage) journal.output({ devPreviousImage: devImage(s) });
  if (!s.outputs.devImage) {
    const { image, packedFrom } = await buildDevImage(input);
    journal.output({ devImage: image });
    return { message: `Built Dev's image from ${packedFrom}.` };
  }
  return { skip: "Dev's image is already built." };
}

async function devStep(s) {
  const { journal } = s;
  const input = devInput(s);
  if (await devDeferred(s)) return { skip: DEV_DEFERRED };
  // Before touching the deployment: an interface upgrade may be running its update.sh.
  await assertNoInterfaceUpgrade(s);
  await refreshDeploymentScripts(input);
  if (!s.outputs.devMode) journal.output({ devMode: (await devUpgradeMode(input)).mode });
  return s.outputs.devMode === "release" ? devReleaseStep(s, input) : devImageStep(s, input);
}

/**
 * Builds the Dev release and restarts Dev's daemon on it with update.sh --release, which
 * restores the previous selection itself when Dev is not healthy on the new one.
 */
async function devReleaseStep(s, input) {
  const { plan, context, journal } = s;
  const { deployment, commit } = input;
  if (!s.outputs.devPreviousRelease)
    journal.output({ devPreviousRelease: currentDevRelease(deployment) });
  const previous = s.outputs.devPreviousRelease;
  await buildDevRelease(input);
  // After the build and outside the rollback below, so a refusal never touches another
  // upgrade's Dev.
  await assertNoInterfaceUpgrade(s);
  const swap = (release) =>
    context.run("/bin/bash", [path.join(deployment, "update.sh"), "--release", release], {
      env: devEnvironment(s),
      timeout: 15 * 60_000,
    });
  try {
    // A resumed step restarts again: the link can be repointed before the restart ran.
    if (!s.outputs.devReleaseSwapped) {
      await swap(commit);
      journal.output({ devReleaseSwapped: true });
    }
    await waitForDev(s);
  } catch (error) {
    // A rerun must swap again, never trust a swap this rollback undid.
    journal.output({ devReleaseSwapped: false });
    let restored = `Dev runs ${previous === "none" ? "its image's daemon" : `release ${previous}`} again.`;
    try {
      if (currentDevRelease(deployment) !== previous) await swap(previous);
    } catch (rollbackError) {
      restored = `The previous release did not come back either: ${rollbackError.message}`;
    }
    throw new InstallerError(
      `Dev failed on the new release: ${error.message}. ${restored}`,
      `Dev's deployment and releases are in ${deployment}. Fix the problem, then rerun the installer to resume the upgrade.`,
      { cause: error },
    );
  }
  pruneDevReleases(deployment);
  return { message: `Dev's daemon runs ${label(plan.to)}; its image was kept.` };
}

/**
 * Builds Dev's image from the release and recreates Dev with the deployment's update.sh,
 * which waits for health and restores the previous image itself when the new one fails;
 * the same commands as the interface upgrade (release-upgrade-runtime.ts).
 */
async function devImageStep(s, input) {
  const { plan, install, context, journal } = s;
  const docker = install.plan.executables.docker;
  const deployment = install.plan.paths.container;
  if (!s.outputs.devPreviousImage) journal.output({ devPreviousImage: devImage(s) });
  const previous = s.outputs.devPreviousImage;
  let image = s.outputs.devImage;
  if (image) {
    try {
      await context.run(docker, ["image", "inspect", image]);
    } catch {
      image = undefined;
    }
  }
  if (!image) {
    ({ image } = await buildDevImage(input));
    journal.output({ devImage: image });
  }
  // After the build, which takes minutes, and outside the rollback below, so a refusal
  // never touches another upgrade's Dev.
  await assertNoInterfaceUpgrade(s);
  try {
    if ((await runningImage(s)) !== (await imageId(s, image)))
      await context.run("/bin/bash", [path.join(deployment, "update.sh"), image], {
        env: devEnvironment(s),
        timeout: 15 * 60_000,
      });
    await waitForDev(s);
  } catch (error) {
    let restored = "Dev runs the previous image again.";
    try {
      if (previous && (await runningImage(s)) !== (await imageId(s, previous)))
        await context.run("/bin/bash", [path.join(deployment, "update.sh"), previous], {
          env: devEnvironment(s),
          timeout: 15 * 60_000,
        });
    } catch (rollbackError) {
      restored = `The previous image ${previous} did not come back either: ${rollbackError.message}`;
    }
    throw new InstallerError(
      `Dev failed on the new image: ${error.message}. ${restored}`,
      `Dev's deployment and logs are in ${deployment}. Fix the problem, then rerun the installer to resume the upgrade.`,
      { cause: error },
    );
  }
  // Later repairs that recreate Dev use the new image.
  s.installJournal.output({ devImage: image });
  return { message: `Dev runs ${label(plan.to)}.` };
}

async function guestClientStep(s) {
  if (await devDeferred(s)) return { skip: DEV_DEFERRED };
  // The install step copies the client and skill from the Host release link, which now
  // names the new release, then checks Dev's route to the coordinator.
  return STEPS["guest-client"]({ ...s, plan: s.install.plan, outputs: s.install.outputs });
}

/**
 * Readiness of the Host and coordinator, and, on a release that has them, the update
 * status that the interface's update offers come from.
 */
async function verify(s) {
  const { connectInstallationDaemon } = await modules(s);
  const current = config(s);
  await waitForInstallation(current, connectInstallationDaemon, {
    fetchImpl: s.context.fetch,
    ...(s.context.readyTimeoutMs ? { timeoutMs: s.context.readyTimeoutMs, intervalMs: 10 } : {}),
  });
  if (!s.plan.updatePolicy)
    return {
      message: `The installation is ready. ${label(s.plan.to)} predates in-app update offers; upgrade again to a later release for them.`,
    };
  const client = readJson(hostClientFile(s.install.plan));
  const response = await s.context.fetch(
    `http://127.0.0.1:${s.install.plan.ports.coordinator}/api/installation/update-status`,
    {
      headers: { Authorization: `Bearer ${client?.token ?? ""}` },
      signal: AbortSignal.timeout(5000),
    },
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.policy) {
    // Test machines run services as plain processes, which the coordinator cannot restart,
    // so it rightly offers no upgrades there.
    if (s.install.plan.services.manager === "process")
      return {
        message: "The installation is ready. Process-managed services offer no in-app updates.",
      };
    throw new InstallerError(
      `The coordinator runs ${label(s.plan.to)} but does not offer in-app updates: ${body.error ?? `HTTP ${response.status}`}.`,
      "Rerun the installer to check again. If it fails again, report the message above.",
    );
  }
  s.journal.output({ updatePolicy: body.policy });
  return {
    message: `The installation is ready and offers in-app updates (${body.policy.mode}, ${body.policy.channel} channel).`,
  };
}

async function finish(s) {
  const { plan, install, context } = s;
  if (plan.upgrade) {
    // New System project workspaces branch from the installed release.
    writeSystemSource({
      paseoHome: install.plan.paths.hostHome,
      checkout: install.plan.paths.source,
      ref: plan.to.revision,
    });
    const history = install.outputs.upgrades ?? [];
    s.installJournal.output({
      upgrades: [
        ...history,
        {
          from: plan.from,
          revision: plan.to.revision,
          version: plan.to.version,
          release: plan.to.release,
          ...(s.outputs.snapshotId ? { snapshotId: s.outputs.snapshotId } : {}),
          ...(s.outputs.endedLab ? { endedLab: s.outputs.endedLab } : {}),
          completedAt: context.now().toISOString(),
        },
      ].slice(-20),
    });
  }
  if (plan.upgrade) reconcileCompletedFollow(s);
  s.journal.complete();
  const recovery = s.outputs.endedLab
    ? ` Ended Lab update ${s.outputs.endedLab} while the coordinator was stopped. The installer then upgraded this installation.`
    : "";
  // Said again where the run ends: a broker left on older code is never only a step line.
  const brokerWarnings = (s.outputs.brokerWarnings ?? []).map((warning) => warning.message);
  const brokers =
    brokerWarnings.length > 0 ? ` Preview broker warnings: ${brokerWarnings.join(" ")}` : "";
  return {
    message: plan.upgrade
      ? `The Host and coordinator now run ${label(plan.to)}. The previous release stays in ${s.outputs.previousHost ?? path.dirname(plan.release)}.${s.outputs.devDeferred ? ` ${DEV_DEFERRED}` : ""}${plan.devUnmanaged ? ` ${DEV_UNMANAGED}.` : ""}${recovery}${brokers}`
      : "Saved the settings.",
  };
}

// Coordinator follow ------------------------------------------------------------------

/**
 * The first job the coordinator would fail or strand when it restarts (restarts.ts activate):
 * approved or running work, including restarts approved to wait for idle agents, and
 * preparation still under way. `owned` holds the IDs of jobs the caller ends itself, which are
 * not counted; only cancel-upgrade passes any.
 */
function lifecycleJobConflict(state, owned = new Set()) {
  for (const job of readJson(path.join(state, "restart-jobs.json")) ?? []) {
    if (owned.has(job.id)) continue;
    const what = `A ${job.target ?? job.kind ?? "maintenance"} job`;
    if (job.status === "approved" && job.whenIdle)
      return `${what} is approved to run once agents are idle.`;
    if (["approved", "running"].includes(job.status)) return `${what} is ${job.status}.`;
    if (job.status === "pending" && job.stage === "preparing") return `${what} is preparing.`;
    if (job.status === "pending" && job.devRepairs?.at(-1)?.status === "preparing")
      return "A Dev repair is preparing.";
  }
  return null;
}

/** A custom domain change from Installation controls that has not finished. */
function customDomainConflict(s, state) {
  const domain = path.join(state, "custom-domain");
  const change = readJson(path.join(domain, "last.json"));
  // Without an outcome the change runs until custom-domain.ts treats it as abandoned.
  return change &&
    !existsSync(path.join(domain, change.id, "outcome.json")) &&
    s.context.now().getTime() - Date.parse(change.startedAt) <= CUSTOM_DOMAIN_DEADLINE_MS
    ? "A custom domain change is in progress."
    : null;
}

/**
 * Custom domain changes, lab updates, source upgrades and coordinator updates from Installation
 * controls.
 */
function interfaceWorkConflict(s, state) {
  const domain = customDomainConflict(s, state);
  if (domain) return domain;
  const active = (items, statuses) => (items ?? []).find((item) => statuses.includes(item.status));
  const lab = activeLabUpdate(state);
  if (lab) return `A lab update is ${lab.job.status}.`;
  // Source upgrades run the interface upgrade's steps from their own journal.
  const source = active(readJson(path.join(state, "source-upgrades", "journal.json"))?.upgrades, [
    "approved",
    "running",
  ]);
  if (source) return `A source upgrade from Installation controls is ${source.status}.`;
  const follow = active(readJson(path.join(state, "coordinator-follow", "journal.json"))?.jobs, [
    "pending",
    "approved",
    "running",
  ]);
  return follow ? `A coordinator update from Installation controls is ${follow.status}.` : null;
}

function activeLabUpdate(state) {
  const directory = path.join(state, "lab-updates");
  const file = path.join(directory, "journal.json");
  try {
    const contents = readFileSync(file, "utf8");
    const journal = JSON.parse(contents);
    if (journal.version !== 1 || !Array.isArray(journal.updates))
      throw new Error("Unknown Lab update journal format");
    const job = journal.updates.find((item) => ["approved", "running"].includes(item.status));
    return job ? { directory, file, contents, journal, job } : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new InstallerError(
      `The Lab update journal at ${file} could not be verified.`,
      "Restore a readable copy or use a coordinator that supports this journal, then rerun the installer.",
      { cause: error },
    );
  }
}

function labUpdateRefusal(job, beforeUpgrade = false) {
  const step = job.steps?.find((item) => item.status === "running")?.name ?? job.status;
  const result = beforeUpgrade
    ? "Host and coordinator were not touched."
    : "This release switch did not run.";
  return new InstallerError(
    `A Lab update (${job.id}) is in progress: ${step}. ${result}`,
    "Wait for it to finish or cancel it in Installation controls, then rerun the installer to resume.",
  );
}

function assertNoLabUpdate(s) {
  const active = activeLabUpdate(config(s).stateDir);
  if (active) throw labUpdateRefusal(active.job);
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

async function labWorkRunning(s, { directory, job }) {
  if (!/^[0-9a-f-]{36}$/i.test(job.id)) throw labUpdateRefusal(job);
  const work = path.join(directory, job.id);
  let pid;
  try {
    pid = Number(readFileSync(path.join(work, "build.pid"), "utf8"));
    if (!Number.isInteger(pid) || pid < 2) return true;
  } catch (error) {
    if (error.code !== "ENOENT") return true;
  }
  if (pid && (processExists(pid) || processExists(-pid))) return true;
  try {
    await s.context.run("pgrep", ["-f", `coordinator-handoff-main\\.js .*${regexpEscape(work)}`]);
    return true;
  } catch (error) {
    // A failed probe cannot establish that it is safe to take over.
    return error.code !== 1;
  }
}

/** A stalled Lab job cannot be cancelled through a coordinator that has stopped answering. */
async function recoverStalledLabUpdate(s, emit) {
  const active = activeLabUpdate(config(s).stateDir);
  if (!active) return null;
  const { file, contents, journal, job } = active;
  const port = s.install.plan.ports.coordinator;
  const healthy = await coordinatorHealth(s, port).then(
    () => true,
    () => false,
  );
  if (healthy) throw labUpdateRefusal(job, true);
  const cutoff = statSync(file).mtimeMs + SOURCE_UPGRADE_STALE_MS;
  if (s.context.now().getTime() < cutoff)
    throw new InstallerError(
      `A Lab update (${job.id}) is in progress, but the coordinator is not answering.`,
      `If nothing changes, rerun the installer after ${new Date(cutoff).toISOString()}; it will then end that update and continue.`,
    );
  if (await labWorkRunning(s, active)) throw labUpdateRefusal(job);
  const answered = await waitFor(s, () => coordinatorHealth(s, port), COORDINATOR_READY_MS).then(
    () => true,
    () => false,
  );
  if (answered || (await labWorkRunning(s, active))) throw labUpdateRefusal(job);

  retireStalledLabRestarts(config(s).stateDir, active);
  const detail = "Ended by the installer while the coordinator was stopped.";
  Object.assign(job, {
    status: "failed",
    revision: randomUUID(),
    detail,
    finishedAt: s.context.now().toISOString(),
  });
  for (const step of job.steps ?? [])
    if (["pending", "running"].includes(step.status))
      Object.assign(step, { status: "failed", detail });
  writeJson(file, journal, () => {
    if (readFileSync(file, "utf8") !== contents) throw labUpdateRefusal(job);
  });
  emit({
    status: "note",
    message: `Ended Lab update ${job.id}: it had not changed for 10 minutes, nothing was building or switching, and the coordinator was not answering. Continuing the upgrade.`,
  });
  return job.id;
}

function retireStalledLabRestarts(stateDir, active) {
  const { job } = active;
  const file = path.join(stateDir, "restart-jobs.json");
  let contents;
  try {
    contents = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const jobs = JSON.parse(contents);
  const reasons = [`Lab self-update (${job.id}):`, `Lab self-update rollback (${job.id}):`];
  const pending = jobs.filter(
    (restart) =>
      typeof restart.id === "string" &&
      restart.target === "host" &&
      ["pending", "approved"].includes(restart.status) &&
      (restart.id === job.hostRestartId ||
        restart.id === job.private?.rollbackRestartId ||
        (restart.requester === "Lab self-update" &&
          reasons.some((reason) => restart.reason?.startsWith(reason)))),
  );
  if (!pending.length) return;
  // Keep the finish-turns metadata. The replacement coordinator releases terminal holds.
  for (const restart of pending)
    Object.assign(restart, {
      status: "rejected",
      revision: randomUUID(),
      detail: "Cancelled when the installer ended the stalled Lab update.",
    });
  writeJson(file, jobs, () => {
    if (
      readFileSync(active.file, "utf8") !== active.contents ||
      readFileSync(file, "utf8") !== contents
    )
      throw labUpdateRefusal(job);
  });
}

function reconcileCompletedFollow(s) {
  const file = path.join(s.context.root, FOLLOW_JOURNAL);
  const unfinished = unfinishedFollow(file, s.plan.installationId);
  if (!unfinished) return;
  // A verified full upgrade completed both switches, replacing the unfinished follow target.
  unfinished.completedAt = s.context.now().toISOString();
  unfinished.supersededBy = s.plan.to.revision;
  writeJson(file, unfinished);
}

/** Open owner-reviewed coordinator requests, read with the release's own journal code. */
async function coordinatorRequestConflict(s, state, release = s.plan.release) {
  const files = ["coordinator-bootstrap.json", "coordinator-bootstrap-pending.json"];
  if (!files.some((file) => existsSync(path.join(state, file)))) return null;
  // The release's own reader: it merges unpromoted claims and closes recovered failures.
  const directory = path.join(release, SERVER_DIST, "execution-installation");
  const { openBootstrapRequests, FileBootstrapRequestJournal } = s.context
    .coordinatorRequestModules ?? {
    ...(await import(pathToFileURL(path.join(directory, "coordinator-bootstrap.js")))),
    ...(await import(pathToFileURL(path.join(directory, "coordinator-bootstrap-journal.js")))),
  };
  const open = openBootstrapRequests(new FileBootstrapRequestJournal(state).read());
  return open.length ? `${open.length} coordinator request(s) are still open.` : null;
}

/** Lifecycle work the coordinator drives, which restarting it would interrupt. */
async function coordinatorLifecycleConflict(s) {
  const state = config(s).stateDir;
  return (
    lifecycleJobConflict(state) ??
    interfaceWorkConflict(s, state) ??
    (await coordinatorRequestConflict(s, state))
  );
}

/**
 * Refuses unless the coordinator can move by its link alone: the Host release still is the
 * planned one and holds a coordinator, the service starts through the link, and no work the
 * coordinator drives is in flight.
 */
async function followCheck(s) {
  const { plan, install, manager } = s;
  const participation = await installedDevParticipation(install.plan);
  if (participation.revision && !existsSync(path.join(plan.release, effectiveConfigModule)))
    throw new InstallerError(
      "The selected Host release cannot preserve the Dev participation setting.",
      "Use a release with optional Dev support before moving the coordinator.",
    );
  const { paths, services } = install.plan;
  if (realpathSync(paths.hostReleaseLink) !== plan.release)
    throw new InstallerError(
      "The Host release changed since this coordinator update started.",
      "Rerun the command to move the coordinator to the current Host release.",
    );
  if (!existsSync(path.join(plan.release, SERVER_DIST, "execution-installation", "main.js")))
    throw new InstallerError(
      `${plan.release} has no built coordinator.`,
      "Install a Host release that includes the coordinator, then rerun the command.",
    );
  if (manager.file) {
    const definition = readFileSync(manager.file(services.coordinator), "utf8");
    if (!definition.includes(`${paths.coordinatorReleaseLink}/`))
      throw new InstallerError(
        "The coordinator service starts a fixed release, not its release link, so moving the link would not move it.",
        `Report this. The service file ${manager.file(services.coordinator)} must start main.js through ${paths.coordinatorReleaseLink}.`,
      );
  }
  const conflict = await coordinatorLifecycleConflict(s);
  if (conflict)
    throw new InstallerError(
      conflict,
      "Wait for it to finish in Installation controls, then rerun the command.",
    );
  await assertNoInterfaceUpgrade(s);
  return { message: `Moving the coordinator from ${label(plan.from)} to ${label(plan.to)}.` };
}

function followFinish(s) {
  s.journal.complete();
  return {
    message: `The coordinator runs ${label(s.plan.to)}. The previous release stays in ${s.outputs.previousCoordinator}.`,
  };
}

/** The Host and coordinator releases of an installation whose coordinator follows its link. */
function followReleases(install) {
  const { paths } = install.data.plan;
  const deployment = readJson(paths.coordinatorConfig)?.deployment;
  if (
    !install.data.completedAt ||
    deployment?.coordinator?.releaseLink !== paths.coordinatorReleaseLink
  )
    throw new InstallerError(
      "This installation has no recorded coordinator release link.",
      "Run the installer with --repair, then rerun the command.",
    );
  const host = linkedRelease(paths.hostReleaseLink);
  const coordinator = linkedRelease(paths.coordinatorReleaseLink);
  if (!host || !coordinator)
    throw new InstallerError(
      "The Host or coordinator release link does not point at a release.",
      "Run the installer with --repair, then rerun the command.",
    );
  return { host, coordinator };
}

/** The unfinished follow journal, if any, refusing one that belongs to another installation. */
function unfinishedFollow(file, installationId) {
  const existing = readJournal(file);
  if (!existing || existing.completedAt) return undefined;
  if (existing.installationId !== installationId)
    throw new InstallerError(
      `${file} belongs to installation ${existing.installationId}.`,
      "Pass this installation's folder with --root.",
    );
  return existing;
}

/** A fresh journal, keeping what ran before a follow that stopped part way as the rollback. */
function newFollowJournal(context, plan, unfinished) {
  const previous = unfinished?.outputs.previousCoordinator;
  return {
    version: 1,
    installationId: plan.installationId,
    startedAt: context.now().toISOString(),
    plan,
    steps: {},
    outputs: previous ? { previousCoordinator: previous } : {},
  };
}

/**
 * Moves the coordinator onto the release the Host runs, without touching the Host or Dev.
 * Host source updates repoint only the Host link, and the coordinator's own requests cannot
 * replace a coordinator that starts through its link; later moves use the coordinator update
 * in Installation controls. The owner runs this from a terminal, like install.sh. It shares
 * the upgrade's coordinator step and lock, so a coordinator that does not become ready runs
 * the previous release again, and a rerun resumes from state/coordinator-follow.json.
 * `checkOnly` runs the checks alone and changes nothing.
 */
export async function followHostRelease(context, emit, { checkOnly = false } = {}) {
  const install = loadInstall(context.root);
  const { plan: installPlan } = install.data;
  const { host, coordinator } = followReleases(install);
  const file = path.join(context.root, FOLLOW_JOURNAL);
  const unfinished = unfinishedFollow(file, installPlan.installationId);
  const resume = unfinished?.plan.release === host.release;
  if (!resume && host.release === coordinator.release) {
    emit({
      result: { coordinator: { revision: host.revision, version: host.version }, moved: false },
    });
    return true;
  }
  const side = (release) => ({ version: release.version, revision: release.revision });
  const plan = resume
    ? unfinished.plan
    : {
        version: 1,
        kind: "coordinator-follow",
        installationId: installPlan.installationId,
        release: host.release,
        from: side(coordinator),
        to: side(host),
        steps: ["follow-check", "upgrade-coordinator", "follow-finish"],
      };
  const manager = createServiceManager(installPlan.services.manager, context);
  if (checkOnly) {
    await followCheck({ plan, install: { plan: installPlan }, context, outputs: {}, manager });
    emit({ result: { ready: true, from: plan.from, to: plan.to } });
    return true;
  }
  const unlock = lockUpgrade(context.root);
  try {
    const data = resume ? unfinished : newFollowJournal(context, plan, unfinished);
    // The checks hold for one run only.
    delete data.steps["follow-check"];
    const journal = createJournalHandle(file, data, context.now);
    journal.save();
    const state = {
      plan,
      install: { plan: installPlan, outputs: install.data.outputs },
      context,
      journal,
      outputs: data.outputs,
      manager,
      // The checks run again right before the link moves; work may have started meanwhile.
      beforeSwitch: async () => {
        const conflict = await coordinatorLifecycleConflict(state);
        if (conflict)
          throw new InstallerError(
            conflict,
            "Wait for it to finish in Installation controls, then rerun the command.",
          );
      },
      // Announced once, before the first restart; a rollback restarts the same service.
      beforeRestart: (service) => {
        if (service !== "coordinator" || state.announced) return;
        state.announced = true;
        emit({ step: "upgrade-coordinator", status: "progress", message: FOLLOW_RESTART_NOTICE });
      },
    };
    emit({ status: "note", message: FOLLOW_KEEP_OPEN });
    if (!(await runSteps(plan.steps, state, emit, { stopAfter: exitAfterHangup }))) return false;
    emit({ result: { coordinator: plan.to, moved: true } });
    return true;
  } finally {
    unlock();
  }
}

// Cancelling from outside the coordinator ---------------------------------------------------

// True for the same reason as FOLLOW_RESTART_NOTICE: only the coordinator's service restarts.
export const CANCEL_RESTART_NOTICE =
  "Restarting only the coordinator, on the release it already runs, to end the request. Running Host and Dev agents keep working; Installation controls and agent maintenance requests pause until it answers.";

const labJournal = (s) =>
  path.join(s.install.plan.paths.coordinatorState, "lab-updates", "journal.json");
const updatePolicyFile = (s) =>
  path.join(s.install.plan.paths.coordinatorState, "update-policy.json");

/** Every request the coordinator still counts as active, in the journals a cancel may edit. */
function activeRequests(s) {
  return [
    { kind: "upgrade", file: interfaceJournal(s) },
    { kind: "source upgrade", file: sourceJournal(s) },
    { kind: "Lab update", file: labJournal(s) },
  ].flatMap(({ kind, file }) =>
    recordsOf(upgradeHistory(file))
      .filter((item) => ADMITTED.has(item.status))
      .map((item) => ({ kind, file, item })),
  );
}

function requestName({ kind, item }) {
  if (kind === "upgrade") return `The upgrade to ${item.release}`;
  if (kind === "source upgrade")
    return `The source upgrade to commit ${String(item.sourceCommit).slice(0, 12)}`;
  return "The Lab update";
}

const unfinishedStep = (item) =>
  (item.steps ?? []).find((step) => ["pending", "running"].includes(step.status));

/** The process group of a Lab update's build, while it runs (lab-self-update-runtime.ts). */
function labBuildRunning(file, item) {
  let pid;
  try {
    pid = Number(readFileSync(path.join(path.dirname(file), item.id, "build.pid"), "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 1) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/**
 * Why a request may not be ended from outside the coordinator (`refusal`, with its `fix`), or
 * what to look at once it has been (`caution`). One that has not started ends at once. A
 * running upgrade ends only where that strands nothing: it waits for Dev's work, or its record
 * has not changed for 10 minutes and no Host build or coordinator handoff of this installation
 * runs. A Lab update ends only before it restarts anything; after that its own rollback in
 * Installation controls returns the Host to the previous release.
 * @returns {Promise<{refusal?: string, fix?: string, caution?: string}>}
 */
async function cancelVerdict(s, { kind, file, item }) {
  if (item.status !== "running") return {};
  const step = unfinishedStep(item);
  if (kind === "Lab update") {
    if (step && step.name !== "build")
      return {
        refusal: `It is already restarting the ${step.name === "host" ? "Host daemon" : "coordinator"}.`,
        fix: "Roll it back in Installation controls instead.",
      };
    const build = labBuildRunning(file, item);
    return build
      ? {
          refusal: `Its build (process group ${build}) is still running.`,
          fix: `Wait for the build, or stop it with \`kill -- -${build}\`, then run the command again.`,
        }
      : {};
  }
  if (waitsOnDev(item)) return {};
  if (!settled(s, file))
    return {
      refusal: "Its record changed in the last 10 minutes, so it may still be advancing.",
      fix: "Run the command again once it has not changed for 10 minutes.",
    };
  const build = hostBuildPattern(s);
  if (await processRunning(s, build))
    return {
      refusal: `A Host build for this installation is still running (pgrep -f '${build}' lists it).`,
      fix: "Wait for the build to finish. If it is hung, stop the process that command lists, then run the command again.",
    };
  const handoff = handoffPattern(s);
  if (await processRunning(s, handoff))
    return {
      refusal: `A coordinator handoff for this installation is still running (pgrep -f '${handoff}' lists it).`,
      fix: "Wait for the coordinator to finish restarting, then run the command again.",
    };
  return {
    caution: `It stopped during its ${step?.name ?? "last"} step, which may be half done. Check the installation afterwards with \`vorteo doctor\`.`,
  };
}

/**
 * Ends the active requests `ids` name in one coordinator journal the way the coordinator's own
 * cancel does: finished steps stand and the rest are not run. Written with no coordinator
 * running; each record keeps its revision, which undoTakeover matches to take the cancel back.
 */
function cancelIn(s, { kind, file }, ids, detail) {
  const journal = upgradeHistory(file);
  const ended = recordsOf(journal).filter(
    (item) => ids.includes(item.id) && ADMITTED.has(item.status),
  );
  for (const item of ended) {
    item.status = "cancelled";
    item.detail = detail;
    // The coordinator offers to retry an upgrade that kept its wait.
    delete item.safeWait;
    if (kind === "Lab update") {
      // The Lab journal's own cancel stamps the end and resets each unfinished step.
      item.finishedAt = s.context.now().toISOString();
      item.steps = (item.steps ?? []).map((step) =>
        ["pending", "running"].includes(step.status)
          ? { name: step.name, status: "skipped", detail: "Not run." }
          : step,
      );
    } else
      for (const step of item.steps ?? [])
        if (["pending", "running"].includes(step.status))
          Object.assign(step, { status: "skipped", detail });
  }
  if (ended.length) writeJson(file, journal);
}

const UPDATES_CHOICE =
  "Run it again with --pause-updates to switch updates to manual in the same step, keeping the channel (turn automatic updates back on in Settings, Maintenance once a release that fixes the problem is installed), or with --keep-automatic to leave them as they are.";

/**
 * Ends install requests the coordinator cannot end itself: release upgrades, source upgrades
 * and Lab updates that are pending, approved or stuck while running (cancelVerdict). Releases
 * 26.12.1003 to 26.12.1006 hold an upgrade that waits on an unreachable Dev for good, refuse to
 * cancel it and refuse every other update meanwhile, so this is the way out that needs no newer
 * coordinator. The owner runs it from a terminal, or an agent on the Host does: only the
 * coordinator's service restarts, on the release it already runs, so the Host daemon, Dev,
 * Docker, both release links and running agents are left alone.
 *
 * The coordinator caches its journals, so they are edited while it is stopped, and only if the
 * requests are then exactly the ones reviewed. When the coordinator does not come back, the
 * cancel is taken back record by record (undoTakeover) and the coordinator starts again.
 *
 * A coordinator on automatic updates checks for releases a minute after it starts and may begin
 * the next one, which can stick the same way. Cancelling an upgrade there needs the caller's
 * choice: `pauseUpdates` switches the saved policy to manual, keeping its channel, or
 * `keepAutomatic` leaves it. `checkOnly` reports what would happen and changes nothing.
 */
export async function cancelUpgrade(
  context,
  emit,
  {
    checkOnly = false,
    id,
    by,
    pauseUpdates = false,
    keepAutomatic = false,
    endHostJobs = process.env.VORTEO_CANCEL_END_HOST_JOBS === "1",
  } = {},
) {
  const { plan: installPlan } = loadInstall(context.root).data;
  const s = {
    install: { plan: installPlan },
    context,
    outputs: {},
    manager: createServiceManager(installPlan.services.manager, context),
    // The operator's override: end every unfinished Host restart job with the upgrade.
    endHostJobs,
  };
  if (checkOnly) return reportCancel(s, emit, id);
  const unlock = lockUpgrade(context.root);
  // A closed terminal waits for the coordinator to be back, as during a service switch.
  switching += 1;
  try {
    const review = await reviewCancel(s, id);
    const { requests, policy, automatic } = review;
    if (!requests.length) {
      emit({ status: "note", message: nothingToCancel(id) });
      emit({ result: { cancelled: [] } });
      return true;
    }
    refuseCancel(review, { pauseUpdates, keepAutomatic });
    const pause = automatic && pauseUpdates;
    emit({ step: "cancel", status: "progress", message: CANCEL_RESTART_NOTICE });
    await cancelWhileStopped(s, review, {
      id,
      pause,
      by,
      detail: `Cancelled outside the coordinator${by ? ` by ${by}` : ""}. Completed steps were kept.`,
    });
    for (const request of requests)
      emit({
        status: "note",
        message: `${requestName(request)} is cancelled; its finished steps were kept.${request.hostJob ? " Its own Host job was ended with it." : ""}${request.caution ? ` ${request.caution}` : ""}`,
      });
    if (pause)
      emit({
        status: "note",
        message: `Updates are now manual on the ${policy.channel === "beta" ? "beta" : "stable"} channel, so the coordinator offers new releases and installs none on its own. Turn automatic updates back on in Settings, Maintenance.`,
      });
    emit({
      result: {
        cancelled: requests.map((request) => {
          const { kind, id: ended, release } = describeRequest(request);
          return release ? { kind, id: ended, release } : { kind, id: ended };
        }),
        updatesPaused: pause,
      },
    });
    return true;
  } finally {
    switching -= 1;
    unlock();
  }
}

/** The active requests a cancel is about, all of them or the one `id` names. */
const cancelTargets = (s, id) =>
  activeRequests(s).filter((request) => !id || request.item.id === id);

/** What identifies the reviewed requests; the cancel writes only while it still matches. */
const cancelSignature = (requests) =>
  requests
    .map(({ file, item }) => JSON.stringify([file, item.id, item.revision ?? null, item.status]))
    .toSorted()
    .join("\n");

const restartJobsFile = (s) =>
  path.join(s.install.plan.paths.coordinatorState, "restart-jobs.json");

/**
 * The Host restart job a release or source upgrade created for its own Host step, while that job
 * is not finished. The upgrade record names it in `private.hostJobId` (release-upgrades.ts
 * runHost). An installer-made Host records `installer-<upgrade id>` there instead, which is no
 * restart job and matches none. Upgrades record no Dev job, and a Lab update's restarts are not
 * covered: a Lab update is refused once it restarts anything.
 */
function ownedHostJob(s, { kind, item }) {
  const id = kind === "Lab update" ? undefined : item.private?.hostJobId;
  if (!id) return null;
  const job = (readJson(restartJobsFile(s)) ?? []).find(
    (candidate) => candidate.id === id && candidate.target === "host",
  );
  return job && ADMITTED.has(job.status) ? job : null;
}

/**
 * The IDs of the unfinished Host jobs a cancel ends with its upgrades: each upgrade's own job,
 * and with the operator's override (`--end-host-jobs`) every unfinished Host restart job. The
 * override exists for a machine that stays held after its owner tried to restart the Host out
 * of a stuck upgrade: that restart request is another Host job, and it would otherwise make the
 * cancel refuse again. It applies only when the cancel ends a release or source upgrade.
 */
function ownedHostJobIds(s, requests) {
  const own = requests.flatMap((request) => {
    const job = ownedHostJob(s, request);
    return job ? [job.id] : [];
  });
  if (!s.endHostJobs || !requests.some((request) => request.kind !== "Lab update"))
    return new Set(own);
  const every = (readJson(restartJobsFile(s)) ?? [])
    .filter((job) => job.target === "host" && ADMITTED.has(job.status))
    .map((job) => job.id);
  return new Set([...own, ...every]);
}

/**
 * Ends the Host jobs of the upgrades a cancel ends, with no coordinator running, so none restarts
 * the Host later or stays in the queue. One the coordinator had not dispatched is rejected, as
 * its own cancel of a queued restart does. One it had dispatched is failed, as its startup does
 * to an interrupted restart: left running, a coordinator that can observe Host updates would
 * keep following it and keep its hold on new messages (restarts.ts activate). The job keeps its
 * finish-turns fields, so the coordinator releases that hold on its first drain after it starts
 * (restarts.ts releaseFinishedHolds). Returns whether it wrote.
 */
function endOwnedHostJobs(s, requests, by) {
  const owned = ownedHostJobIds(s, requests);
  if (!owned.size) return false;
  const who = `outside the coordinator${by ? ` by ${by}` : ""}`;
  const jobs = readJson(restartJobsFile(s));
  for (const job of jobs.filter((candidate) => owned.has(candidate.id)))
    Object.assign(
      job,
      job.status === "running"
        ? {
            status: "failed",
            detail: `Ended ${who} with its upgrade. Inspect target before requesting a new restart.`,
          }
        : { status: "rejected", detail: `Cancelled ${who} with its upgrade.` },
    );
  writeJson(restartJobsFile(s), jobs);
  return true;
}

/** The pid of the coordinator that answers health, or null when none does. */
async function coordinatorPid(s) {
  try {
    return (await coordinatorHealth(s, s.install.plan.ports.coordinator)).pid ?? null;
  } catch {
    return null;
  }
}

/**
 * Other work the coordinator drives, which restarting it would fail or strand: a running request
 * this cancel leaves alone, a restart job, a custom domain change or an open coordinator request.
 *
 * The Host job of an upgrade this cancel ends is not other work. The upgrade created it, and the
 * cancel ends it with the upgrade (endOwnedHostJobs). Counting it made the command refuse the
 * stuck upgrade it exists to end, because of that upgrade's own job. Any other restart job
 * still blocks.
 */
async function cancelConflict(s, requests) {
  const kept = activeRequests(s).find(
    (request) =>
      request.item.status === "running" &&
      !requests.some((target) => target.item.id === request.item.id),
  );
  if (kept) return `${requestName(kept)} is running and is not one this cancel ends.`;
  const { coordinatorState: state, coordinatorReleaseLink } = s.install.plan.paths;
  return (
    lifecycleJobConflict(state, ownedHostJobIds(s, requests)) ??
    customDomainConflict(s, state) ??
    // Read with the reader of the release the coordinator runs.
    (await coordinatorRequestConflict(s, state, coordinatorReleaseLink))
  );
}

/**
 * Each target with its verdict, other work a coordinator restart would interrupt, the saved
 * update policy, and whether that policy would start another release once a cancelled release
 * upgrade no longer holds the queue.
 */
async function reviewCancel(s, id) {
  assertNoDetachedInstaller(s);
  const requests = [];
  for (const request of cancelTargets(s, id))
    requests.push({
      ...request,
      ...(await cancelVerdict(s, request)),
      hostJob: ownedHostJob(s, request),
    });
  const conflict = requests.length ? await cancelConflict(s, requests) : null;
  const policy = readJson(updatePolicyFile(s))?.policy;
  const automatic =
    policy?.mode === "automatic" && requests.some((request) => request.kind === "upgrade");
  return { requests, conflict, policy, automatic };
}

const CANCEL_CONFLICT_FIX =
  "Wait for it to finish or cancel it in Installation controls, then run the command again. If it is a Host restart that Installation controls cannot cancel, run the command with --end-host-jobs to end it with the upgrade.";

/** A reviewed request as the command reports it. */
function describeRequest({ kind, item, refusal, fix, caution, hostJob }) {
  const described = { kind, id: item.id, status: item.status };
  if (item.release) described.release = item.release;
  const step = unfinishedStep(item);
  if (step) described.step = step.name;
  described.cancellable = !refusal;
  if (refusal) Object.assign(described, { reason: refusal, fix });
  if (caution) described.caution = caution;
  // The upgrade's own Host job, which the cancel ends with it.
  if (hostJob) described.hostJob = hostJob.id;
  return described;
}

const nothingToCancel = (id) =>
  id
    ? `No active install request has the ID ${id}.`
    : "No install request is pending, approved or running.";

const HOST_JOB_ENDS =
  "Its own Host job will be ended with it, so that job neither restarts the Host later nor keeps new messages held.";

const EVERY_HOST_JOB_ENDS =
  "Every unfinished Host restart job will be ended with it, because --end-host-jobs was given.";

const AUTOMATIC_NEXT =
  "This installation installs new releases automatically, so its coordinator may start the next one about a minute after the cancel.";

/** `cancel-upgrade --check`: says what a cancel would do and changes nothing. */
async function reportCancel(s, emit, id) {
  const { requests, conflict, automatic } = await reviewCancel(s, id);
  const answers = (await coordinatorPid(s)) !== null;
  for (const request of requests) {
    const verdict = request.refusal
      ? `It cannot be cancelled now. ${request.refusal} ${request.fix}`
      : `It can be cancelled.${request.hostJob ? ` ${HOST_JOB_ENDS}` : ""}${request.caution ? ` ${request.caution}` : ""}`;
    emit({
      status: "note",
      message: `${requestName(request)} is ${request.item.status}. ${verdict}`,
    });
  }
  if (!requests.length)
    emit({
      status: "note",
      message: `${nothingToCancel(id)}${answers ? "" : " The coordinator does not answer; run the installer with --repair."}`,
    });
  if (conflict)
    emit({
      status: "note",
      message: `Nothing can be cancelled now, because the coordinator would restart. ${conflict} ${CANCEL_CONFLICT_FIX}`,
    });
  if (automatic) emit({ status: "note", message: `${AUTOMATIC_NEXT} ${UPDATES_CHOICE}` });
  if (s.endHostJobs && requests.length) emit({ status: "note", message: EVERY_HOST_JOB_ENDS });
  emit({
    result: {
      requests: requests.map((request) => describeRequest(request)),
      ...(conflict ? { conflict } : {}),
      automaticUpdates: automatic,
      coordinatorAnswers: answers,
    },
  });
  return true;
}

/**
 * Throws unless every reviewed request may end, the restart interrupts nothing else and an
 * automatic installation got its choice.
 */
function refuseCancel({ requests, conflict, automatic }, { pauseUpdates, keepAutomatic }) {
  const refused = requests.find((request) => request.refusal);
  if (refused)
    throw new InstallerError(
      `${requestName(refused)} is ${refused.item.status} and cannot be cancelled now. ${refused.refusal}`,
      refused.fix,
    );
  if (conflict)
    throw new InstallerError(
      `The cancel restarts the coordinator, which would interrupt other work. ${conflict}`,
      CANCEL_CONFLICT_FIX,
    );
  if (automatic && pauseUpdates === keepAutomatic)
    throw new InstallerError(
      pauseUpdates ? "Pass either --pause-updates or --keep-automatic, not both." : AUTOMATIC_NEXT,
      UPDATES_CHOICE,
    );
}

/**
 * Throws unless the stopped coordinator left what the cancel reviewed. As it stopped it had its
 * last chance to end, advance or admit a request, accept other work or save an update setting,
 * and nothing is written over any of those.
 */
async function confirmStopped(s, id, { requests, policy }) {
  const again = "Run the command again to review the installation as it is now.";
  if (cancelSignature(cancelTargets(s, id)) !== cancelSignature(requests))
    throw new InstallerError("An install request changed while the coordinator stopped", again);
  const conflict = await cancelConflict(s, requests);
  if (conflict)
    throw new InstallerError(
      `Other work began while the coordinator stopped. ${conflict}`,
      CANCEL_CONFLICT_FIX,
    );
  if (JSON.stringify(readJson(updatePolicyFile(s))?.policy) !== JSON.stringify(policy))
    throw new InstallerError("The update settings changed while the coordinator stopped", again);
}

/**
 * Stops the coordinator, confirms nothing changed as it stopped, ends the reviewed requests,
 * switches updates to manual when `pause`, and starts the coordinator again. A failure anywhere
 * takes the edits back with the coordinator stopped, starts it and throws.
 */
async function cancelWhileStopped(s, review, { id, pause, by, detail }) {
  const { requests } = review;
  const { plan } = s.install;
  const service = plan.services.coordinator;
  const before = await coordinatorPid(s);
  const ready = () => coordinatorReady(s, plan.ports.coordinator, before);
  let paused;
  let jobs;
  const undo = () => {
    undoTakeover(s);
    // The restart jobs go back only while they still are what the cancel wrote.
    if (jobs?.after && sameBytes(journalCopy(jobs.before.file).data, jobs.after.data)) {
      privateWrite(jobs.before.file, jobs.before.data);
      utimesSync(jobs.before.file, jobs.before.atime, jobs.before.mtime);
    }
    // The policy goes back only while it still is what the cancel wrote.
    if (paused && sameBytes(journalCopy(paused.before.file).data, paused.after.data)) {
      privateWrite(paused.before.file, paused.before.data);
      utimesSync(paused.before.file, paused.before.atime, paused.before.mtime);
    }
  };
  try {
    await stopService(s, service);
    await confirmStopped(s, id, review);
    const ids = requests.map((request) => request.item.id);
    // One journal for each kind of request.
    const journals = new Map(requests.map((request) => [request.file, request]));
    s.takenOver = [...journals.keys()].map((file) => ({ before: journalCopy(file) }));
    for (const request of journals.values()) cancelIn(s, request, ids, detail);
    for (const taken of s.takenOver) taken.after = journalCopy(taken.before.file);
    // Decided from the jobs as they are now, like the conflict check confirmStopped just made.
    jobs = { before: journalCopy(restartJobsFile(s)) };
    if (endOwnedHostJobs(s, requests, by)) jobs.after = journalCopy(restartJobsFile(s));
    if (pause) {
      paused = { before: journalCopy(updatePolicyFile(s)) };
      // From the file as it is now, which confirmStopped matched against the review.
      const saved = readJson(updatePolicyFile(s));
      writeJson(updatePolicyFile(s), { ...saved, policy: { ...saved.policy, mode: "manual" } });
      paused.after = journalCopy(updatePolicyFile(s));
    }
    await s.manager.start(service);
    await ready();
  } catch (error) {
    // returnService stops the coordinator again when it can, undoes the edits and starts it.
    const restored = await returnService(s, { service, ready, undo });
    throw new InstallerError(
      `The cancel did not complete: ${error.message.replace(/\.$/, "")}.${restored || " The requests and the coordinator are as they were."}`,
      error.fix ??
        `The coordinator's logs are in ${plan.paths.logs}. Run the command again; if the coordinator does not answer, run the installer with --repair.`,
      { cause: error },
    );
  }
}

export const UPGRADE_STEPS = {
  "upgrade-check": check,
  "upgrade-release": releaseStep,
  "upgrade-snapshot": snapshot,
  "upgrade-settings": settingsStep,
  "upgrade-host": hostStep,
  "upgrade-coordinator": coordinatorStep,
  "upgrade-convert": convertStep,
  "upgrade-dev-build": devBuildStep,
  "upgrade-dev": devStep,
  "upgrade-guest-client": guestClientStep,
  "upgrade-verify": verify,
  "upgrade-finish": finish,
  "follow-check": followCheck,
  "follow-finish": followFinish,
};

/**
 * Opens state/upgrade.json for `plan`. An unfinished upgrade to the same release resumes;
 * any other starts afresh, keeping the releases an unfinished one recorded as previous
 * so a rollback still returns to what ran before either.
 */
function readUpgradeJournalForPlan(plan) {
  const existing = readJournal(plan.paths.journal);
  if (existing && existing.installationId !== plan.installationId)
    throw new InstallerError(
      `${plan.paths.journal} belongs to installation ${existing.installationId}.`,
      "Pass this installation's folder with --root.",
    );
  if (existing && !existing.completedAt && Boolean(existing.plan.upgrade) !== plan.upgrade)
    throw new InstallerError(
      `An unfinished ${existing.plan.upgrade ? "installation upgrade" : "settings update"} has a different mode from this request.`,
      "Rerun the original installer operation to finish it first.",
    );
  return existing;
}

function openUpgradeJournal(plan, context, existing) {
  if (
    existing &&
    !existing.completedAt &&
    existing.plan.to.revision === plan.to.revision &&
    existing.plan.devContainer === plan.devContainer &&
    existing.plan.devLifecycleRevision === plan.devLifecycleRevision
  )
    return createJournalHandle(plan.paths.journal, existing, context.now);
  const carried = existing && !existing.completedAt ? existing.outputs : {};
  const keep = ["previousHost", "previousCoordinator", "devPreviousImage", "devPreviousRelease"];
  const data = {
    version: 1,
    installationId: plan.installationId,
    startedAt: context.now().toISOString(),
    plan,
    steps: {},
    outputs: Object.fromEntries(
      keep.filter((key) => carried[key]).map((key) => [key, carried[key]]),
    ),
  };
  const handle = createJournalHandle(plan.paths.journal, data, context.now);
  handle.save();
  return handle;
}

export function validateUpgradePlan(plan, context) {
  if (
    !plan ||
    plan.kind !== "upgrade" ||
    plan.version !== PLAN_VERSION ||
    !Array.isArray(plan.steps)
  )
    throw new InstallerError(
      "This is not an upgrade plan.",
      "Create one with `main.mjs plan --upgrade`.",
    );
  if (plan.platform !== context.platform || path.resolve(plan.paths.root) !== context.root)
    throw new InstallerError(
      `The plan upgrades ${plan.paths.root} on ${plan.platform}, not ${context.root} on ${context.platform}.`,
      "Plan again on this machine with this --root.",
    );
  const unknown = plan.steps.filter((step) => !UPGRADE_STEPS[step]);
  if (unknown.length)
    throw new InstallerError(`Unknown upgrade steps: ${unknown.join(", ")}.`, "Plan again.");
  return plan;
}

/**
 * Applies an upgrade plan, resuming an unfinished one. Returns false on failure. With
 * `leaveDev` the run never builds, restarts or replaces Dev: it leaves an unreachable Dev to
 * the new coordinator, and stops before the snapshot and any restart when it would have to
 * update Dev itself (refuseTouchingDev).
 */
export async function applyUpgrade(plan, context, emit, { leaveDev = false } = {}) {
  validateUpgradePlan(plan, context);
  const install = loadInstall(context.root);
  if (install.data.installationId !== plan.installationId)
    throw new InstallerError(
      `${context.root} holds installation ${install.data.installationId}, not ${plan.installationId}.`,
      "Plan again for this installation.",
    );
  const installJournal = createJournalHandle(install.file, install.data, context.now);
  const release = lockUpgrade(context.root);
  try {
    const participation = await installedDevParticipation(install.data.plan);
    if (
      plan.devContainer !== participation.enabled ||
      plan.devLifecycleRevision !== participation.revision
    )
      throw new InstallerError(
        "Dev participation changed since this upgrade was planned.",
        "Plan the upgrade again with the current Dev setting.",
      );
    return await runUpgrade(plan, context, emit, install, installJournal, {
      effectiveConfig: participation.config,
      leaveDev,
    });
  } finally {
    release();
  }
}

/**
 * One installer upgrade at a time per installation. The lock appears complete in one step,
 * a hard link of a written file, and is never taken from another run: one left by a run
 * that was killed outright is reported with the file to remove. It is released on any exit
 * of this process, including Ctrl-C, which main.mjs turns into process.exit.
 */
/** When process `pid` started, as `ps` prints it, or null when no such process runs. */
function processStart(pid) {
  if (!Number.isInteger(pid) || pid < 1) return null;
  try {
    return (
      execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null
    );
  } catch {
    return null;
  }
}

/**
 * Who holds the upgrade lock. `held` only while the process that wrote it still runs: the
 * same process ID started at the same time. A lock from before start times were recorded is
 * held while any process has its ID.
 */
function lockState(file) {
  const lock = readJson(file);
  const started = processStart(lock?.pid);
  return {
    pid: lock?.pid ?? null,
    held: started !== null && (!lock.startedAt || lock.startedAt === started),
  };
}

function lockUpgrade(root) {
  const file = path.join(root, "state", "upgrade.lock");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  const started = processStart(process.pid);
  writeFileSync(
    temporary,
    JSON.stringify({ pid: process.pid, ...(started ? { startedAt: started } : {}) }) + "\n",
    { mode: 0o600 },
  );
  try {
    try {
      linkSync(temporary, file);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const state = lockState(file);
      // A lock that names no process cannot be shown abandoned, so it is never taken.
      if (!Number.isInteger(state.pid))
        throw new InstallerError(
          `An earlier installer run stopped without releasing ${file}, which names no process.`,
          `Check that no installer is running, remove ${file}, then rerun the installer to resume.`,
        );
      if (state.held)
        throw new InstallerError(
          `Another installer (process ${state.pid}) is upgrading ${root}.`,
          `Wait for it to finish, then rerun the installer. If process ${state.pid} is not an installer, remove ${file}.`,
        );
      // Its holder is gone, or that process ID now belongs to a process started at another
      // time: the run that took the lock was killed. Taken over once; a second run doing the
      // same at this moment loses the link and is refused above on its next try.
      rmSync(file, { force: true });
      linkSync(temporary, file);
    }
  } finally {
    rmSync(temporary, { force: true });
  }
  const release = () => {
    if (readJson(file)?.pid === process.pid) rmSync(file, { force: true });
  };
  process.once("exit", release);
  return () => {
    process.removeListener("exit", release);
    release();
  };
}

async function runUpgrade(plan, context, emit, install, installJournal, options) {
  const { effectiveConfig, leaveDev } = options;
  const preflight = { plan, context, install: install.data, effectiveConfig };
  const existing = readUpgradeJournalForPlan(plan);
  if (!plan.upgrade && plan.steps.includes("upgrade-coordinator")) assertNoLabUpdate(preflight);
  // Do not create an unfinished installer journal while an active Lab job owns the update.
  const endedLab = plan.upgrade ? await recoverStalledLabUpdate(preflight, emit) : null;
  if (plan.upgrade) {
    const { hostReleaseLink, coordinatorReleaseLink } = install.data.plan.paths;
    const host = linkedRelease(hostReleaseLink)?.release;
    const coordinator = linkedRelease(coordinatorReleaseLink)?.release;
    if (host && coordinator && host !== coordinator)
      emit({
        status: "note",
        message: `Before this upgrade: Host ${path.basename(host)}, coordinator ${path.basename(coordinator)}.`,
      });
  }
  const journal = openUpgradeJournal(plan, context, existing);
  if (endedLab) journal.output({ endedLab });
  // Before any step: a conversion an earlier run was killed in leaves two layouts mixed.
  await recoverConversion({ ...preflight, installJournal }, emit);
  const state = {
    plan: journal.data.plan,
    install: { plan: install.data.plan, outputs: install.data.outputs },
    effectiveConfig,
    leaveDev,
    installJournal,
    context,
    journal,
    outputs: journal.data.outputs,
    manager: createServiceManager(install.data.plan.services.manager, context),
    // Resumed upgrades skip completed steps. The lock stays held through the last switch.
    beforeSwitch: () => {
      assertNoDetachedInstaller(state);
      assertNoLabUpdate(state);
    },
  };
  if (!(await runSteps(state.plan.steps, state, emit, { stopAfter: exitAfterHangup })))
    return false;
  emit({
    result: {
      ...installResult(install.data.plan, install.data.outputs),
      ...(plan.settings.name !== undefined ? { name: plan.settings.name } : {}),
      ...(plan.upgrade ? { upgraded: { from: plan.from, to: plan.to } } : {}),
    },
  });
  return true;
}
