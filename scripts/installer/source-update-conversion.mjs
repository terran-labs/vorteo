// What converting an installation from Host source updates to the standard installer layout
// depends on, read from the machine itself, and the two files the conversion rewrites.
// upgrade.mjs asks before it plans and again before it stops anything: every answer here is
// either handled or a refusal that names the file and the value, since these installations
// were set up by hand and differ from one another.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hostClientFile } from "./coordinator-config.mjs";
import { COORDINATOR_ENTRYPOINT, SUPERVISOR_ENTRYPOINT, WEB_DIST } from "./host-installation.mjs";

const PLUTIL = "/usr/bin/plutil";
const LAUNCHCTL = "/bin/launchctl";

/** packages/server/scripts/managed-release.ts: with both set, the supervisor starts only a
 * release inside the root that carries a source update receipt. */
const MANAGED_LINK = "PASEO_MANAGED_RELEASE_LINK";
const MANAGED_ROOT = "PASEO_MANAGED_RELEASE_ROOT";
const RELEASE_SEALS = "VORTEO_RELEASE_SEALS";
/** Names the Host's installation client. Without it and without the managed variables, the
 * supervisor and worker rename their processes (supervisor-entrypoint.ts, daemon-worker.ts),
 * and the coordinator can no longer match the worker by its arguments (observeHostWorker). */
const CLIENT_CONFIG = "VORTEO_INSTALLATION_CLIENT_CONFIG";

const REPORT = "Report this message; the installation was not changed.";

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * The only environment variables whose values are ever printed: paths this conversion acts on
 * and the seals switch. Every other variable is named and never shown, in the inspection and in
 * any refusal, since launchers can carry tokens and those messages are meant to be passed on.
 */
const SHOWN_VARIABLES = new Set([
  "PASEO_HOME",
  MANAGED_LINK,
  MANAGED_ROOT,
  CLIENT_CONFIG,
  RELEASE_SEALS,
  "HOME",
]);

/** Variable names, with the values of those in SHOWN_VARIABLES only. */
function describeEnvironment(entries) {
  return (
    Object.entries(entries ?? {})
      .map(([name, value]) => (SHOWN_VARIABLES.has(name) ? `${name}=${value}` : name))
      .join(", ") || "(none)"
  );
}

/** A path, or a flag without a value: the only arguments that are printed. */
const printable = (item) => /^\/[^=\s]*$/.test(item) || /^--?[A-Za-z][A-Za-z0-9-]*$/.test(item);

/** Arguments in full when each is a path or a bare flag; otherwise only how many there are. */
function describeArguments(args) {
  if (!Array.isArray(args)) return "(none)";
  return args.every((item) => typeof item === "string" && printable(item))
    ? JSON.stringify(args)
    : `${args.length} arguments, not shown because some are neither paths nor plain flags`;
}

/** Where two argument lists differ, by position, without showing either. */
function argumentDifference(loaded, written) {
  const positions = [];
  for (let at = 0; at < Math.max(loaded.length, written.length); at += 1)
    if (loaded[at] !== written[at]) positions.push(at + 1);
  return `${loaded.length} loaded and ${written.length} in the file, differing at position ${positions.join(", ")}`;
}

