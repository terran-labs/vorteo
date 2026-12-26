#!/usr/bin/env node
// End-to-end install checks for the release workflow. Each command runs on a
// throwaway CI runner against a real installation made by install.sh.
//
//   install <default|host-only|wrap>
//                                   run install.sh as `curl | bash` would, record new services
//   install-release <tag> <scenario>
//                                   install a published release with its own install.sh asset
//   upgrade                         rerun this checkout's install.sh --yes over that installation
//   assert-upgraded                 it runs this checkout, kept its data and offers in-app updates
//   wait-ready <scenario>           poll `status --json` until the expected environments are ready
//   assert-access <scenario>        welcome page, owner-access metadata and owner sign-in on localhost
//   assert-gate                     Dev isolation and gate audit log (Linux, Dev container scenarios)
//   assert-shared-projects          Host and Dev can create and edit shared project files
//   assert-identity                 Dev kept the legacy deployment's server-id
//   assert-no-docker                the Host-only install never invoked Docker
//   reshape-source-updates          reshape a Host-only install into the Host source updates layout
//   convert-failure <host|coordinator>
//                                   upgrade with that service kept from starting; all is restored
//   convert-kill <host|coordinator> kill -9 the upgrade inside that switch, then one rerun converts
//   assert-converted                standard link and launcher, no sourceUpdates, interface loads
//   second-upgrade                  a further upgrade switches Host and coordinator directly
//   uninstall                       `vorteo uninstall` removes the services it added
//   diagnose                        print status and service state after a failure
//
// Secrets: the owner password is read from its file, masked in GitHub logs and
// never printed. Diagnostics print status and service state, not credentials.
import { randomUUID } from "node:crypto";
import { execFile, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { isMainModule } from "../../is-main-module.mjs";

const execute = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "../../..");
const stateDir = process.env.VORTEO_E2E_STATE ?? path.join(os.tmpdir(), "vorteo-e2e");

// Everything this file assumes about the installer, built in parallel by the
// installer workstreams. Adjust here when their interface settles.
export const CONTRACT = {
  home: path.join(os.homedir(), "vorteo"),
  passwordFile: path.join(os.homedir(), "vorteo", "host", "owner-password"),
  vorteoCommand: path.join(os.homedir(), ".local", "bin", "vorteo"),
  projectsFolder: path.join(os.homedir(), "dev"),
  // The tagged installers up to 26.12.1301 default to Dev. Exercise their original calls.
  installArgs: {
    full: ["--yes", "--remote=local"],
    "host-only": ["--yes", "--no-dev-container", "--remote=local"],
    // Neither names Dev: a new installation must leave it out on its own, and a wrap must
    // discover the legacy deployment.
    default: ["--yes", "--remote=local"],
    wrap: ["--yes", "--remote=local"],
  },
  uninstallArgs: ["uninstall", "--yes"],
  installEnv: ({ devImage, legacyDeployment, serviceFallback }) => ({
    // Install this checkout instead of downloading the latest release: the
    // commit under test has no release yet.
    VORTEO_INSTALL_SOURCE: repoRoot,
    // Prebuilt from the same commit with cached layers; the installer may build it itself.
    ...(devImage ? { VORTEO_DEV_IMAGE: devImage } : {}),
    // A hint only; the installer finds legacy deployments by their markers.
    ...(legacyDeployment ? { VORTEO_LEGACY_DEPLOYMENT: legacyDeployment } : {}),
    // Used only when the runner has no user systemd; see linux-user-systemd.sh.
    ...(serviceFallback ? { VORTEO_SERVICE_MANAGER: "process" } : {}),
  }),
  // `status --json` readers, tolerant of a list or a map of environments.
  environments(status) {
    const raw = status.environments ?? [];
    const list = Array.isArray(raw)
      ? raw
      : Object.entries(raw).map(([kind, value]) => Object.assign({ kind }, value));
    return list.map((environment) => ({
      kind: environment.kind === "dev" ? "container" : environment.kind,
      ready: environment.ready === true || environment.status === "ready",
      serverId: environment.serverId,
      container: environment.container ?? environment.containerName,
    }));
  },
  localUrl: (status) =>
    process.env.VORTEO_E2E_URL ??
    status.access?.local ??
    status.localUrl ??
    status.coordinator?.localUrl,
  gateLog: (status) => status.gate?.log ?? status.gate?.logFile,
};

const EXPECTED_KINDS = {
  full: ["container", "host"],
  "host-only": ["host"],
  wrap: ["container", "host"],
};

const isLinux = process.platform === "linux";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (options.check !== false && result.status !== 0) {
    const detail = options.quiet ? "" : `\n${result.stdout ?? ""}${result.stderr ?? ""}`;
    throw new Error(`${command} ${args.join(" ")} exited ${result.status}${detail}`);
  }
  return result;
}

function fail(message) {
  throw new Error(message);
}

function saveState(name, value) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(stateDir, name), JSON.stringify(value, null, 2));
}

function loadState(name) {
  return JSON.parse(readFileSync(path.join(stateDir, name), "utf8"));
}

function step(message) {
  console.log(`- ${message}`);
}

// Services ------------------------------------------------------------------

