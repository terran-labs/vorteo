import { isDeepStrictEqual } from "node:util";
import { lstat, realpath } from "node:fs/promises";
import { get } from "node:http";
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ExecutionInstallationSchema } from "@getpaseo/protocol/execution-installation";
import { readPrivateBootstrapConfigurationBytes } from "./coordinator-bootstrap-private-configuration.js";

const fileName = "managed-mount-topology.json";
const identifier = z.string().min(1).max(256);
const containerId = z.string().regex(/^[a-f0-9]{64}$/u);
const nativePath = z.string().refine((path) => isAbsolute(path) && resolvePath(path) === path);
const bindingSchema = z.strictObject({
  installationId: identifier,
  hostServerId: identifier,
  devServerId: identifier,
  containerName: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/u)
    .max(200),
  engineSocket: nativePath,
});
const mount = z
  .strictObject({
    type: identifier,
    source: nativePath.nullable(),
    sourceIdentity: z
      .string()
      .regex(/^\d+:\d+$/u)
      .nullable(),
    name: z.string().nullable(),
    destination: z.string().startsWith("/"),
    readWrite: z.boolean(),
    propagation: z.string().nullable(),
    mode: z.string().nullable(),
  })
  .refine(
    (value) => value.type !== "bind" || (value.source !== null && value.sourceIdentity !== null),
  );
const topology = bindingSchema.extend({
  version: z.literal(1),
  engineId: identifier,
  engineSocketIdentity: z.string().regex(/^\d+:\d+$/u),
  containerId,
  startedAt: z.iso.datetime({ offset: true }),
  containers: z
    .array(
      z.strictObject({
        id: containerId,
        role: z.enum(["paseo", "gate"]).nullable(),
        mounts: z.array(mount),
        tmpfs: z.array(
          z.strictObject({ destination: z.string().startsWith("/"), options: z.unknown() }),
        ),
      }),
    )
    .min(2),
});
const installationRecord = z.object({
  version: z.literal(1),
  installationId: identifier,
  root: nativePath,
  hostHome: nativePath,
});
const coordinatorRecord = z.object({
  public: ExecutionInstallationSchema,
  container: z.object({}),
});
const hostClient = z.object({ kind: z.literal("host-agent") });

type Binding = z.infer<typeof bindingSchema>;
type Topology = z.infer<typeof topology>;

interface PublishTopology {
  root: string;
  docker: string;
  binding: Omit<Binding, "engineSocket">;
  readDevId(
    container: string,
    socket: string,
    mounts: Topology["containers"][number]["mounts"],
  ): Promise<string>;
  command(
    binary: string,
    args: string[],
    options?: { timeout?: number; env?: NodeJS.ProcessEnv },
  ): Promise<string>;
  beforePublish(): void;
}

interface InstalledTopologyModule {
  writeBoundedManagedMountTopology?(options: PublishTopology): Promise<void>;
  observeManagedMountTopology(
    binding: Binding,
    docker: string,
    command: (binary: string, args: string[]) => Promise<string>,
  ): Promise<unknown>;
}

async function installedTopologyModule(
  installerDirectory: string,
): Promise<InstalledTopologyModule> {
  const script = join(installerDirectory, "managed-mount-topology.mjs");
  if ((await realpath(script)) !== script)
    throw new Error("Managed topology requires the installed producer.");
  return import(pathToFileURL(script).href);
}

/** Managed upgrades use the same native installer producer from their verified release. */
export async function publishInstalledMountTopology(
  installerDirectory: string,
  input: PublishTopology,
) {
  const producer = await installedTopologyModule(installerDirectory);
  if (!producer.writeBoundedManagedMountTopology)
    throw new Error("The installed topology producer lacks bounded publication support.");
  input.beforePublish();
  await producer.writeBoundedManagedMountTopology(input);
}

/** The native caller pins the local engine independently of the saved topology. */
export function installedTopologyObserver(input: {
  installerDirectory: string;
  socket: string;
}): ManagedMountTopologyInput["observe"] {
  return async (binding) => {
    if (input.socket !== binding.engineSocket)
      throw new Error("The selected managed engine changed.");
    const signal = AbortSignal.timeout(15_000);
    await assertObserverCustody(
      input.installerDirectory,
      binding.containerName,
      input.socket,
      signal,
    );
    const producer = await installedTopologyModule(input.installerDirectory);
    return producer.observeManagedMountTopology(binding, "", (_binary, args) =>
      readOnlyEngineObservation(input.socket, args.slice(2), signal),
    );
  };
}

function engineJson(socketPath: string, path: string, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    get({ socketPath, path, signal }, async (response) => {
      try {
        if (response.statusCode !== 200) throw new Error("The local engine refused inventory.");
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of response) {
          const data = Buffer.from(chunk);
          bytes += data.length;
          if (bytes > 16 * 1024 * 1024)
            throw new Error("The local engine inventory was too large.");
          chunks.push(data);
        }
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    }).once("error", reject);
  });
}

