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
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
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
import { JOURNAL, readEnvFile } from "./detect.mjs";
import { releaseRevision } from "./host-adoption.mjs";
import { buildRelease, loadServerModules, waitForInstallation } from "./host-installation.mjs";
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
import { InstallerError, privateWrite, writeJson } from "./primitives.mjs";
import { STEPS, pointLink } from "./steps.mjs";
import { writeSystemSource } from "../lib/system-source.mjs";
import { compareVersions as compareCalendarVersions, parseTag } from "../vorteo-version.mjs";

export const UPGRADE_JOURNAL = path.join("state", "upgrade.json");
export const FOLLOW_JOURNAL = path.join("state", "coordinator-follow.json");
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
  // A Host installation upgraded in place that kept Host source updates moves its Host
  // through those updates; repointing its link here would desynchronize them.
  if (config.sourceUpdates)
    return {
      reason: "This installation installs Host releases through Host source updates.",
      fix: "Upgrade it from Settings, Installation, in the Vorteo interface.",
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

export function upgradeSteps({ devContainer, upgrade, settings, restartCoordinator }) {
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
    "upgrade-host",
    "upgrade-coordinator",
    ...(devContainer ? ["upgrade-dev", "upgrade-guest-client"] : []),
    "upgrade-verify",
    "upgrade-finish",
  ];
}

function label(side) {
  if (side?.version) return `${side.version}${side.release ? ` (${side.release})` : ""}`;
  return side?.revision ? side.revision.slice(0, 12) : "an unknown release";
}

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
    if (plan.devContainer && plan.to.release && plan.offlineDevUpdate)
      lines.push(
        "Leave Dev untouched when it cannot be reached; the coordinator updates it once it reconnects and is idle",
      );
    lines.push(
      "Keep the identity, owner password, homes, agents, Projects folder, ports, routes and data",
    );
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
  const unsupported = unsupportedReason(install);
  const report = { installed, target, comparison, settings: current };
  if (unsupported) return { ...report, unsupported };
  const upgrade = !settingsOnly && ["newer", "different", "unfinished"].includes(comparison);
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
    ...(dev.revision ? { devLifecycleRevision: dev.revision } : {}),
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
  const { install, context } = s;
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
async function stopService(s, service) {
  const { manager } = s;
  await manager.stop(service);
  if (manager.kind !== "launchd") return;
  // launchd unloads after bootout returns, and bootstrapping the label sooner fails. It kills a
  // job that ignores the stop after 20 seconds, so one still loaded after 30 has not stopped.
  for (let wait = 0; await manager.isRegistered(service); wait += 1) {
    if (wait === 120) throw new Error("launchd still had it loaded 30 seconds after the stop");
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
async function returnService(s, { link, service, ready, previous, undo }) {
  const { manager } = s;
  if (!previous && !undo) return "";
  try {
    if (previous) pointLink(link, previous);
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

async function hostStep(s) {
  assertSupportedDevParticipation(s);
  await assertNoInterfaceUpgrade(s);
  const { connectInstallationDaemon } = await modules(s);
  const current = config(s);
  await switchService(s, {
    link: s.install.plan.paths.hostReleaseLink,
    service: s.install.plan.services.host,
    output: "previousHost",
    name: "Host daemon",
    ready: () =>
      waitFor(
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
      ),
  });
  const commandMessage = installCommand({
    home: s.context.home,
    root: s.context.root,
    source: s.install.plan.paths.hostReleaseLink,
    node: s.install.plan.executables.node,
    env: s.context.env,
    platform: s.context.platform,
  });
  return { message: `The Host daemon runs ${label(s.plan.to)}. ${commandMessage}` };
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
  return { message: `The coordinator runs ${label(s.plan.to)}.` };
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
          completedAt: context.now().toISOString(),
        },
      ].slice(-20),
    });
  }
  s.journal.complete();
  return {
    message: plan.upgrade
      ? `Upgraded to ${label(plan.to)}. The previous release stays in ${s.outputs.previousHost ?? path.dirname(plan.release)}.${s.outputs.devDeferred ? ` ${DEV_DEFERRED}` : ""}`
      : "Saved the settings.",
  };
}

// Coordinator follow ------------------------------------------------------------------