function serviceNames() {
  if (process.platform === "darwin") {
    const labels = run("launchctl", ["list"])
      .stdout.split("\n")
      .slice(1)
      .map((line) => line.split("\t")[2])
      .filter(Boolean);
    return [...new Set(labels)].filter((name) => name.startsWith("local.vorteo."));
  }
  if (process.env.VORTEO_E2E_SERVICE_FALLBACK === "1") return [];
  return run("systemctl", ["--user", "list-units", "--all", "--plain", "--no-legend"])
    .stdout.split("\n")
    .map((line) => line.trim().split(/\s+/)[0])
    .filter((name) => name.startsWith("local.vorteo."));
}

// Install -------------------------------------------------------------------

export function publishedInstallArgs(scenario) {
  return CONTRACT.installArgs[scenario] ?? fail(`Unknown scenario ${scenario}`);
}

export function currentInstallArgs(scenario) {
  if (scenario === "full") fail("New installations have no Dev; upgrade or wrap one that does.");
  return publishedInstallArgs(scenario);
}

function install(scenario) {
  const args = currentInstallArgs(scenario);
  mkdirSync(CONTRACT.projectsFolder, { recursive: true });
  const before = serviceNames();
  const env = {
    ...process.env,
    ...CONTRACT.installEnv({
      devImage: process.env.VORTEO_E2E_DEV_IMAGE,
      legacyDeployment: process.env.VORTEO_E2E_LEGACY_DEPLOYMENT,
      serviceFallback: process.env.VORTEO_E2E_SERVICE_FALLBACK === "1",
    }),
  };
  step(`install.sh ${args.join(" ")} (piped to bash, no terminal)`);
  // The published command is `curl -fsSL <address> | bash`; feed the same script on stdin.
  const script = readFileSync(path.join(repoRoot, "install.sh"));
  run("bash", ["-s", "--", ...args], {
    input: script,
    env,
    stdio: ["pipe", "inherit", "inherit"],
  });
  const added = serviceNames().filter((name) => !before.includes(name));
  if (process.env.VORTEO_E2E_SERVICE_FALLBACK === "1") {
    step("user systemd unavailable: process fallback, service registration not asserted");
  } else if (added.length === 0) {
    fail("install.sh finished but registered no launchd agent or systemd user service.");
  } else {
    step(`registered services: ${added.join(", ")}`);
  }
  saveState("services.json", added);
}

// Upgrade -------------------------------------------------------------------

const INSTALL_ASSET = (tag) =>
  `https://github.com/terran-labs/vorteo/releases/download/${tag}/install.sh`;

/** Installs `tag` exactly as a user did at the time: its own install.sh, pinned to itself. */
function installRelease(tag, scenario) {
  const args = publishedInstallArgs(scenario);
  mkdirSync(CONTRACT.projectsFolder, { recursive: true });
  // A checkout of the tag installs through that release's own install.sh and engine without
  // GitHub's API, whose unauthenticated limit shared CI runners exhaust.
  const checkout = process.env.VORTEO_E2E_OLD_SOURCE;
  const script = checkout
    ? readFileSync(path.join(checkout, "install.sh"), "utf8")
    : run("curl", ["-fsSL", "--retry", "3", INSTALL_ASSET(tag)]).stdout;
  const env = {
    ...process.env,
    VORTEO_VERSION: tag,
    ...(checkout ? { VORTEO_INSTALL_SOURCE: checkout } : {}),
    ...(process.env.VORTEO_E2E_OLD_DEV_IMAGE
      ? { VORTEO_DEV_IMAGE: process.env.VORTEO_E2E_OLD_DEV_IMAGE }
      : {}),
    ...(process.env.VORTEO_E2E_SERVICE_FALLBACK === "1"
      ? { VORTEO_SERVICE_MANAGER: "process" }
      : {}),
  };
  if (!checkout) delete env.VORTEO_INSTALL_SOURCE;
  step(`install.sh from ${tag} ${args.join(" ")}`);
  run("bash", ["-s", "--", ...args], { input: script, env, stdio: ["pipe", "inherit", "inherit"] });
  saveState("old-release.json", { tag, journal: readFileSync(installJournal(), "utf8") });
}

const installJournal = () => path.join(CONTRACT.home, "state", "install.json");

/** Reruns this checkout's installer with --yes, which upgrades in place. */
function upgrade() {
  const env = {
    ...process.env,
    VORTEO_INSTALL_SOURCE: repoRoot,
    ...(process.env.VORTEO_E2E_SERVICE_FALLBACK === "1"
      ? { VORTEO_SERVICE_MANAGER: "process" }
      : {}),
  };
  step("install.sh --yes over the existing installation");
  const result = run("bash", ["-s", "--", "--yes", "--no-open"], {
    input: readFileSync(path.join(repoRoot, "install.sh")),
    env,
    check: false,
  });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.status !== 0) fail(`The upgrade exited ${result.status}.`);
  const upgraded = /^VORTEO_STATUS upgraded (\S+) (\S+)$/m.exec(result.stdout);
  if (!upgraded) fail("The installer did not report an upgrade.");
  step(`upgraded from ${upgraded[1]} to ${upgraded[2]}`);
  saveState("upgrade.json", { from: upgraded[1], to: upgraded[2] });
}