const engineIdentity = z.object({ ID: identifier });
const containerIdentity = z.object({ Id: containerId });
const engineMountSummary = z.array(
  z.object({
    Id: containerId,
    Mounts: z.array(z.object({ Type: identifier, Source: z.string().optional() })),
  }),
);

async function assertObserverCustody(
  directory: string,
  containerName: string,
  socket: string,
  signal: AbortSignal,
) {
  const runtime = dirname(dirname(directory));
  const rows = engineMountSummary.parse(await engineJson(socket, "/containers/json?all=1", signal));
  const selected = containerIdentity.parse(
    await engineJson(socket, `/containers/${encodeURIComponent(containerName)}/json`, signal),
  );
  if (rows.length < 2 || !rows.some(({ Id }) => Id === selected.Id)) {
    throw new Error("The installed topology observer has no complete managed scope.");
  }
  for (const { Mounts } of rows) {
    for (const entry of Mounts) {
      if (entry.Type === "tmpfs") continue;
      const declared = nativePath.parse(entry.Source);
      const source = await realpath(declared);
      if (entry.Type !== "bind" || within(runtime, source) || within(source, runtime)) {
        throw new Error("The installed topology observer could be exposed to a guest.");
      }
    }
  }
}

/** Native verification uses fixed read-only engine routes and never executes a guest-visible CLI. */
async function readOnlyEngineObservation(
  socket: string,
  args: readonly string[],
  signal: AbortSignal,
) {
  const [action, ...options] = args;
  const read = (target: string) => engineJson(socket, target, signal);
  if (action === "info") return engineIdentity.parse(await read("/info")).ID;
  if (action === "ps") {
    const rows = z.array(containerIdentity).parse(await read("/containers/json?all=1"));
    return rows.map(({ Id }) => Id).join("\n");
  }
  if (action === "inspect" && options[0] === "--type" && options.length === 5) {
    const name = bindingSchema.shape.containerName.parse(options[4]);
    const row = await read(`/containers/${encodeURIComponent(name)}/json`);
    return JSON.stringify(row);
  }
  if (action === "inspect") {
    const ids = z.array(containerId).parse(options);
    const rows = [];
    for (const id of ids) rows.push(await read(`/containers/${id}/json`));
    return JSON.stringify(rows);
  }
  throw new Error("The local engine inventory requested an unsupported observation.");
}

function managedOnly({ containers, ...environment }: Topology) {
  return { ...environment, containers: containers.filter(({ role }) => role !== null) };
}

export interface ManagedMountTopologyInput {
  clientConfigFile: string;
  paseoHome: string;
  serverId: string;
  environment: "host" | "container";
  /** The caller supplies every native executor, script and signing path it will use. */
  protectedPaths: readonly string[];
  /** Additional physical overlap proof for selected protected directories. */
  physicalProtectedDirectories?: readonly string[];
  /** Fresh observation through a separately trusted Host-local engine endpoint. */
  observe(binding: Readonly<Binding>): Promise<unknown>;
}