/**
 * The first job the coordinator would fail or strand when it restarts (restarts.ts activate):
 * approved or running work, including restarts approved to wait for idle agents, and
 * preparation still under way.
 */
function lifecycleJobConflict(state) {
  for (const job of readJson(path.join(state, "restart-jobs.json")) ?? []) {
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
  const lab = active(readJson(path.join(state, "lab-updates", "journal.json"))?.updates, [
    "approved",
    "running",
  ]);
  if (lab) return `A lab update is ${lab.status}.`;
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
  { checkOnly = false, id, by, pauseUpdates = false, keepAutomatic = false } = {},
) {
  const { plan: installPlan } = loadInstall(context.root).data;
  const s = {
    install: { plan: installPlan },
    context,
    outputs: {},
    manager: createServiceManager(installPlan.services.manager, context),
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
      detail: `Cancelled outside the coordinator${by ? ` by ${by}` : ""}. Completed steps were kept.`,
    });
    for (const request of requests)
      emit({
        status: "note",
        message: `${requestName(request)} is cancelled; its finished steps were kept.${request.caution ? ` ${request.caution}` : ""}`,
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
    lifecycleJobConflict(state) ??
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
  const requests = [];
  for (const request of cancelTargets(s, id))
    requests.push({ ...request, ...(await cancelVerdict(s, request)) });
  const conflict = requests.length ? await cancelConflict(s, requests) : null;
  const policy = readJson(updatePolicyFile(s))?.policy;
  const automatic =
    policy?.mode === "automatic" && requests.some((request) => request.kind === "upgrade");
  return { requests, conflict, policy, automatic };
}

const CANCEL_CONFLICT_FIX =
  "Wait for it to finish or cancel it in Installation controls, then run the command again.";

/** A reviewed request as the command reports it. */
function describeRequest({ kind, item, refusal, fix, caution }) {
  const described = { kind, id: item.id, status: item.status };
  if (item.release) described.release = item.release;
  const step = unfinishedStep(item);
  if (step) described.step = step.name;
  described.cancellable = !refusal;
  if (refusal) Object.assign(described, { reason: refusal, fix });
  if (caution) described.caution = caution;
  return described;
}

const nothingToCancel = (id) =>
  id
    ? `No active install request has the ID ${id}.`
    : "No install request is pending, approved or running.";

const AUTOMATIC_NEXT =
  "This installation installs new releases automatically, so its coordinator may start the next one about a minute after the cancel.";

/** `cancel-upgrade --check`: says what a cancel would do and changes nothing. */
async function reportCancel(s, emit, id) {
  const { requests, conflict, automatic } = await reviewCancel(s, id);
  const answers = (await coordinatorPid(s)) !== null;
  for (const request of requests) {
    const verdict = request.refusal
      ? `It cannot be cancelled now. ${request.refusal} ${request.fix}`
      : `It can be cancelled.${request.caution ? ` ${request.caution}` : ""}`;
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
async function cancelWhileStopped(s, review, { id, pause, detail }) {
  const { requests } = review;
  const { plan } = s.install;
  const service = plan.services.coordinator;
  const before = await coordinatorPid(s);
  const ready = () => coordinatorReady(s, plan.ports.coordinator, before);
  let paused;
  const undo = () => {
    undoTakeover(s);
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
function openUpgradeJournal(plan, context) {
  const existing = readJournal(plan.paths.journal);
  if (existing && existing.installationId !== plan.installationId)
    throw new InstallerError(
      `${plan.paths.journal} belongs to installation ${existing.installationId}.`,
      "Pass this installation's folder with --root.",
    );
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
function lockUpgrade(root) {
  const file = path.join(root, "state", "upgrade.lock");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ pid: process.pid }) + "\n", { mode: 0o600 });
  try {
    linkSync(temporary, file);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const holder = readJson(file)?.pid;
    let alive = true;
    try {
      process.kill(holder, 0);
    } catch {
      alive = false;
    }
    throw new InstallerError(
      alive
        ? `Another installer (process ${holder}) is upgrading ${root}.`
        : `An earlier installer run${holder ? ` (process ${holder})` : ""} stopped without releasing ${file}.`,
      alive
        ? "Wait for it to finish, then rerun the installer."
        : `Check that no installer is running, remove ${file}, then rerun the installer to resume.`,
    );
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
  const journal = openUpgradeJournal(plan, context);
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