async function assertUpgraded() {
  const old = loadState("old-release.json");
  const before = JSON.parse(old.journal);
  const after = JSON.parse(readFileSync(installJournal(), "utf8"));
  if (after.installationId !== before.installationId)
    fail(`The installation ID changed from ${before.installationId} to ${after.installationId}.`);
  if (!existsSync(before.plan.paths.release))
    fail(`The previous release ${before.plan.paths.release} was removed.`);
  const head = run("git", ["-C", repoRoot, "rev-parse", "HEAD"]).stdout.trim();
  const plan = JSON.parse(
    run(process.execPath, [
      path.join(repoRoot, "scripts/installer/main.mjs"),
      "plan",
      "--upgrade",
      "--root",
      CONTRACT.home,
      "--source",
      repoRoot,
      "--revision",
      head,
      "--json",
    ]).stdout,
  );
  if (plan.comparison !== "same") fail(`After the upgrade the comparison is ${plan.comparison}.`);
  step(
    `installation ${after.installationId} kept; it runs ${plan.installed.version} (${head.slice(0, 12)})`,
  );
  const snapshots = path.join(CONTRACT.home, "state", "snapshots");
  if (!existsSync(snapshots) || readdirSync(snapshots).length === 0) fail("No snapshot was taken.");
  if (process.env.VORTEO_E2E_SERVICE_FALLBACK === "1") {
    step("process-managed services: in-app updates are unavailable by design, not asserted");
    return;
  }
  const client = JSON.parse(
    readFileSync(path.join(before.plan.paths.host, "host-agent.json"), "utf8"),
  );
  const response = await httpRequest(
    `http://127.0.0.1:${before.plan.ports.coordinator}/api/installation/update-status`,
    { headers: { authorization: `Bearer ${client.token}` } },
  );
  if (response.status !== 200 || !JSON.parse(response.body).policy)
    fail(`update-status answered ${response.status}: ${response.body.slice(0, 300)}`);
  step("the coordinator offers in-app updates");
}

// Status --------------------------------------------------------------------

function readStatus() {
  if (!existsSync(CONTRACT.vorteoCommand)) fail(`${CONTRACT.vorteoCommand} is missing.`);
  const result = run(CONTRACT.vorteoCommand, ["status", "--json"], {
    check: false,
  });
  if (result.status !== 0) return { error: result.stderr.trim() || `exit ${result.status}` };
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { error: "status --json printed invalid JSON" };
  }
}

export function readiness(scenario, status) {
  const expected = EXPECTED_KINDS[scenario] ?? fail(`Unknown scenario ${scenario}`);
  const environments = CONTRACT.environments(status);
  const kinds = environments.map((environment) => environment.kind).sort();
  const missing = expected.filter(
    (kind) => !environments.some((environment) => environment.kind === kind && environment.ready),
  );
  const extra = kinds.filter((kind) => !expected.includes(kind));
  return { environments, missing, extra };
}

async function waitReady(scenario) {
  const deadline = Date.now() + Number(process.env.VORTEO_E2E_READY_SECONDS ?? 600) * 1000;
  let last;
  while (Date.now() < deadline) {
    const status = readStatus();
    last = status.error ? { error: status.error } : readiness(scenario, status);
    if (!status.error && last.missing.length === 0) {
      if (last.extra.length) fail(`Unexpected environments for ${scenario}: ${last.extra}`);
      step(`ready: ${last.environments.map((environment) => environment.kind).join(", ")}`);
      saveState("status.json", status);
      return status;
    }
    await sleep(5000);
  }
  fail(`Environments not ready in time: ${JSON.stringify(last)}`);
}

// Access --------------------------------------------------------------------

function httpRequest(url, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers, timeout: 15000 }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () =>
        resolve({
          status: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    request.on("timeout", () => request.destroy(new Error(`${url} timed out`)));
    request.on("error", reject);
    if (body) request.write(body);
    request.end();
  });
}

