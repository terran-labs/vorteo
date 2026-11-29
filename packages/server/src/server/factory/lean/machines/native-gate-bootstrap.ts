import { lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Logger } from "pino";
import { InstallationConfigSchema } from "../../../execution-installation/config.js";
import { readPrivateBootstrapConfigurationBytes } from "../../../execution-installation/coordinator-bootstrap-private-configuration.js";
import {
  installedTopologyObserver,
  verifyManagedMountTopology,
} from "../../../execution-installation/managed-mount-topology.js";
import type { LeanBootstrapDependencies } from "../bootstrap.js";
import { readFactoryHostHome, readFactoryHostServerId } from "./machine-identity-installation.js";
import { readHostGateExecutorConfig } from "./gate-executor-config.js";
import { loadNativeHeavySlot } from "./native-heavy-slot.js";
import { createPrivatePlanPeer } from "./private-plan-peer.js";

interface NativeGateBootstrapInput {
  environment: "host" | "container" | undefined;
  clientConfigFile: string | undefined;
  paseoHome: string;
  serverId: string;
  runningRuntime: string;
  logger: Logger;
}

type NativeGateBootstrapResult = Pick<
  LeanBootstrapDependencies,
  | "verifiedMachineHost"
  | "verifiedGuestRoots"
  | "gateDocker"
  | "nativeHeavySlot"
  | "authorizeNativeGate"
>;

async function verifiedHostRoot(input: NativeGateBootstrapInput) {
  const { clientConfigFile, environment, paseoHome, serverId } = input;
  if (environment !== "host" || !clientConfigFile || process.env.PASEO_NETWORK_MODE) return null;
  const root = dirname(clientConfigFile);
  if (
    (await readFactoryHostHome(root).catch(() => null)) !== paseoHome ||
    (await readFactoryHostServerId(paseoHome).catch(() => null)) !== serverId
  )
    return null;
  return root;
}

async function existingPrivateLedgerPaths(home: string, uid: number, projectId?: string) {
  const factory = join(home, "factory");
  const lean = join(factory, "lean");
  const paths = [factory, lean];
  const ledger = projectId ? join(lean, projectId + ".json") : null;
  if (ledger) paths.push(ledger);
  const existing: string[] = [];
  for (const path of paths) {
    const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!entry) break;
    if (
      entry.uid !== uid ||
      (entry.mode & 0o022) !== 0 ||
      (path === ledger ? !entry.isFile() || entry.nlink !== 1 : !entry.isDirectory()) ||
      (await realpath(path)) !== path
    )
      throw new Error("Factory private plan ledger custody could not be verified.");
    existing.push(path);
  }
  return existing.length ? existing : [home];
}

/** A private peer needs verified installation custody even when no gate queue is available. */
export async function loadNativePrivatePlanPeer(
  input: NativeGateBootstrapInput,
): Promise<LeanBootstrapDependencies["privatePlanPeer"]> {
  const { clientConfigFile, paseoHome, serverId, logger } = input;
  const uid = process.getuid?.();
  if (!clientConfigFile || uid === undefined) return undefined;
  const root = await verifiedHostRoot(input);
  if (!root) return undefined;
  try {
    const file = join(root, "factory-private-plan-peer.json");
    await lstat(file);
    const coordinatorFile = join(root, "coordinator.json");
    const read = (path: string) => readPrivateBootstrapConfigurationBytes(path, uid);
    const coordinator = read(coordinatorFile);
    const config = InstallationConfigSchema.parse(JSON.parse(coordinator.toString("utf8")));
    const host = config.public.environments.find((entry) => entry.kind === "host");
    if (host?.serverId !== serverId) return undefined;
    const hostOnly = !config.container && config.public.environments.length === 1;
    const proof = hostOnly ? null : await loadPairedMountTopology(input, config, root);
    if (!hostOnly && !proof) return undefined;

    const verifyPaths = async (projectId?: string) => {
      if (!(await verifiedHostRoot(input)) || !read(coordinatorFile).equals(coordinator))
        return false;
      const ledger = await existingPrivateLedgerPaths(paseoHome, uid, projectId);
      return (
        (!proof || (await proof([file, ...ledger]))) && read(coordinatorFile).equals(coordinator)
      );
    };

    if (!(await verifyPaths())) return undefined;
    const credentials = read(file);
    const peer = createPrivatePlanPeer(
      JSON.parse(credentials.toString("utf8")),
      serverId,
      verifyCustody,
    );
    const projectId = peer.installation.split("/")[1];
    async function verifyCustody() {
      return (await verifyPaths(projectId)) && read(file).equals(credentials);
    }
    return (await verifyCustody()) ? peer : undefined;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      logger.warn("Factory could not verify native private plan peer custody.");
    return undefined;
  }
}

