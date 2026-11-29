import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { createServer as createEngine } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { installedTopologyObserver, verifyManagedMountTopology } from "./managed-mount-topology.js";

const directories: string[] = [];
const sockets: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0))
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  for (const path of directories.splice(0)) rmSync(path, { force: true, recursive: true });
});

test("binds fresh topology to the native installation and rejects read-only exposure or stale boots", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "managed-mount-topology-")));
  directories.push(dir);
  const root = join(dir, "host");
  const home = join(root, "state", "host");
  const shared = join(dir, "shared");
  const engineSocket = join(dir, "socket");
  const signingKey = join(home, "factory-signing-key");
  const stable = join(dir, "artifacts", "stable");
  const nested = join(stable, "beta");
  const exposed = join(shared, "gate-docker");
  const clientConfigFile = join(root, "host-agent.json");
  const topology = join(root, "managed-mount-topology.json");
  for (const path of [home, shared, nested]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const identity = (path: string) => {
    const info = lstatSync(path, { bigint: true });
    return `${info.dev}:${info.ino}`;
  };
  const listener = createServer().listen(engineSocket);
  sockets.push(listener);
  await once(listener, "listening");
  const socketInfo = lstatSync(engineSocket, { bigint: true });
  const installationId = "4c07b582-7d41-4be4-9725-36f975708983";
  const native = "srv_native";
  const dev = "srv_dev";
  const expected = {
    version: 1,
    installationId,
    hostServerId: native,
    devServerId: dev,
    containerName: "demo-paseo-1",
    engineSocket,
    engineId: "test-engine",
    engineSocketIdentity: `${socketInfo.dev}:${socketInfo.ino}`,
    containerId: "a".repeat(64),
    startedAt: "2026-11-28T01:00:00.000000000Z",
    containers: [
      {
        id: "a".repeat(64),
        role: "paseo",
        tmpfs: [],
        mounts: [
          {
            type: "bind",
            source: shared,
            sourceIdentity: identity(shared),
            name: null,
            destination: "/workspace",
            readWrite: false,
            propagation: "rprivate",
            mode: "ro",
          },
        ],
      },
      { id: "b".repeat(64), role: "gate", tmpfs: [], mounts: [] },
    ],
  };
  function write(file: string, value: unknown) {
    writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  }
  writeFileSync(join(home, "server-id"), native, { mode: 0o600 });
  for (const file of [signingKey, exposed]) write(file, {});
  write(clientConfigFile, { kind: "host-agent" });
  write(join(root, "installation.json"), { version: 1, installationId, root, hostHome: home });
  write(join(root, "coordinator.json"), {
    public: {
      version: 1,
      installationId,
      origin: "https://fixture.example",
      environments: [
        { kind: "host", serverId: native, endpoint: "localhost:6767", useTls: false },
        { kind: "container", serverId: dev, endpoint: "localhost:6768", useTls: false },
      ],
    },
    container: {},
  });
  write(topology, expected);
  const observe = vi.fn<() => Promise<unknown>>(async () => expected);
  const input = {
    clientConfigFile,
    paseoHome: home,
    serverId: native,
    environment: "host" as const,
    protectedPaths: [signingKey],
    observe,
  };
  expect(await verifyManagedMountTopology(input)).toMatchObject({ guestRoots: [shared] });
  expect(await verifyManagedMountTopology({ ...input, protectedPaths: [exposed] })).toBeNull();
  const extra = { id: "c".repeat(64), role: null, tmpfs: [], mounts: [] };
  observe.mockResolvedValueOnce({ ...expected, containers: [...expected.containers, extra] });
  expect(await verifyManagedMountTopology(input)).toMatchObject({ guestRoots: [shared] });
  observe.mockResolvedValueOnce({
    ...expected,
    containers: [
      ...expected.containers,
      { ...extra, mounts: [{ ...expected.containers[0].mounts[0], source: signingKey }] },
    ],
  });
  expect(await verifyManagedMountTopology(input)).toBeNull();
  observe.mockResolvedValueOnce({ ...expected, startedAt: "2026-11-28T02:00:00Z" });
  expect(await verifyManagedMountTopology(input)).toBeNull();
  observe.mockResolvedValueOnce({ ...expected, containers: expected.containers.slice(0, 1) });
  expect(await verifyManagedMountTopology(input)).toBeNull();
  const delivery = { ...input, protectedPaths: [stable], physicalProtectedDirectories: [stable] };
  expect(await verifyManagedMountTopology(delivery)).toMatchObject({ guestRoots: [shared] });
  const ancestor = join(dir, "ancestor-alias");
  const child = join(dir, "child-alias");
  symlinkSync(join(dir, "artifacts"), ancestor, "dir");
  symlinkSync(nested, child, "dir");
  for (const [source, sourceIdentity] of [
    [ancestor, identity(join(dir, "artifacts"))],
    [child, identity(nested)],
    [join(dir, "unavailable"), identity(nested)],
  ]) {
    observe.mockResolvedValueOnce({
      ...expected,
      containers: [
        ...expected.containers,
        { ...extra, mounts: [{ ...expected.containers[0].mounts[0], source, sourceIdentity }] },
      ],
    });
    expect(await verifyManagedMountTopology(delivery)).toBeNull();
  }
  write(topology, { ...expected, devServerId: "srv_other" });
  expect(await verifyManagedMountTopology(input)).toBeNull();
  expect(observe).toHaveBeenCalledTimes(10);
});