function ownerPassword() {
  const password = readFileSync(CONTRACT.passwordFile, "utf8").trim();
  if (!password) fail(`${CONTRACT.passwordFile} is empty.`);
  if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${password}`);
  return password;
}

export async function assertWelcome(origin) {
  const page = await httpRequest(`${origin}/`);
  if (page.status !== 200 || !/text\/html/.test(page.headers["content-type"] ?? "")) {
    fail(`GET ${origin}/ answered ${page.status} ${page.headers["content-type"]}`);
  }
  if (!page.body.includes('<div id="root">')) fail("The welcome page is not the Vorteo app shell.");
  const access = JSON.parse((await httpRequest(`${origin}/api/installation/owner-access`)).body);
  if (access.passwordFile !== CONTRACT.passwordFile) {
    fail(`The welcome page names ${access.passwordFile}, not ${CONTRACT.passwordFile}.`);
  }
  step(`welcome page served at ${origin} and names the owner password file`);
}

export async function assertSignIn(origin, scenario) {
  const unlock = (token) =>
    httpRequest(`${origin}/api/installation/owner/unlock`, {
      method: "POST",
      headers: { origin, authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    });
  const refused = await unlock("not-the-owner-password");
  if (refused.status !== 401) fail(`A wrong password answered ${refused.status}, not 401.`);
  const signedIn = await unlock(ownerPassword());
  if (signedIn.status !== 200) fail(`Owner sign-in answered ${signedIn.status}.`);
  const port = new URL(origin).port;
  const cookie = (signedIn.headers["set-cookie"] ?? [])
    .map((value) => value.split(";")[0])
    .find((value) => value.startsWith(`vorteo-owner-local-${port}=`));
  if (!cookie) fail("Owner sign-in set no local session cookie.");
  const kinds = JSON.parse(signedIn.body)
    .connections.map((connection) => connection.kind)
    .sort();
  if (JSON.stringify(kinds) !== JSON.stringify(EXPECTED_KINDS[scenario])) {
    fail(`Sign-in returned connections for ${kinds}, expected ${EXPECTED_KINDS[scenario]}.`);
  }
  const session = await httpRequest(`${origin}/api/installation/owner/session`, {
    method: "POST",
    headers: { origin, cookie },
  });
  if (JSON.parse(session.body).authenticated !== true) fail("The session cookie is not accepted.");
  step(`owner sign-in succeeded with the generated password (${kinds.join(", ")})`);
}

async function assertAccess(scenario) {
  const status = readStatus();
  const origin = CONTRACT.localUrl(status)?.replace(/\/$/, "");
  if (!origin) fail("status --json reports no local interface address.");
  const { hostname } = new URL(origin);
  if (!["localhost", "127.0.0.1"].includes(hostname)) fail(`${origin} is not a loopback address.`);
  await assertWelcome(origin);
  await assertSignIn(origin, scenario);
}

// Gate ----------------------------------------------------------------------

function docker(args, options) {
  return run("docker", args, options);
}

function devContainer(status) {
  const named = CONTRACT.environments(status).find((item) => item.kind === "container")?.container;
  if (named) return named;
  // Only the Dev image carries this label; the gate image carries sh.paseo.gate-contract.
  const names = docker([
    "ps",
    "--filter",
    "label=sh.paseo.container-contract",
    "--format",
    "{{.Names}}",
  ])
    .stdout.trim()
    .split("\n")
    .filter(Boolean);
  if (names.length !== 1) fail(`Expected one running Dev container, found: ${names.join(", ")}`);
  return names[0];
}

function gateways(container) {
  const bridge = docker([
    "network",
    "inspect",
    "bridge",
    "--format",
    "{{(index .IPAM.Config 0).Gateway}}",
  ]).stdout.trim();
  const networks = Object.keys(
    JSON.parse(
      docker(["inspect", container, "--format", "{{json .NetworkSettings.Networks}}"]).stdout,
    ),
  );
  const own = networks.flatMap((network) =>
    JSON.parse(
      docker(["network", "inspect", network, "--format", "{{json .IPAM.Config}}"]).stdout,
    ).map((config) => config.Gateway),
  );
  return { bridge, all: [...new Set([bridge, ...own].filter(Boolean))] };
}

// Runs inside Dev as the agent user. Prints the outcome of each direct TCP attempt.
export const PROBE = `
const net = require("node:net");
const targets = JSON.parse(process.argv[1]);
Promise.all(targets.map(([host, port]) => new Promise((done) => {
  const socket = net.connect({ host, port, timeout: 5000 });
  socket.on("connect", () => { socket.destroy(); done([host, "connected"]); });
  socket.on("timeout", () => { socket.destroy(); done([host, "timeout"]); });
  socket.on("error", (error) => done([host, error.code || error.message]));
}))).then((results) => console.log(JSON.stringify(results)));
`;

function inDev(container, script, check = false) {
  return docker(["exec", "--user", "paseo", container, "sh", "-c", script], { check });
}

function listenOnHost() {
  return new Promise((resolve) => {
    const server = http.createServer((_request, response) => response.end("host"));
    server.listen(0, "0.0.0.0", () => resolve(server));
  });
}

async function assertControl(image, gateway, port) {
  // Proves the gateway listener is reachable from an ordinary container, so a
  // failure from Dev means isolation rather than a dead listener.
  // Keep this event loop free to serve the control container's HTTP request.
  const control = await execute(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      "bridge",
      "--entrypoint",
      "curl",
      image,
      "-fsS",
      "-m",
      "10",
      `http://${gateway}:${port}/`,
    ],
    { encoding: "utf8" },
  );
  if (control.stdout.trim() !== "host") {
    fail(
      `Control container could not reach ${gateway}:${port}; the isolation probe is inconclusive.`,
    );
  }
}

function assertDirectRefused(container, targets) {
  const probe = docker(
    ["exec", "--user", "paseo", container, "node", "-e", PROBE, JSON.stringify(targets)],
    { check: true },
  );
  const results = JSON.parse(probe.stdout);
  const reached = results.filter(([, outcome]) => outcome === "connected");
  if (reached.length) fail(`Dev reached ${reached.map(([host]) => host).join(", ")} directly.`);
  step(`direct connections refused: ${results.map((result) => result.join(" ")).join(", ")}`);
}

function assertThroughGate(container, gateway, port) {
  const proxy = inDev(container, 'printf %s "${HTTPS_PROXY:-$https_proxy}"').stdout.trim();
  if (!proxy.startsWith("http://")) fail("Dev has no gate proxy in HTTPS_PROXY.");
  const direct = inDev(
    container,
    "curl --noproxy '*' -fsS -m 10 https://registry.npmjs.org/-/ping",
  );
  if (direct.status === 0) fail("Dev reached registry.npmjs.org without the gate.");
  const viaGate = inDev(
    container,
    "curl -fsS -m 60 -o /dev/null -w '%{http_code}' https://registry.npmjs.org/-/ping",
  );
  if (viaGate.status !== 0)
    fail(`Dev could not fetch the npm registry through the gate: ${viaGate.stderr}`);
  const refused = inDev(
    container,
    `curl -s -m 10 -o /dev/null -w '%{http_code}' -x "\${HTTP_PROXY:-$http_proxy}" http://${gateway}:${port}/`,
  );
  if (refused.stdout.trim() !== "403") {
    fail(`The gate answered ${refused.stdout.trim()} for the Docker host gateway, not 403.`);
  }
  step("npm registry reachable through the gate; the gate refuses the Docker host gateway");
}