/** Linked Host delivery uses the installation observer without requiring a gate queue or peer. */
export async function loadNativeArtifactTopology(input: NativeGateBootstrapInput) {
  const root = await verifiedHostRoot(input);
  const uid = process.getuid?.();
  if (!root || uid === undefined) return undefined;
  try {
    const read = () => readPrivateBootstrapConfigurationBytes(join(root, "coordinator.json"), uid);
    const saved = read();
    const config = InstallationConfigSchema.parse(JSON.parse(saved.toString("utf8")));
    if (config.public.environments.find(({ kind }) => kind === "host")?.serverId !== input.serverId)
      return undefined;
    const hostOnly = !config.container && config.public.environments.length === 1;
    const paired = hostOnly ? null : await loadPairedMountTopology(input, config, root);
    if (!hostOnly && !paired) return undefined;
    return async (path: string) => {
      try {
        return (
          (await verifiedHostRoot(input)) === root &&
          read().equals(saved) &&
          (!paired || (await paired([path], [path]))) &&
          read().equals(saved)
        );
      } catch {
        return false;
      }
    };
  } catch {
    return undefined;
  }
}

async function loadPairedMountTopology(
  input: NativeGateBootstrapInput,
  config: ReturnType<typeof InstallationConfigSchema.parse>,
  root: string,
) {
  const { clientConfigFile, paseoHome, serverId, runningRuntime } = input;
  if (!clientConfigFile) return null;
  const releaseLink =
    config.deployment?.hostReleaseLink ??
    config.sourceUpdates?.currentReleaseLink ??
    join(root, "current");
  const runtime = await realpath(runningRuntime);
  if (runtime !== (await realpath(releaseLink))) return null;
  const pin = await readHostGateExecutorConfig({ paseoHome, guestRoots: [] });
  if (!pin) return null;
  const observe = installedTopologyObserver({
    installerDirectory: join(runtime, "scripts", "installer"),
    socket: pin.socket,
  });
  const socket = await fileIdentity(pin.socket);
  const pinFile = join(paseoHome, "factory-gate-executor.json");
  return async (paths: readonly string[], physicalProtectedDirectories?: readonly string[]) => {
    if ((await realpath(releaseLink)) !== runtime) return false;
    const result = await verifyManagedMountTopology({
      clientConfigFile,
      paseoHome,
      serverId,
      environment: "host",
      protectedPaths: [runtime, pinFile, ...paths],
      physicalProtectedDirectories,
      observe,
    });
    if (!result) return false;
    const currentPin = await readHostGateExecutorConfig({ paseoHome, guestRoots: [] });
    return (
      currentPin?.socket === pin.socket &&
      isDeepStrictEqual(await fileIdentity(pin.socket), socket) &&
      (await realpath(releaseLink)) === runtime
    );
  };
}

async function fileIdentity(path: string) {
  const entry = await lstat(path, { bigint: true });
  return [entry.dev, entry.ino, entry.ctimeNs, entry.mtimeNs];
}

async function additionalResourcesArePrivate(paths: readonly string[], uid: number) {
  for (const path of paths) {
    if ((await realpath(path)) !== path) return false;
    const entry = await lstat(path);
    if (entry.uid !== uid || entry.mode & 0o077 || (!entry.isDirectory() && entry.nlink !== 1))
      return false;
  }
  return true;
}