/** A launchd agent's definition as plutil reads it, or null when it cannot. */
async function plistJson(context, file) {
  try {
    const value = JSON.parse(await context.run(PLUTIL, ["-convert", "json", "-o", "-", file]));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The arguments, environment and definition file of a loaded launchd job, from the top-level
 * records of `launchctl print`: null when no job is loaded under the label, and `unreadable`
 * when the output does not have the one arguments record this reads.
 */
async function loadedJob(context, service) {
  let output;
  try {
    output = await context.run(LAUNCHCTL, ["print", service]);
  } catch {
    return null;
  }
  const block = (name) =>
    [...output.matchAll(new RegExp(`^\\t${name} = \\{\\n([\\s\\S]*?)^\\t\\}$`, "gm"))].map(
      (match) => match[1].split("\n").filter((line) => line.trim()),
    );
  const args = block("arguments");
  const environments = block("environment");
  if (args.length !== 1 || environments.length > 1) return { unreadable: true };
  const environment = {};
  for (const line of environments[0] ?? []) {
    const separator = line.indexOf(" => ");
    if (separator < 0) return { unreadable: true };
    environment[line.slice(0, separator).trim()] = line.slice(separator + 4);
  }
  return {
    file: /^\tpath = (.+)$/m.exec(output)?.[1] ?? null,
    arguments: args[0].map((line) => line.trim()),
    environment,
  };
}

/** Why the job launchd has loaded is not the one its file describes, or null. */
async function loadedJobRefusal(context, { service, file, definition }) {
  const loaded = await loadedJob(context, service);
  if (!loaded) return null;
  const reload = `Load the file as it is (launchctl bootout ${service}, then launchctl bootstrap ${service.split("/").slice(0, 2).join("/")} ${file}) or correct the file, then rerun the installer.`;
  if (loaded.unreadable)
    return [`the arguments of the loaded job ${service} cannot be read from launchctl print.`];
  if (loaded.file !== file)
    return [`the loaded job ${service} was loaded from ${loaded.file}, not ${file}.`, reload];
  if (!isDeepStrictEqual(loaded.arguments, definition.ProgramArguments))
    return [
      `the loaded job ${service} does not run the arguments ${file} names (${argumentDifference(loaded.arguments, definition.ProgramArguments)}).`,
      reload,
    ];
  // Named, never shown: a variable that differs may be a credential.
  const variable = Object.entries(definition.EnvironmentVariables ?? {}).find(
    ([name, value]) => loaded.environment[name] !== value,
  );
  if (variable)
    return [
      `the loaded job ${service} has a different value for ${variable[0]} than ${file} sets.`,
      reload,
    ];
  const extra = [MANAGED_LINK, MANAGED_ROOT, RELEASE_SEALS].find(
    (name) => name in loaded.environment && !(name in (definition.EnvironmentVariables ?? {})),
  );
  return extra
    ? [`the loaded job ${service} sets ${extra}, which ${file} does not.`, reload]
    : null;
}

/** Adoption recorded the source updates' link as the Host's release link. */
function linkRefusal({ paths, config, oldLink, newLink }) {
  if (config.deployment?.hostReleaseLink !== oldLink || paths.hostReleaseLink !== oldLink)
    return [
      `${paths.coordinatorConfig} selects Host releases through ${oldLink} (sourceUpdates.currentReleaseLink), but deployment.hostReleaseLink is ${config.deployment?.hostReleaseLink} and the installer recorded ${paths.hostReleaseLink}.`,
    ];
  if (config.deployment?.coordinator?.releaseLink !== paths.coordinatorReleaseLink)
    return [
      `${paths.coordinatorConfig} names ${config.deployment?.coordinator?.releaseLink} as deployment.coordinator.releaseLink, and the installer recorded ${paths.coordinatorReleaseLink}.`,
    ];
  // The standard link sits beside the releases the installer builds.
  if (path.dirname(newLink) !== path.join(paths.host, "releases"))
    return [
      `the coordinator's release link ${paths.coordinatorReleaseLink} is not in ${path.join(paths.host, "releases")}, where the installer builds releases.`,
    ];
  if (newLink === oldLink) return null;
  let target = null;
  try {
    lstatSync(newLink);
    target = lstatSync(newLink).isSymbolicLink() ? readlinkSync(newLink) : "a file or folder";
  } catch {
    return null;
  }
  return [
    `${newLink}, the standard Host release link, already exists (${target}) although the Host runs through ${oldLink}.`,
    `Move ${newLink} aside if nothing uses it, then rerun the installer.`,
  ];
}

/** Both definitions as parsed, with the exact arguments each service must start with. */
async function serviceRefusal(context, facts) {
  const { paths, oldLink, files } = facts;
  for (const role of ["host", "coordinator"]) {
    const definition = await plistJson(context, files[role]);
    const args = definition?.ProgramArguments;
    if (!Array.isArray(args) || !args.every((item) => typeof item === "string"))
      return [`${files[role]} cannot be read as a launchd agent with ProgramArguments.`];
    const environment = definition.EnvironmentVariables ?? {};
    if (typeof environment !== "object" || Array.isArray(environment))
      return [`${files[role]} has no readable EnvironmentVariables.`];
    facts[role] = definition;
  }
  const supervisor = path.join(oldLink, SUPERVISOR_ENTRYPOINT);
  const hostArgs = facts.host.ProgramArguments;
  if (hostArgs.filter((item) => item === supervisor).length !== 1)
    return [
      `the Host service file ${files.host} starts ${describeArguments(hostArgs)}, which does not name ${supervisor} exactly once, so moving the release link would not move the Host.`,
    ];
  const argument = hostArgs.findIndex((item) => item !== supervisor && item.includes(oldLink));
  const variable = Object.entries(facts.host.EnvironmentVariables ?? {}).find(
    ([name, value]) =>
      ![MANAGED_LINK, MANAGED_ROOT].includes(name) && String(value).includes(oldLink),
  );
  if (argument >= 0 || variable)
    return [
      `the Host service file ${files.host} also names the old release link ${oldLink} in ${argument >= 0 ? `argument ${argument + 1}` : `the variable ${variable[0]}`}, which the installer does not know how to move.`,
    ];
  const coordinatorArgs = facts.coordinator.ProgramArguments;
  const entrypoint = path.join(paths.coordinatorReleaseLink, COORDINATOR_ENTRYPOINT);
  if (!coordinatorArgs.includes(entrypoint))
    return [
      `the coordinator service file ${files.coordinator} starts ${describeArguments(coordinatorArgs)}, which does not name ${entrypoint}, so moving the release link would not move the coordinator.`,
    ];
  // A coordinator updated through a reviewed plan runs a configuration pinned in the plan's folder.
  if (!coordinatorArgs.includes(paths.coordinatorConfig))
    return [
      `the coordinator service file ${files.coordinator} starts ${describeArguments(coordinatorArgs)}, which does not read ${paths.coordinatorConfig}, the configuration the installer would convert. A coordinator updated through a reviewed plan runs a copy of its configuration that the plan pinned, and the installer never rewrites a pinned file.`,
      "This installation keeps upgrading from Settings, Installation, in the Vorteo interface; nothing is lost by staying there. To convert it, a reviewed coordinator plan must first return the coordinator to the configuration file above; report this message to arrange that.",
    ];
  return null;
}

/**
 * Where release seals are on. The variable only makes the coordinator seal the releases its
 * Host source updates prepare and check a sealed tree by its metadata first
 * (coordinator-bootstrap-release-seal.ts releaseSealsEnabled); nothing refuses to start a
 * release without a seal, and the configuration's `releaseSeals` is a record of the launcher,
 * not read at startup. The installer's releases carry no seals, so the conversion turns them
 * off in all three places. Sealed releases stay immutable on disk and are not touched.
 */
function sealsOn({ config, host, coordinator }) {
  return {
    host: RELEASE_SEALS in (host.EnvironmentVariables ?? {}),
    coordinator: RELEASE_SEALS in (coordinator.EnvironmentVariables ?? {}),
    configuration: Boolean(config.releaseSeals),
  };
}

/** The managed release selection goes only when both variables name the configured paths. */
function managedLauncherRefusal({ files, host, oldLink, updates }) {
  const environment = host.EnvironmentVariables ?? {};
  const expected = { [MANAGED_LINK]: oldLink, [MANAGED_ROOT]: updates.releaseRoot };
  const set = Object.keys(expected).filter((name) => name in environment);
  if (!set.length) return null;
  const wrong = Object.entries(expected).find(([name, value]) => environment[name] !== value);
  return wrong
    ? [
        `${files.host} sets ${wrong[0]} to ${environment[wrong[0]]}, not ${wrong[1]} as the coordinator configuration names it.`,
      ]
    : null;
}

/**
 * The installation client file the converted Host launcher must name, when the launcher does
 * not name one yet. Only the standard file, and only when its token is the one the coordinator
 * accepts from Host agents, is added; anything else is refused.
 */
function clientConfigRefusal(facts) {
  const { plan, config, files, host } = facts;
  if (CLIENT_CONFIG in (host.EnvironmentVariables ?? {})) return null;
  const file = hostClientFile(plan);
  const token = readJson(file)?.token;
  if (typeof token !== "string" || sha256(token) !== config.hostAgentTokenHash)
    return [
      `${files.host} does not set ${CLIENT_CONFIG}, and ${file} is not this installation's Host client (its token is not the one hostAgentTokenHash in ${plan.paths.coordinatorConfig} accepts). Without that variable the converted Host renames its processes, and the coordinator could not verify it after later upgrades.`,
    ];
  facts.clientConfig = file;
  return null;
}

/**
 * The legacy session host job points at the pre-conversion Host release link (`current`).
 * The conversion removes it while the Host is stopped, with the durable sessions setting that
 * would make Host workers wait for it; the owner can install the new session host job targeting
 * `releases/host-current` in Installation controls afterwards. Refused only when the job is
 * loaded without its file, which leaves nothing to keep for a rollback.
 */
async function sessionHostRefusal(facts) {
  const { config, manager, host, paths } = facts;
  const label = `local.vorteo.${config.public?.installationId}.session-host`;
  const file = manager.file(label);
  const home = (host.EnvironmentVariables ?? {}).PASEO_HOME ?? paths.hostHome;
  const setting = path.join(home, "durable-sessions.json");
  if (existsSync(setting)) facts.durableSetting = setting;
  // Its socket, lock and session records. Left behind, a lock whose process ID was reused
  // reads as a live host, and Host workers would wait for sessions that host never had.
  const state = path.join(home, "session-host");
  if (existsSync(state)) facts.sessionHostState = state;
  const loaded = await manager.isRegistered(label);
  // Whether it was loaded is recorded, so a rollback leaves a job the owner had stopped alone.
  if (existsSync(file)) facts.sessionHost = { label, file, loaded };
  else if (loaded)
    return [`the session host job ${label} is loaded, but its file ${file} is missing.`];
  return null;
}

/**
 * The native preview broker's pins (docker/tailscale/install-native-https-broker.py) hold paths
 * its own deployment workflow reviewed. One that names the old Host link would keep running
 * the release that link still selects, and the installer does not rewrite reviewed pins.
 */
function previewBrokerRefusal({ paths, config, oldLink }) {
  const key = ["previewBroker", "previewBrokerDeployment"].find((name) =>
    JSON.stringify(config[name] ?? null).includes(oldLink),
  );
  return key
    ? [
        `${key} in ${paths.coordinatorConfig} names the old Host release link ${oldLink}, and the installer does not rewrite the preview broker's reviewed pins.`,
      ]
    : null;
}

/** A Host source update still in the restart queue could never install afterwards. */
function pendingUpdateRefusal({ paths }) {
  const file = path.join(paths.coordinatorState, "restart-jobs.json");
  if (!existsSync(file)) return null;
  const jobs = readJson(file);
  if (!Array.isArray(jobs)) return [`the restart queue in ${file} cannot be read.`];
  const open = (job) => ["pending", "approved", "running"].includes(job?.status);
  // Only a coordinator with Host source updates can carry one out; afterwards it would stay
  // in the queue with nothing to run it.
  const sessionHost = jobs.find((job) => open(job) && job.target === "session-host");
  if (sessionHost)
    return [
      `a session host request (${sessionHost.id}) is ${sessionHost.status}.`,
      "Let it finish, or reject or cancel it in Installation controls, then rerun the installer.",
    ];
  const update = jobs.find((job) => open(job) && job.target === "host" && job.update);
  return update
    ? [
        `a Host source update (request ${update.id}) is ${update.status}.`,
        "Let it finish, or end it with `vorteo cancel-upgrade` or in Installation controls, then rerun the installer.",
      ]
    : null;
}

/**
 * A maintenance enrollment whose first Host replacement has not finished, or finished with a
 * continuation still recorded. The coordinator checks it before every pass of its restart
 * queue (maintenance/host-supervisor-activation.ts reconcileInitialHostActivation) against a
 * Host that selects managed releases, and a check that cannot be settled stops the queue.
 */
function enrollmentRefusal({ paths }) {
  const file = path.join(paths.coordinatorState, "maintenance-enrollment.json");
  if (!existsSync(file)) return null;
  const state = readJson(file);
  if (!state || typeof state !== "object")
    return [`the maintenance enrollment in ${file} cannot be read.`];
  if (state.status === "absent") return null;
  const steps = state.grant?.manifest?.steps;
  const progress = state.activation?.steps;
  if (!Array.isArray(steps) || !Array.isArray(progress))
    return [`the maintenance enrollment in ${file} cannot be read.`];
  const open = steps
    .filter((step) => step?.target === "host" && step.operation === "replacement")
    .find(
      (step) =>
        progress.find((entry) => entry?.id === step.id)?.status !== "succeeded" ||
        (state.activation.hostContinuations ?? []).some((entry) => entry?.stepId === step.id),
    );
  return open
    ? [
        `the maintenance enrollment in ${file} has a Host replacement (step ${open.id}) that is not settled.`,
      ]
    : null;
}

/**
 * Null for an installation without Host source updates. Otherwise what its conversion will
 * change, or `refusal` with the reason and fix when anything it depends on is not as expected.
 * Reads files and asks plutil and launchctl only; changes nothing.
 * @param {{plan: object, manager: object, context: object}} input the installer's own plan of
 *   the installation, its service manager and the context that runs commands
 */
export async function inspectSourceUpdateConversion({ plan, manager, context }) {
  const { paths } = plan;
  const config = readJson(paths.coordinatorConfig);
  const updates = config?.sourceUpdates;
  if (!updates) return null;
  const oldLink = updates.currentReleaseLink;
  const newLink = path.join(path.dirname(paths.coordinatorReleaseLink), "host-current");
  const facts = { plan, paths, config, updates, oldLink, newLink, manager };
  // Every check that can run does, so one inspection names everything in the way.
  const found = [linkRefusal(facts)];
  // A systemd unit quotes and continues its command line in ways this does not parse.
  if (manager.kind !== "launchd")
    found.push([
      "its services are not launchd agents, the only definitions the installer converts. Nothing is wrong with the installation.",
      "Keep upgrading it from Settings, Installation, in the Vorteo interface, which installs every release there. The installer cannot upgrade this installation yet.",
    ]);
  else found.push(...(await launchdRefusals(context, facts)));
  found.push(previewBrokerRefusal(facts), pendingUpdateRefusal(facts), enrollmentRefusal(facts));
  const refusals = found.filter(Boolean).map(([reason, fix]) => ({
    reason: `This installation uses Host source updates and cannot be converted to the standard layout: ${reason}`,
    fix: fix ?? REPORT,
  }));
  if (refusals.length) return { refusal: refusals[0], refusals };
  const seals = sealsOn(facts);
  return {
    oldLink,
    newLink,
    webDirectory: updates.webDirectory,
    releaseRoot: updates.releaseRoot,
    hostServiceFile: facts.files.host,
    coordinatorServiceFile: facts.files.coordinator,
    managedLauncher: MANAGED_LINK in (facts.host.EnvironmentVariables ?? {}),
    ...(seals.host || seals.coordinator || seals.configuration ? { seals } : {}),
    ...(facts.sessionHost ? { sessionHost: facts.sessionHost } : {}),
    ...(facts.durableSetting ? { durableSetting: facts.durableSetting } : {}),
    ...(facts.sessionHostState ? { sessionHostState: facts.sessionHostState } : {}),
    ...(facts.clientConfig ? { clientConfig: facts.clientConfig } : {}),
    backups: path.join(paths.state, "conversion"),
  };
}

/** The checks that read the launchd definitions; those that need them stop at an unreadable one. */
async function launchdRefusals(context, facts) {
  const { manager, plan } = facts;
  facts.files = {
    host: manager.file(plan.services.host),
    coordinator: manager.file(plan.services.coordinator),
  };
  const unreadable = await serviceRefusal(context, facts);
  if (!facts.host || !facts.coordinator) return [unreadable];
  const found = [unreadable, managedLauncherRefusal(facts), clientConfigRefusal(facts)];
  for (const role of ["host", "coordinator"])
    found.push(
      await loadedJobRefusal(context, {
        service: manager.service(plan.services[role]),
        file: facts.files[role],
        definition: facts[role],
      }),
    );
  found.push(await sessionHostRefusal(facts));
  return found;
}

/**
 * Everything the conversion reads, as lines for `plan --upgrade --inspect`: nothing is judged
 * or changed here, and no secret is printed. Environment variables are listed by name; only
 * the path variables this conversion acts on show their values.
 */
export async function describeConversionInputs({ plan, manager, context }) {
  const config = readJson(plan.paths.coordinatorConfig);
  const lines = [];
  const say = (name, value) => lines.push(`${name}: ${value ?? "(none)"}`);
  const input = { plan, manager, context, config, say };
  describeConfiguration(input);
  await describeServices(input);
  await describeQueues(input);
  return lines;
}

function describeLink(file) {
  if (!file) return "(none)";
  try {
    const target = lstatSync(file).isSymbolicLink() ? readlinkSync(file) : "not a symlink";
    return `${file} -> ${target}`;
  } catch {
    return `${file} (missing)`;
  }
}

const presence = (value) => (value ? "present" : "absent");

function describeConfiguration({ plan, config, say }) {
  const { paths } = plan;
  const settings = config ?? {};
  const updates = settings.sourceUpdates ?? {};
  const deployment = settings.deployment ?? {};
  const host = settings.host ?? {};
  say("coordinator configuration", `${paths.coordinatorConfig}${config ? "" : " (unreadable)"}`);
  say("sourceUpdates", presence(settings.sourceUpdates));
  for (const key of ["currentReleaseLink", "releaseRoot", "webDirectory", "toolingDirectory"])
    say(`sourceUpdates.${key}`, updates[key]);
  say("sourceUpdates.currentReleaseLink selects", describeLink(updates.currentReleaseLink));
  say("deployment.hostReleaseLink", describeLink(deployment.hostReleaseLink));
  say(
    "deployment.coordinator.releaseLink",
    describeLink((deployment.coordinator ?? {}).releaseLink),
  );
  say("installer journal hostReleaseLink", describeLink(paths.hostReleaseLink));
  say("installer journal coordinatorReleaseLink", describeLink(paths.coordinatorReleaseLink));
  say(
    "standard Host link",
    describeLink(path.join(path.dirname(paths.coordinatorReleaseLink), "host-current")),
  );
  say("webDistDir", settings.webDistDir);
  say("host.startupValidation.entrypoint", (host.startupValidation ?? {}).entrypoint);
  say("host.launcherUpdate", presence(host.launcherUpdate));
  say("releaseSeals in configuration", settings.releaseSeals ?? "absent");
  say("hostAgentTokenHash", presence(settings.hostAgentTokenHash));
  const client = readJson(hostClientFile(plan)) ?? {};
  let token = "missing or without a token";
  if (typeof client.token === "string")
    token = `token ${sha256(client.token) === settings.hostAgentTokenHash ? "matches" : "does not match"} hostAgentTokenHash`;
  say(`Host client ${hostClientFile(plan)}`, token);
}

async function describeServices({ plan, manager, context, say }) {
  const { services } = plan;
  const environment = describeEnvironment;
  say("service manager", manager.kind);
  for (const role of manager.file ? ["host", "coordinator"] : []) {
    const file = manager.file(services[role]);
    const definition = manager.kind === "launchd" ? await plistJson(context, file) : null;
    say(`${role} service file`, `${file}${definition ? "" : " (not read as a launchd agent)"}`);
    if (!definition) continue;
    say(`${role} ProgramArguments`, describeArguments(definition.ProgramArguments));
    say(`${role} EnvironmentVariables`, environment(definition.EnvironmentVariables));
    const service = manager.service(services[role]);
    const loaded = await loadedJob(context, service);
    if (!loaded || loaded.unreadable) {
      say(
        `${role} loaded job ${service}`,
        loaded ? "launchctl print not understood" : "not loaded",
      );
      continue;
    }
    say(`${role} loaded job file`, loaded.file);
    say(`${role} loaded job arguments`, describeArguments(loaded.arguments));
    say(`${role} loaded job environment`, environment(loaded.environment));
    const differs = await loadedJobRefusal(context, { service, file, definition });
    say(`${role} loaded job matches its file`, differs ? `no: ${differs[0]}` : "yes");
  }
}

async function describeQueues({ plan, manager, config, say }) {
  const { paths } = plan;
  const sessionHost = `local.vorteo.${config?.public?.installationId}.session-host`;
  say(
    `session host job ${sessionHost}`,
    manager.file &&
      ((await manager.isRegistered(sessionHost)) || existsSync(manager.file(sessionHost)))
      ? "installed"
      : "not installed",
  );
  const jobs = readJson(path.join(paths.coordinatorState, "restart-jobs.json"));
  say(
    "restart queue",
    Array.isArray(jobs)
      ? jobs
          .filter((job) => ["pending", "approved", "running"].includes(job?.status))
          .map((job) => `${job.target} ${job.status}${job.update ? " (source update)" : ""}`)
          .join(", ") || "nothing pending, approved or running"
      : "no readable restart-jobs.json",
  );
  const enrollment = readJson(path.join(paths.coordinatorState, "maintenance-enrollment.json"));
  say(
    "maintenance enrollment",
    enrollment
      ? `status ${enrollment.status}; Host replacement steps ${JSON.stringify(
          (enrollment.grant?.manifest?.steps ?? [])
            .filter((step) => step?.target === "host" && step.operation === "replacement")
            .map(
              (step) =>
                enrollment.activation?.steps?.find((entry) => entry?.id === step.id)?.status ??
                "unknown",
            ),
        )}; continuations ${(enrollment.activation?.hostContinuations ?? []).length}`
      : "none",
  );
  for (const key of ["previewBroker", "previewBrokerDeployment"])
    say(
      `${key} names the old Host link`,
      config?.sourceUpdates &&
        JSON.stringify(config[key] ?? null).includes(config.sourceUpdates.currentReleaseLink)
        ? "yes"
        : "no",
    );
}

/**
 * Writes the converted Host launcher to `target`, a copy of `source` that plutil edits, and
 * returns its bytes. The supervisor starts through the standard link, the managed release
 * selection goes, and the installation client is named when the plan found it missing.
 * Throws unless plutil then reads back exactly the definition expected, so an edit plutil
 * applies another way never reaches the service file.
 */
export async function writeConvertedHostService(context, facts, { source, target }) {
  const before = await plistJson(context, source);
  if (!before) throw new Error(`${source} can no longer be read as a launchd agent`);
  const environment = { ...before.EnvironmentVariables };
  for (const name of [MANAGED_LINK, MANAGED_ROOT, RELEASE_SEALS]) delete environment[name];
  if (facts.clientConfig) environment[CLIENT_CONFIG] = facts.clientConfig;
  const expected = {
    ...before,
    ProgramArguments: before.ProgramArguments.map((item) =>
      item === path.join(facts.oldLink, SUPERVISOR_ENTRYPOINT)
        ? path.join(facts.newLink, SUPERVISOR_ENTRYPOINT)
        : item,
    ),
    ...(before.EnvironmentVariables || facts.clientConfig
      ? { EnvironmentVariables: environment }
      : {}),
  };
  return writeDefinition(context, { source, target, expected });
}

/** The coordinator launcher without the release seals variable, written like the Host's. */
export async function writeUnsealedService(context, { source, target }) {
  const before = await plistJson(context, source);
  if (!before) throw new Error(`${source} can no longer be read as a launchd agent`);
  const { [RELEASE_SEALS]: _seals, ...environment } = before.EnvironmentVariables ?? {};
  return writeDefinition(context, {
    source,
    target,
    expected: { ...before, EnvironmentVariables: environment },
  });
}

/** Copies `source` to `target`, has plutil set what differs, and reads the result back. */
async function writeDefinition(context, { source, target, expected }) {
  copyFileSync(source, target);
  // The whole array: with an index, plutil -replace inserts beside the element instead.
  await context.run(PLUTIL, [
    "-replace",
    "ProgramArguments",
    "-json",
    JSON.stringify(expected.ProgramArguments),
    target,
  ]);
  if (expected.EnvironmentVariables)
    await context.run(PLUTIL, [
      "-replace",
      "EnvironmentVariables",
      "-json",
      JSON.stringify(expected.EnvironmentVariables),
      target,
    ]);
  const after = await plistJson(context, target);
  if (!isDeepStrictEqual(after, expected))
    throw new Error(`plutil did not write the expected launcher to ${target}`);
  return readFileSync(target);
}

/**
 * The coordinator configuration of the standard layout, from one with Host source updates:
 * - `sourceUpdates` goes, which makes the installer engine the Host's upgrade path
 *   (release-upgrade-runtime.ts directHostUpgrades);
 * - `deployment.hostReleaseLink` and `host.startupValidation.entrypoint` name the standard
 *   link, beside the releases the installer builds, where source upgrade rollback, Lab
 *   releases and the live checkout look for them;
 * - `webDistDir` names the interface inside the coordinator's release, through its link, as a
 *   new installation's does (coordinator-config.mjs);
 * - `host.launcherUpdate` goes: it names a launcher that selects managed releases, and applies
 *   only with Host source updates (daemon.ts hostLauncherTarget).
 */
export function convertedCoordinatorConfig(config, { newLink, coordinatorReleaseLink }) {
  const { sourceUpdates: _sourceUpdates, releaseSeals: _releaseSeals, ...rest } = config;
  const { launcherUpdate: _launcherUpdate, ...host } = config.host ?? {};
  return {
    ...rest,
    host: {
      ...host,
      ...(host.startupValidation
        ? {
            startupValidation: {
              ...host.startupValidation,
              entrypoint: path.join(newLink, SUPERVISOR_ENTRYPOINT),
            },
          }
        : {}),
    },
    deployment: { ...config.deployment, hostReleaseLink: newLink },
    webDistDir: path.join(coordinatorReleaseLink, WEB_DIST),
  };
}

/**
 * `current`, a converted configuration something saved again since, with exactly the fields
 * convertedCoordinatorConfig changed put back from `original`. Every other change stays.
 */
export function revertedCoordinatorConfig(current, original) {
  const { launcherUpdate: _dropped, ...host } = current.host ?? {};
  return {
    ...current,
    sourceUpdates: original.sourceUpdates,
    ...(original.releaseSeals ? { releaseSeals: original.releaseSeals } : {}),
    host: {
      ...host,
      ...(original.host?.startupValidation
        ? {
            startupValidation: {
              ...host.startupValidation,
              entrypoint: original.host.startupValidation.entrypoint,
            },
          }
        : {}),
      ...(original.host?.launcherUpdate ? { launcherUpdate: original.host.launcherUpdate } : {}),
    },
    deployment: { ...current.deployment, hostReleaseLink: original.deployment.hostReleaseLink },
    webDistDir: original.webDistDir,
  };
}