// The gate writes its log as an unprivileged container user with mode 600.
function privileged(command, args) {
  return isLinux ? run("sudo", [command, ...args]) : run(command, args);
}

function gateLogEntries(status) {
  const listed = CONTRACT.gateLog(status);
  const files = listed
    ? [listed]
    : privileged("find", [
        CONTRACT.home,
        "-type",
        "f",
        "-path",
        "*gate*",
        "(",
        "-name",
        "*.log",
        "-o",
        "-name",
        "*.jsonl",
        ")",
      ])
        .stdout.trim()
        .split("\n")
        .filter(Boolean);
  if (!files.length) fail(`No gate log found under ${CONTRACT.home}.`);
  return files.flatMap((file) =>
    privileged("cat", [file])
      .stdout.split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line)),
  );
}

async function assertGateLog(status, gateway) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const entries = gateLogEntries(status);
    const allowed = entries.some(
      (entry) => entry.host === "registry.npmjs.org" && entry.decision === "allow",
    );
    const denied = entries.some((entry) => entry.host === gateway && entry.decision === "deny");
    if (allowed && denied) {
      step("gate log records the npm fetch (allow) and the gateway attempt (deny)");
      return;
    }
    await sleep(2000);
  }
  fail("The gate log does not record the npm fetch and the refused gateway request.");
}

async function assertGate() {
  if (!isLinux) fail("assert-gate runs on Linux runners only.");
  const status = readStatus();
  const container = devContainer(status);
  const image = docker(["inspect", container, "--format", "{{.Config.Image}}"]).stdout.trim();
  const server = await listenOnHost();
  try {
    const { port } = server.address();
    const { bridge, all } = gateways(container);
    await assertControl(image, bridge, port);
    assertDirectRefused(container, [
      ...all.map((gateway) => [gateway, port]),
      ["10.0.0.1", 443],
      ["10.255.255.254", 80],
    ]);
    assertThroughGate(container, bridge, port);
    await assertGateLog(status, bridge);
  } finally {
    server.close();
  }
}