test("the installed observer rereads the pinned engine using only native GET requests", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "topology-observer-")));
  directories.push(dir);
  const socket = join(dir, "engine.sock");
  const native = "srv_native";
  const dev = "srv_dev";
  const devId = "a".repeat(64);
  const gateId = "b".repeat(64);
  function row(Id: string, service: string) {
    return {
      Id,
      Name: `/demo-${service}-1`,
      State: { Status: "running", StartedAt: "2026-11-28T12:00:00Z" },
      Config: {
        Labels: { "com.docker.compose.project": "demo", "com.docker.compose.service": service },
      },
      HostConfig: {
        Privileged: false,
        CapDrop: ["ALL"],
        NetworkMode: "demo_environment",
        PortBindings: null,
      },
      NetworkSettings: { Networks: {}, Ports: null },
      Mounts: [],
    };
  }
  const fixture = new Map<string, unknown>([
    ["/info", { ID: "fixture-engine" }],
    [
      "/containers/json?all=1",
      [
        { Id: devId, Mounts: [] },
        { Id: gateId, Mounts: [] },
      ],
    ],
    ["/containers/demo-paseo-1/json", row(devId, "paseo")],
    [`/containers/${devId}/json`, row(devId, "paseo")],
    [`/containers/${gateId}/json`, row(gateId, "gate")],
  ]);
  const methods: (string | undefined)[] = [];
  const server = createEngine((request, response) => {
    methods.push(request.method);
    const body = fixture.get(request.url ?? "");
    response.statusCode = body ? 200 : 404;
    response.end(JSON.stringify(body ?? null));
  }).listen(socket);
  await once(server, "listening");
  try {
    const installerDirectory = fileURLToPath(
      new URL("../../../../../scripts/installer", import.meta.url),
    );
    const observe = installedTopologyObserver({ installerDirectory, socket });
    const input = {
      installationId: "installation",
      hostServerId: native,
      devServerId: dev,
      containerName: "demo-paseo-1",
      engineSocket: socket,
    };
    await expect(observe(input)).resolves.toMatchObject({
      engineId: "fixture-engine",
      containerId: devId,
    });
    await expect(observe({ ...input, engineSocket: join(dir, "wrong.sock") })).rejects.toThrow(
      "engine changed",
    );
    expect(new Set(methods)).toEqual(new Set(["GET"]));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