async function installedHeavySlot(
  queueScript: string,
  gateDocker: Parameters<typeof loadNativeHeavySlot>[1],
  logger: Logger,
) {
  try {
    if ((await realpath(queueScript)) !== queueScript)
      throw new Error("Invalid native gate queue path.");
    const slot = await loadNativeHeavySlot(pathToFileURL(queueScript), gateDocker);
    void slot.recover().catch(() => {
      logger.warn("Factory could not reconcile the retained native heavy gate.");
    });
    return slot;
  } catch {
    logger.warn("Factory heavy gates require the verified installed native heavy-job queue.");
    return undefined;
  }
}

export async function loadNativeGateBootstrap(
  input: NativeGateBootstrapInput,
): Promise<NativeGateBootstrapResult> {
  const { clientConfigFile, paseoHome, serverId, runningRuntime, logger } = input;
  const uid = process.getuid?.();
  if (!clientConfigFile || uid === undefined) return {};
  const root = await verifiedHostRoot(input);
  if (!root) return {};
  const placement = { verifiedMachineHost: true as const };
  try {
    const coordinatorFile = join(root, "coordinator.json");
    const readCoordinator = () => readPrivateBootstrapConfigurationBytes(coordinatorFile, uid);
    const coordinator = readCoordinator();
    const config = InstallationConfigSchema.parse(JSON.parse(coordinator.toString("utf8")));
    const host = config.public.environments.find((entry) => entry.kind === "host");
    if (host?.serverId !== serverId) return placement;
    const hostOnly = !config.container && config.public.environments.length === 1;
    const layout = hostOnly
      ? { ...placement, verifiedGuestRoots: [] as readonly string[] }
      : placement;
    const releaseLink =
      config.deployment?.hostReleaseLink ??
      config.sourceUpdates?.currentReleaseLink ??
      join(root, "current");
    const runtime = await realpath(runningRuntime);
    if (runtime !== (await realpath(releaseLink))) return layout;

    const configured = await readHostGateExecutorConfig({ paseoHome, guestRoots: [] });
    if (!configured) return layout;
    const { dockerBinary, socket } = configured;
    const identities = await Promise.all([fileIdentity(dockerBinary), fileIdentity(socket)]);
    const scripts = join(runtime, "scripts");
    const installerDirectory = join(scripts, "installer");
    const queueScript = join(scripts, "heavy-job.mjs");
    const observer = installedTopologyObserver({ installerDirectory, socket });
    const protectedPaths = [
      runtime,
      dockerBinary,
      socket,
      join(paseoHome, "factory-gate-executor.json"),
    ];

    const authorizeNativeGate = async (additionalPaths: readonly string[] = []) => {
      try {
        if (!readCoordinator().equals(coordinator) || (await realpath(releaseLink)) !== runtime)
          return false;
        const proof = hostOnly
          ? null
          : await verifyManagedMountTopology({
              clientConfigFile,
              paseoHome,
              serverId,
              environment: "host",
              protectedPaths: [...protectedPaths, ...additionalPaths],
              observe: observer,
            });
        if (!hostOnly && !proof) return false;
        if (!(await additionalResourcesArePrivate(additionalPaths, uid))) return false;
        const current = await readHostGateExecutorConfig({
          paseoHome,
          guestRoots: proof?.guestRoots ?? [],
        });
        const observed = await Promise.all([fileIdentity(dockerBinary), fileIdentity(socket)]);
        return (
          isDeepStrictEqual(current, configured) &&
          isDeepStrictEqual(observed, identities) &&
          readCoordinator().equals(coordinator)
        );
      } catch {
        return false;
      }
    };

    if (!(await authorizeNativeGate())) return layout;
    const gateDocker = { ...configured, authorizeEffect: authorizeNativeGate };
    const nativeHeavySlot = await installedHeavySlot(queueScript, gateDocker, logger);
    return { ...layout, gateDocker, nativeHeavySlot, authorizeNativeGate };
  } catch {
    logger.warn("Factory could not verify the installed Host gate executor configuration.");
    return placement;
  }
}