function assertSharedProjects() {
  const container = devContainer(readStatus());
  const directory = path.join(CONTRACT.projectsFolder, `.install-write-check-${randomUUID()}`);
  mkdirSync(directory);
  const hostFile = path.join(directory, "host.txt");
  const devFile = path.join(directory, "dev.txt");
  try {
    writeFileSync(hostFile, "host");
    docker([
      "exec",
      "--user",
      "paseo",
      container,
      "node",
      "-e",
      "const fs=require('fs'); process.umask(0o077); fs.appendFileSync(process.argv[1],'+dev'); " +
        "fs.writeFileSync(process.argv[2],'dev');",
      hostFile,
      devFile,
    ]);
    if (readFileSync(hostFile, "utf8") !== "host+dev")
      fail("Dev could not edit the Host-created project file.");
    if (readFileSync(devFile, "utf8") !== "dev")
      fail("Host could not read the Dev-created project file.");
    writeFileSync(devFile, "dev+host");
    const result = docker(["exec", "--user", "paseo", container, "cat", devFile]).stdout;
    if (result !== "dev+host") fail("Host could not edit the Dev-created project file.");
    step("Host and Dev can create, read and edit each other's shared project files");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Legacy identity -----------------------------------------------------------

function assertIdentity() {
  const expected = readFileSync(path.join(stateDir, "legacy-server-id"), "utf8").trim();
  const status = readStatus();
  const dev = CONTRACT.environments(status).find((environment) => environment.kind === "container");
  if (!dev) fail("The installation has no Dev environment after wrapping.");
  if (dev.serverId !== expected) fail(`Dev is ${dev.serverId}, not the legacy ${expected}.`);
  const container = devContainer(status);
  const mounts = JSON.parse(docker(["inspect", container, "--format", "{{json .Mounts}}"]).stdout);
  const legacy = process.env.VORTEO_E2E_LEGACY_DEPLOYMENT;
  for (const [destination, source, content] of [
    ["/home/paseo", path.resolve(legacy, "data/home"), "legacy home preserved"],
    ["/workspace", path.resolve(legacy, "workspace"), "legacy workspace preserved"],
  ]) {
    const mount = mounts.find((entry) => entry.Destination === destination);
    if (mount?.Source !== source) fail(`${destination} is not the original legacy mount.`);
    const preserved = docker([
      "exec",
      "--user",
      "paseo",
      container,
      "cat",
      `${destination}/legacy-acceptance.txt`,
    ]).stdout;
    if (preserved !== content) fail(`${destination} lost its existing user file.`);
  }
  step(`Dev kept server-id ${expected}, both original mounts, and their user files`);
}

function assertNoDocker() {
  const log = process.env.VORTEO_E2E_DOCKER_LOG ?? fail("VORTEO_E2E_DOCKER_LOG is not set.");
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim() : "";
  if (calls) fail(`The Host-only install ran Docker:\n${calls}`);
  step("no Docker command ran during the Host-only install");
}

// Conversion from Host source updates -----------------------------------------
//
// These commands have not run yet: they were written with the conversion and wait for
// their first run on a disposable macOS runner (install-tests.yml, convert-macos).

const SUPERVISOR = "packages/server/dist/scripts/supervisor-entrypoint.js";
const WEB_UI = "packages/server/dist/server/web-ui";
const MANAGED = ["PASEO_MANAGED_RELEASE_LINK", "PASEO_MANAGED_RELEASE_ROOT"];
const conversionJournal = () => path.join(CONTRACT.home, "state", "conversion.json");
const readJsonFile = (file) => JSON.parse(readFileSync(file, "utf8"));
const launchdTarget = (label) => `gui/${process.getuid()}/${label}`;
const plistOf = (label) => path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
const plistJson = (file) => JSON.parse(run("plutil", ["-convert", "json", "-o", "-", file]).stdout);

async function reloadService(label) {
  run("launchctl", ["bootout", launchdTarget(label)], { check: false });
  for (let wait = 0; wait < 120; wait += 1) {
    if (run("launchctl", ["print", launchdTarget(label)], { check: false }).status !== 0) break;
    await sleep(250);
  }
  for (let attempt = 1; ; attempt += 1) {
    const result = run("launchctl", ["bootstrap", `gui/${process.getuid()}`, plistOf(label)], {
      check: false,
    });
    if (result.status === 0) return;
    if (attempt >= 10) fail(`launchctl bootstrap ${label} failed: ${result.stderr}`);
    await sleep(1000);
  }
}

/**
 * Reshapes the Host-only installation the old release's installer just made into the layout
 * adoption leaves an installation that kept Host source updates: the Host runs a release
 * inside a managed root, through that root's own link, with a launcher that sets both managed
 * variables; the interface is served from a folder outside any release; the standard
 * `host-current` link does not exist; and the coordinator configuration and the installer's
 * journal name the managed link.
 *
 * What this cannot reproduce: a real pre-installer installation is made by
 * scripts/install-execution-host.mjs from a hand-written plan and then adopted, and its web
 * folder carries a publication receipt and source binding from `configure-web-source`. Here
 * `sourceRepository` is the installer's checkout, `toolingDirectory` the release's scripts
 * and `webDirectory` a plain copy. The old coordinator must start on this configuration for
 * the case to mean anything, which `wait-ready` after this command checks; whether its Host
 * source updates would work is not, and the conversion never uses them.
 */
async function reshapeSourceUpdates() {
  const journal = readJsonFile(installJournal());
  const { paths, services } = journal.plan;
  const standardLink = paths.hostReleaseLink;
  const release = realpathSync(standardLink);
  const commit = path.basename(release);
  const root = path.join(paths.host, "managed-releases");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const managed = path.join(root, commit);
  // An APFS clone: the managed supervisor starts only a release that is inside its root.
  run("cp", ["-Rc", release, managed]);
  writeFileSync(
    path.join(managed, ".installation-source.json"),
    JSON.stringify({ sourceCommit: commit }),
  );
  const link = path.join(root, "current");
  symlinkSync(managed, link);
  const web = path.join(paths.host, "web");
  run("cp", ["-R", path.join(managed, WEB_UI), web]);
  rmSync(standardLink);

  const config = readJsonFile(paths.coordinatorConfig);
  config.sourceUpdates = {
    sourceRepository: paths.source,
    releaseRoot: root,
    currentReleaseLink: link,
    webDirectory: web,
    toolingDirectory: path.join(managed, "scripts"),
    integrationRef: "refs/heads/main",
  };
  config.deployment.hostReleaseLink = link;
  config.host.startupValidation.entrypoint = path.join(link, SUPERVISOR);
  config.webDistDir = web;
  writeFileSync(paths.coordinatorConfig, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  journal.plan.paths.hostReleaseLink = link;
  writeFileSync(installJournal(), JSON.stringify(journal, null, 2) + "\n", { mode: 0o600 });

  const hostPlist = plistOf(services.host);
  const definition = plistJson(hostPlist);
  const args = definition.ProgramArguments.map((item) =>
    item === path.join(standardLink, SUPERVISOR) ? path.join(link, SUPERVISOR) : item,
  );
  if (!args.includes(path.join(link, SUPERVISOR)))
    fail(`${hostPlist} does not start the supervisor through host-current.`);
  run("plutil", ["-replace", "ProgramArguments", "-json", JSON.stringify(args), hostPlist]);
  run("plutil", [
    "-replace",
    "EnvironmentVariables",
    "-json",
    JSON.stringify({
      ...definition.EnvironmentVariables,
      PASEO_MANAGED_RELEASE_LINK: link,
      PASEO_MANAGED_RELEASE_ROOT: root,
    }),
    hostPlist,
  ]);
  await reloadService(services.host);
  await reloadService(services.coordinator);
  saveState("legacy.json", {
    link,
    root,
    hostPlist,
    configFile: paths.coordinatorConfig,
    config: readFileSync(paths.coordinatorConfig, "utf8"),
    plist: readFileSync(hostPlist, "utf8"),
    services,
  });
  step(`reshaped to Host source updates: the Host runs ${managed} through ${link}`);
}

/** Starts this checkout's installer over the installation without waiting for it. */
function startUpgrade() {
  const child = spawn("bash", ["-s", "--", "--yes", "--no-open"], {
    env: { ...process.env, VORTEO_INSTALL_SOURCE: repoRoot },
    stdio: ["pipe", "inherit", "inherit"],
  });
  child.stdin.end(readFileSync(path.join(repoRoot, "install.sh")));
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  return { child, exited };
}

/** Waits until the conversion's journal says it reached one of `points`. */
async function waitReached(points, exited) {
  let over = false;
  void exited.then(() => (over = true));
  for (;;) {
    let record;
    try {
      record = readJsonFile(conversionJournal());
    } catch {
      /* not started, or being replaced */
    }
    if (record?.phase === "intent" && points.includes(record.reached)) return record;
    if (over) fail(`The installer exited before the conversion reached ${points.join(" or ")}.`);
    await sleep(20);
  }
}

function assertLegacyRestored(when) {
  const legacy = loadState("legacy.json");
  if (readFileSync(legacy.configFile, "utf8") !== legacy.config)
    fail(`${when}: ${legacy.configFile} is not byte for byte what it was.`);
  if (readFileSync(legacy.hostPlist, "utf8") !== legacy.plist)
    fail(`${when}: ${legacy.hostPlist} is not byte for byte what it was.`);
  const loaded = run("launchctl", ["print", launchdTarget(legacy.services.host)]).stdout;
  if (!MANAGED.every((name) => loaded.includes(`${name} => `)))
    fail(`${when}: the loaded Host job lost its managed release variables.`);
  run("launchctl", ["print", launchdTarget(legacy.services.coordinator)]);
  step(`${when}: configuration and Host launcher are byte for byte as before, both jobs loaded`);
}

const SWITCHES = {
  host: {
    points: [
      "stopping the Host daemon",
      "writing the Host service file",
      "starting the Host daemon",
    ],
    failAt: "starting the Host daemon",
    service: "host",
  },
  coordinator: {
    points: ["writing the coordinator configuration", "starting the coordinator"],
    failAt: "starting the coordinator",
    service: "coordinator",
  },
};

/**
 * Forces one service not to become ready on the new release: once the installer has started
 * it, its launchd job is booted out, so nothing answers until the installer gives up, about
 * two minutes later. The installer must then restore the legacy layout itself.
 */
async function convertFailure(which) {
  const { failAt, service } = SWITCHES[which] ?? fail("Usage: convert-failure <host|coordinator>");
  const legacy = loadState("legacy.json");
  const { exited } = startUpgrade();
  await waitReached([failAt], exited);
  const target = launchdTarget(legacy.services[service]);
  // The job exists a moment after the journal entry; boot it out as soon as it does.
  for (let wait = 0; wait < 400; wait += 1) {
    if (run("launchctl", ["bootout", target], { check: false }).status === 0) break;
    await sleep(50);
  }
  if ((await exited) === 0) fail(`The upgrade succeeded although the ${which} job was removed.`);
  assertLegacyRestored(`after a forced ${which} failure`);
}

/** `kill -9` inside one switch, then one rerun, which must finish the conversion. */
async function convertKill(which) {
  const { points } = SWITCHES[which] ?? fail("Usage: convert-kill <host|coordinator>");
  const { child, exited } = startUpgrade();
  const record = await waitReached(points, exited);
  const lock = path.join(CONTRACT.home, "state", "upgrade.lock");
  const engine = readJsonFile(lock).pid;
  process.kill(engine, "SIGKILL");
  child.kill("SIGKILL");
  await exited;
  step(`killed the installer (process ${engine}) while ${record.reached}`);
  // A killed run cannot release its lock; the installer names the file to remove.
  rmSync(lock, { force: true });
  upgrade();
}

async function assertConverted() {
  const legacy = loadState("legacy.json");
  const journal = readJsonFile(installJournal());
  const { paths, services } = journal.plan;
  const standard = path.join(paths.host, "releases", "host-current");
  if (paths.hostReleaseLink !== standard)
    fail(`The installer records ${paths.hostReleaseLink}, not ${standard}.`);
  const config = readJsonFile(paths.coordinatorConfig);
  if (config.sourceUpdates) fail("The configuration still has sourceUpdates.");
  if (config.deployment.hostReleaseLink !== standard)
    fail(`deployment.hostReleaseLink is ${config.deployment.hostReleaseLink}.`);
  if (config.webDistDir !== path.join(paths.coordinatorReleaseLink, WEB_UI))
    fail(`webDistDir is ${config.webDistDir}.`);
  const loaded = run("launchctl", ["print", launchdTarget(services.host)]).stdout;
  const present = MANAGED.filter((name) => loaded.includes(`${name} => `));
  if (present.length) fail(`The loaded Host job still sets ${present.join(" and ")}.`);
  if (!loaded.includes(`\t\t${path.join(standard, SUPERVISOR)}\n`))
    fail(`The loaded Host job does not start through ${standard}.`);
  const head = run("git", ["-C", repoRoot, "rev-parse", "HEAD"]).stdout.trim();
  const selected = realpathSync(standard);
  if (selected !== realpathSync(path.join(path.dirname(standard), head)))
    fail(`${standard} selects ${selected}, not the release built beside it.`);
  if (!existsSync(legacy.link)) fail(`The old link ${legacy.link} was removed.`);
  const origin = CONTRACT.localUrl(readStatus())?.replace(/\/$/, "");
  const page = await httpRequest(`${origin}/`);
  if (page.status !== 200 || !/<html/i.test(page.body))
    fail(`The interface answered ${page.status} from the installed release.`);
  step(`converted: the Host starts through ${standard} and the interface loads from the release`);
}

/**
 * Upgrades once more, to an empty commit on top of this checkout, and checks the installer
 * took the path every installation takes: a Host switch and a coordinator switch, no conversion.
 */
function secondUpgrade() {
  const next = path.join(stateDir, "next-source");
  run("git", ["-C", repoRoot, "worktree", "add", "--detach", next, "HEAD"]);
  run("git", [
    "-C",
    next,
    "-c",
    "user.name=install-tests",
    "-c",
    "user.email=install-tests@example.invalid",
    "commit",
    "--allow-empty",
    "--quiet",
    "-m",
    "A second release for the upgrade after conversion",
  ]);
  const result = run("bash", ["-s", "--", "--yes", "--no-open"], {
    input: readFileSync(path.join(next, "install.sh")),
    env: { ...process.env, VORTEO_INSTALL_SOURCE: next },
    check: false,
  });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.status !== 0 || !/^VORTEO_STATUS upgraded /m.test(result.stdout))
    fail(`The second upgrade exited ${result.status} without reporting an upgrade.`);
  const steps = readJsonFile(path.join(CONTRACT.home, "state", "upgrade.json")).plan.steps;
  if (!steps.includes("upgrade-host") || steps.includes("upgrade-convert"))
    fail(`The second upgrade ran ${steps.join(", ")}.`);
  const { paths } = readJsonFile(installJournal()).plan;
  const head = run("git", ["-C", next, "rev-parse", "HEAD"]).stdout.trim();
  if (path.basename(realpathSync(paths.hostReleaseLink)) !== head)
    fail("The Host does not run the second release.");
  step("the second upgrade switched the Host and coordinator directly");
}

// Uninstall -----------------------------------------------------------------

async function uninstall() {
  const added = loadState("services.json");
  const origin = CONTRACT.localUrl(loadState("status.json"))?.replace(/\/$/, "");
  run(CONTRACT.vorteoCommand, CONTRACT.uninstallArgs, { stdio: ["ignore", "inherit", "inherit"] });
  const remaining = serviceNames().filter((name) => added.includes(name));
  if (remaining.length) fail(`Services still registered after uninstall: ${remaining.join(", ")}`);
  if (origin) {
    const answered = await httpRequest(`${origin}/`).then(
      () => true,
      () => false,
    );
    if (answered) fail(`${origin} still answers after uninstall.`);
  }
  step(`uninstall removed ${added.length} service(s) and stopped the interface`);
}

function diagnose() {
  const status = existsSync(CONTRACT.vorteoCommand) ? readStatus() : { error: "not installed" };
  console.log(JSON.stringify(status, null, 2));
  const diagnostics = path.join(stateDir, "diagnostics");
  mkdirSync(diagnostics, { recursive: true });
  const password = existsSync(CONTRACT.passwordFile)
    ? readFileSync(CONTRACT.passwordFile, "utf8").trim()
    : "";
  function record(name, content) {
    const redacted = password ? content.replaceAll(password, "[REDACTED]") : content;
    writeFileSync(path.join(diagnostics, name), redacted);
    console.log(`::group::${name}\n${redacted}\n::endgroup::`);
  }
  const logs = path.join(CONTRACT.home, "host", "logs");
  if (existsSync(logs)) {
    for (const entry of readdirSync(logs, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".log")) {
        record(entry.name, readFileSync(path.join(logs, entry.name), "utf8"));
      }
    }
  }
  if (isLinux) {
    // These are disposable CI containers; do not export inspect output or env files.
    const containers = run("docker", ["ps", "-aq"], { check: false });
    for (const id of (containers.stdout ?? "").trim().split("\n").filter(Boolean)) {
      const result = run("docker", ["logs", "--tail", "500", id], { check: false });
      record(`container-${id}.log`, `${result.stdout ?? ""}${result.stderr ?? ""}`);
    }
  }
  if (process.platform === "darwin") {
    run("launchctl", ["list"], { check: false, stdio: "inherit" });
    return;
  }
  run("systemctl", ["--user", "--no-pager", "--all", "list-units"], {
    check: false,
    stdio: "inherit",
  });
  run("journalctl", ["--user", "--no-pager", "-n", "200"], { check: false, stdio: "inherit" });
  run("docker", ["ps", "-a"], { check: false, stdio: "inherit" });
}

const COMMANDS = {
  install,
  "install-release": installRelease,
  upgrade,
  "assert-upgraded": assertUpgraded,
  "wait-ready": waitReady,
  "assert-access": assertAccess,
  "assert-gate": assertGate,
  "assert-identity": assertIdentity,
  "assert-shared-projects": assertSharedProjects,
  "assert-no-docker": assertNoDocker,
  "reshape-source-updates": reshapeSourceUpdates,
  "convert-failure": convertFailure,
  "convert-kill": convertKill,
  "assert-converted": assertConverted,
  "second-upgrade": secondUpgrade,
  uninstall,
  diagnose,
};

if (isMainModule(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  try {
    await (
      COMMANDS[command] ?? fail(`Usage: install-e2e.mjs <${Object.keys(COMMANDS).join("|")}>`)
    )(...args);
  } catch (error) {
    console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