function within(path: string, root: string): boolean {
  const suffix = relative(root, path);
  return (
    suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`))
  );
}

async function readNativeScope(input: ManagedMountTopologyInput, uid: number) {
  const root = dirname(input.clientConfigFile);
  const home = join(root, "state", "host");
  if (
    home !== input.paseoHome ||
    !nativePath.safeParse(root).success ||
    (await realpath(home)) !== home
  )
    throw new Error("The managed Host home changed.");
  const identity = await lstat(home);
  if (!identity.isDirectory() || identity.uid !== uid || identity.mode & 0o077)
    throw new Error("The managed Host home is not private.");
  const read = (file: string) => readPrivateBootstrapConfigurationBytes(file, uid);
  const files = [
    input.clientConfigFile,
    join(root, "installation.json"),
    join(root, "coordinator.json"),
    join(root, fileName),
    join(home, "server-id"),
  ];
  const saved = files.map(read);
  const [client, installation, coordinator, scope, localServer] = saved;
  hostClient.parse(JSON.parse(client.toString()));
  const installed = installationRecord.parse(JSON.parse(installation.toString()));
  const configured = coordinatorRecord.parse(JSON.parse(coordinator.toString())).public;
  const stored = topology.parse(JSON.parse(scope.toString()));
  const host = configured.environments.find((entry) => entry.kind === "host");
  const dev = configured.environments.find((entry) => entry.kind === "container");
  const hostsMatch = [host?.serverId, stored.hostServerId, localServer.toString().trim()].every(
    (id) => id === input.serverId,
  );
  const installationMatches = [installed.installationId, stored.installationId].every(
    (id) => id === configured.installationId,
  );
  if (
    installed.root !== root ||
    installed.hostHome !== home ||
    !hostsMatch ||
    !installationMatches ||
    dev?.serverId !== stored.devServerId ||
    stored.devServerId === input.serverId
  )
    throw new Error("The mount inventory belongs to a different installation.");
  return {
    files,
    root,
    home,
    stored,
    unchanged: () => files.every((file, index) => read(file).equals(saved[index])),
  };
}

function currentGuestRoots(stored: Topology, observed: Topology) {
  const current = managedOnly(observed);
  if (
    !isDeepStrictEqual(managedOnly(stored), current) ||
    current.containers.length !== 2 ||
    !current.containers.some(({ id, role }) => role === "paseo" && id === observed.containerId) ||
    !current.containers.some(({ role }) => role === "gate")
  )
    throw new Error("The managed Dev mount inventory is stale.");
  const ids = new Set(observed.containers.map(({ id }) => id));
  if (ids.size !== observed.containers.length)
    throw new Error("The engine inventory contains duplicate containers.");
  const roots = new Set<string>();
  for (const { mounts } of observed.containers) {
    for (const entry of mounts) {
      if (entry.type === "bind" && entry.source) roots.add(entry.source);
      else if (entry.type !== "tmpfs")
        throw new Error("The engine has a mount whose Host source cannot be proved.");
    }
  }
  return [...roots];
}

async function pathsArePrivate(paths: readonly string[], roots: readonly string[]) {
  for (const path of paths) {
    if (
      !nativePath.safeParse(path).success ||
      (await realpath(path)) !== path ||
      roots.some((guest) => within(path, guest) || within(guest, path))
    )
      return false;
    const file = await lstat(path);
    if (!file.isDirectory() && file.nlink !== 1) return false;
  }
  return true;
}

async function physicalAncestry(path: string) {
  const named = async (name: string) => {
    const info = await lstat(name, { bigint: true });
    if (info.isSymbolicLink()) throw new Error("A mount path changed during inspection.");
    return `${info.dev}:${info.ino}`;
  };
  const canonical = await realpath(path);
  const identity = await named(canonical);
  const ancestors = new Set<string>([identity]);
  for (let current = canonical; dirname(current) !== current; ) {
    current = dirname(current);
    ancestors.add(await named(current));
  }
  if ((await realpath(path)) !== canonical || (await named(canonical)) !== identity)
    throw new Error("A mount path changed during inspection.");
  return { identity, ancestors };
}

async function physicalDirectoriesArePrivate(paths: readonly string[], observed: Topology) {
  const protectedTrees = await Promise.all(paths.map(physicalAncestry));
  for (const { mounts } of observed.containers) {
    for (const { type, source, sourceIdentity } of mounts) {
      if (type !== "bind" || !source) continue;
      const guest = await physicalAncestry(source);
      if (
        guest.identity !== sourceIdentity ||
        protectedTrees.some(
          (tree) => tree.ancestors.has(guest.identity) || guest.ancestors.has(tree.identity),
        )
      )
        return false;
    }
  }
  return true;
}

/** A private installation snapshot is accepted only when it agrees with the current engine. */
export async function verifyManagedMountTopology(input: ManagedMountTopologyInput) {
  const uid = process.getuid?.();
  if (
    uid === undefined ||
    input.environment !== "host" ||
    process.env.PASEO_NETWORK_MODE ||
    !input.protectedPaths.length
  )
    return null;
  try {
    const scope = await readNativeScope(input, uid);
    const { stored, files, root, home } = scope;
    const { installationId, hostServerId, devServerId, containerName, engineSocket } = stored;
    const binding = { installationId, hostServerId, devServerId, containerName, engineSocket };
    const socket = await lstat(engineSocket, { bigint: true });
    if (!socket.isSocket() || `${socket.dev}:${socket.ino}` !== stored.engineSocketIdentity)
      return null;
    const observed = topology.parse(await input.observe(binding));
    const guestRoots = currentGuestRoots(stored, observed);
    if ([root, home].some((path) => guestRoots.some((guest) => within(path, guest)))) return null;
    if (!(await pathsArePrivate([...files, engineSocket, ...input.protectedPaths], guestRoots)))
      return null;
    if (
      input.physicalProtectedDirectories?.length &&
      !(await physicalDirectoriesArePrivate(input.physicalProtectedDirectories, observed))
    )
      return null;
    const retained = await lstat(engineSocket, { bigint: true });
    if (socket.dev !== retained.dev || socket.ino !== retained.ino || !scope.unchanged())
      return null;
    return {
      ...binding,
      engineId: observed.engineId,
      containerId: observed.containerId,
      guestRoots,
    };
  } catch {
    return null;
  }
}
