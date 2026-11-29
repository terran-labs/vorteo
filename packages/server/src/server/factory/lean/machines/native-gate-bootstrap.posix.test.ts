import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import pino from "pino";
import { expect, it } from "vitest";
import { installedTopologyObserver } from "../../../execution-installation/managed-mount-topology.js";
import { createDockerGateBoundary } from "../gate-command-runner.js";
import {
  loadNativeArtifactTopology,
  loadNativeGateBootstrap,
  loadNativePrivatePlanPeer,
} from "./native-gate-bootstrap.js";

const installationId = "00000000-0000-4000-8000-000000000001";
const devId = "a".repeat(64);
const gateId = "b".repeat(64);
const containerId = "e".repeat(64);

async function peerCertificate(root: string) {
  const keyPath = join(root, "fixture.pem");
  const certPath = join(root, "fixture.crt");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${basename(root)}`,
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { stdio: "ignore" },
  );
  const [key, cert] = await Promise.all([readFile(keyPath, "utf8"), readFile(certPath, "utf8")]);
  return { key, cert, fingerprint: new X509Certificate(cert).fingerprint256 };
}

async function availablePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  await promisify(server.close.bind(server))();
  if (!address || typeof address === "string") throw new Error("No fixture port.");
  return address.port;
}

async function fixture(label: string, hasDev = true) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "ng-"));
  const runtime = join(root, "current");
  const installer = join(runtime, "scripts", "installer");
  const paseoHome = join(root, "state", "host");
  const engine = join(root, "engine");
  const scratch = join(root, "checkout");
  await Promise.all(
    [paseoHome, installer, engine, scratch].map((dir) =>
      mkdir(dir, { mode: 0o700, recursive: true }),
    ),
  );
  const socket = join(engine, "socket");
  const dockerBinary = join(engine, "docker");
  const log = join(engine, "commands");
  const active = join(engine, "container");
  const queue = join(root, "queue");
  const snapshot = join(root, "managed-mount-topology.json");
  const clientConfigFile = join(root, "host-agent.json");
  const serverId = `srv_${label}`;
  const devServerId = `srv_${label}_dev`;
  const key = join(paseoHome, "active.pem");
  const config = {
    dockerBinary,
    socket,
    image: "sha256:" + "f".repeat(64),
    uid: 1000,
    gid: 1000,
  };
  const topologyModule = new URL(
    "../../../../../../../scripts/installer/managed-mount-topology.mjs",
    import.meta.url,
  );
  const queueModule = new URL("../../../../../../../scripts/heavy-job.mjs", import.meta.url);
  const file = (path: string, value: unknown) =>
    writeFile(path, JSON.stringify(value), { mode: 0o600 });
  await Promise.all([
    file(join(paseoHome, "factory-gate-executor.json"), config),
    writeFile(join(paseoHome, "server-id"), serverId, { mode: 0o600 }),
    writeFile(key, "inert fixture", { mode: 0o600 }),
    writeFile(log, "", { mode: 0o600 }),
    file(clientConfigFile, { kind: "host-agent" }),
    file(join(root, "installation.json"), {
      version: 1,
      installationId,
      root,
      hostHome: paseoHome,
    }),
    file(join(root, "coordinator.json"), {
      public: {
        version: 1,
        installationId,
        origin: "https://native.example",
        environments: [
          { kind: "host", serverId, endpoint: "localhost:1", useTls: false },
          ...(hasDev
            ? [{ kind: "container", serverId: devServerId, endpoint: "localhost:2", useTls: false }]
            : []),
        ],
      },
      listenPort: 4000,
      webDistDir: runtime,
      stateDir: paseoHome,
      ownerPasswordHash: "$2-fixture",
      hostAgentTokenHash: "c".repeat(64),
      containerAgentTokenHash: "d".repeat(64),
      host: {
        endpoint: "127.0.0.1:1",
        password: "host-fixture",
        launchdService: "gui/501/local.vorteo.fixture",
      },
      ...(hasDev ? { container: { endpoint: "127.0.0.1:2", password: "dev-fixture" } } : {}),
    }),
    writeFile(
      join(installer, "managed-mount-topology.mjs"),
      `export * from ${JSON.stringify(topologyModule.href)};\n`,
      { mode: 0o600 },
    ),
    writeFile(
      join(runtime, "scripts", "heavy-job.mjs"),
      `
      import * as tasks from ${JSON.stringify(queueModule.href)};
      const dir = ${JSON.stringify(queue)};
      export const tryReserveHeavyJob = () => tasks.tryReserveHeavyJob({
        dir, gateMarker: dir + "/builds-gate", memory: async () => ({freePercent:50}),
      });
      export const recoverNativeHeavyJob = (inspect) => tasks.recoverNativeHeavyJob(inspect, dir);
    `,
      { mode: 0o600 },
    ),
  ]);

  let started = "2026-11-28T12:00:00Z";
  let visible: string | null = null;
  function row(Id: string, service: string) {
    return {
      Id,
      Name: `/demo-${service}-1`,
      State: { Status: "running", StartedAt: started },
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
      Mounts:
        service === "paseo" && visible
          ? [
              {
                Type: "bind",
                Source: visible,
                Destination: "/visible",
                RW: false,
                Propagation: "rprivate",
              },
            ]
          : [],
    };
  }
  const fake = createServer((request, response) => {
    const paths = new Map<string, unknown>([
      ["/info", { ID: label }],
      ["/containers/json?all=1", [row(devId, "paseo"), row(gateId, "gate")]],
      ["/containers/demo-paseo-1/json", row(devId, "paseo")],
      [`/containers/${devId}/json`, row(devId, "paseo")],
      [`/containers/${gateId}/json`, row(gateId, "gate")],
    ]);
    const value = request.method === "GET" ? paths.get(request.url ?? "") : undefined;
    response.statusCode = value ? 200 : 404;
    response.end(JSON.stringify(value ?? null));
  }).listen(socket);
  await once(fake, "listening");
  await writeFile(
    dockerBinary,
    `#!${process.execPath}
const fs = require("node:fs");
const file = ${JSON.stringify(active)}, log = ${JSON.stringify(log)}, id = ${JSON.stringify(containerId)};
const [action, ...args] = process.argv.slice(4);
fs.appendFileSync(log, action + "\\n");
switch (action) {
  case "create": fs.writeFileSync(file, args[args.indexOf("--name") + 1]); console.log(id); break;
  case "info": console.log(${JSON.stringify(label)}); break;
  case "ps": if (fs.existsSync(file)) console.log(id + " " + fs.readFileSync(file, "utf8")); break;
  case "start": if (args.at(-1) !== id) process.exit(4); break;
  case "inspect": console.log(JSON.stringify({Status:"exited", OOMKilled:false, Error:"", ExitCode:0, StartedAt:"2026-11-28T12:00:00Z"})); break;
  case "rm": fs.rmSync(file, {force:true}); break;
}
`,
    { mode: 0o700 },
  );

  const observe = installedTopologyObserver({ installerDirectory: installer, socket });
  const input = {
    environment: "host" as const,
    runningRuntime: runtime,
    paseoHome,
    clientConfigFile,
    serverId,
    logger: pino({ level: "silent" }),
  };
  return {
    input,
    root,
    runtime,
    scratch,
    key,
    snapshot,
    bootstrap: () => loadNativeGateBootstrap(input),
    publish: async () =>
      file(
        snapshot,
        await observe({
          installationId,
          hostServerId: serverId,
          devServerId,
          containerName: "demo-paseo-1",
          engineSocket: socket,
        }),
      ),
    boot: (value: string) => {
      started = value;
    },
    expose: (path: string | null) => {
      visible = path;
    },
    commands: () => readFile(log, "utf8"),
    async dispose() {
      fake.closeAllConnections();
      await new Promise<void>((resolve) => fake.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    },
  };
}

it("admits and refreshes native effects independently in two managed installations", async () => {
  const a = await fixture("first");
  const b = await fixture("second");
  try {
    expect(await a.bootstrap()).toEqual({ verifiedMachineHost: true });
    const delivery = await loadNativeArtifactTopology(a.input);
    if (!delivery) throw new Error("Expected a pinned native topology observer.");
    expect(await delivery(a.scratch)).toBe(false);
    await Promise.all([a.publish(), b.publish()]);
    expect(await delivery(a.scratch)).toBe(true);
    expect(await loadNativeGateBootstrap({ ...a.input, runningRuntime: b.runtime })).toEqual({
      verifiedMachineHost: true,
    });
    const [first, second] = await Promise.all([a.bootstrap(), b.bootstrap()]);
    if (!first.gateDocker || !first.nativeHeavySlot || !second.nativeHeavySlot) {
      throw new Error("The fixtures did not unlock their native slots.");
    }
    expect(first).not.toHaveProperty("machineSigner");
    expect(first).not.toHaveProperty("machineBatches");
    expect(await first.authorizeNativeGate?.([a.key])).toBe(true);
    const [releaseA, releaseB] = await Promise.all([
      first.nativeHeavySlot.tryReserveLocal(),
      second.nativeHeavySlot.tryReserveLocal(),
    ]);
    if (!releaseA || !releaseB) throw new Error("The two native queues interfered.");
    try {
      expect(await first.nativeHeavySlot.tryReserveLocal()).toBeNull();
      const boundary = createDockerGateBoundary({
        ...first.gateDocker,
        machine: "first/project",
        trackContainer: first.nativeHeavySlot.trackContainer,
      });
      const run = () =>
        boundary.run({ cwd: a.scratch, argv: ["fixture"], authorizeLaunch: async () => true });
      expect(await run()).toEqual({ exitCode: 0, stdout: "" });
      const before = await a.commands();
      expect(before).toContain("start\n");
      let authorizations = 0;
      expect(
        await boundary.run({
          cwd: a.scratch,
          argv: ["fixture"],
          async authorizeLaunch() {
            if (++authorizations === 2) a.boot("2026-11-28T12:01:00Z");
            return true;
          },
        }),
      ).toBeNull();
      const stale = await a.commands();
      expect(stale.slice(before.length)).toContain("create\n");
      expect(stale.slice(before.length)).not.toContain("start\n");
      expect(await run()).toBeNull();
      expect(await delivery(a.scratch)).toBe(false);
      expect(await a.commands()).toBe(stale);
      b.expose(b.key);
      await b.publish();
      expect(await second.authorizeNativeGate?.()).toBe(true);
      expect(await second.authorizeNativeGate?.([b.key])).toBe(false);
      b.expose(b.runtime);
      expect(await second.authorizeNativeGate?.()).toBe(false);
      expect(await b.commands()).toBe("");
    } finally {
      await Promise.all([releaseA(), releaseB()]);
    }
    await a.publish();
    expect(await first.authorizeNativeGate?.()).toBe(true);
    await first.nativeHeavySlot.recover();
    const again = await first.nativeHeavySlot.tryReserveLocal();
    expect(again).not.toBeNull();
    await again?.();
  } finally {
    await Promise.all([a.dispose(), b.dispose()]);
  }
}, 20_000);

it("keeps the independently pinned Host-only gate usable without Dev evidence", async () => {
  const host = await fixture("standalone", false);
  try {
    const native = await host.bootstrap();
    expect(native).toMatchObject({ verifiedGuestRoots: [] });
    const release = await native.nativeHeavySlot?.tryReserveLocal();
    expect(release).toBeTypeOf("function");
    await release?.();
    const certificate = await peerCertificate(host.root);
    await rm(join(host.input.paseoHome, "factory-gate-executor.json"));
    const delivery = await loadNativeArtifactTopology(host.input);
    expect(await delivery?.(host.scratch)).toBe(true);
    await writeFile(
      join(host.root, "factory-private-plan-peer.json"),
      JSON.stringify({
        installation: `${host.input.serverId}/project`,
        host: "127.0.0.1",
        port: await availablePort(),
        ca: certificate.cert,
        key: certificate.key,
        cert: certificate.cert,
        peers: {},
      }),
      { mode: 0o600 },
    );
    expect(await loadNativePrivatePlanPeer(host.input)).toMatchObject({
      installation: `${host.input.serverId}/project`,
    });
  } finally {
    await host.dispose();
  }
});

it("revokes managed Host peers when a Dev mount or a changed credential compromises custody", async () => {
  const a = await fixture("primary");
  const b = await fixture("claimant");
  const stop: Array<() => Promise<void>> = [];
  try {
    const [certificateA, certificateB] = await Promise.all([
      peerCertificate(a.root),
      peerCertificate(b.root),
    ]);
    const portA = await availablePort();
    const portB = await availablePort();
    const idA = `${a.input.serverId}/project`;
    const idB = `${b.input.serverId}/project`;
    const ca = certificateA.cert + certificateB.cert;
    const fileA = join(a.root, "factory-private-plan-peer.json");
    const fileB = join(b.root, "factory-private-plan-peer.json");
    const record = (
      installation: string,
      port: number,
      certificate: typeof certificateA,
      peers: object,
    ) =>
      JSON.stringify({
        installation,
        host: "127.0.0.1",
        port,
        ca,
        key: certificate.key,
        cert: certificate.cert,
        peers,
      });
    const originalA = record(idA, portA, certificateA, {
      [idB]: { origin: `https://127.0.0.1:${portB}`, fingerprint: certificateB.fingerprint },
    });
    const originalB = record(idB, portB, certificateB, {
      [idA]: { origin: `https://127.0.0.1:${portA}`, fingerprint: certificateA.fingerprint },
    });
    await Promise.all([
      writeFile(fileA, originalA, { mode: 0o600 }),
      writeFile(fileB, originalB, { mode: 0o600 }),
    ]);
    expect(await loadNativePrivatePlanPeer(a.input)).toBeUndefined();
    await Promise.all([a.publish(), b.publish()]);
    a.expose(fileA);
    expect(await loadNativePrivatePlanPeer(a.input)).toBeUndefined();
    a.expose(null);

    const ledgerDirectory = join(a.input.paseoHome, "factory", "lean");
    const ledger = join(ledgerDirectory, "project.json");
    await mkdir(ledgerDirectory, { recursive: true });
    await symlink(fileA, ledger);
    expect(await loadNativePrivatePlanPeer(a.input)).toBeUndefined();
    await rm(ledger);
    await writeFile(ledger, "inert ledger");
    await rm(join(b.runtime, "scripts", "heavy-job.mjs"));
    const [primary, claimant] = await Promise.all([
      loadNativePrivatePlanPeer(a.input),
      loadNativePrivatePlanPeer(b.input),
    ]);
    if (!primary || !claimant) throw new Error("The isolated native peers were not admitted.");
    let received = 0;
    stop.push(
      await primary.listen(async (peer) => {
        received++;
        return peer;
      }),
    );
    stop.push(await claimant.listen(async () => null));
    await expect(claimant.exchange(idA, { plan: "fixture" })).resolves.toEqual({
      authenticatedPeer: idA,
      payload: idB,
    });
    expect(received).toBe(1);

    a.expose(ledger);
    await expect(claimant.exchange(idA, { plan: "refused" })).rejects.toThrow();
    expect(received).toBe(1);
    expect(primary.hasPeer(idB)).toBe(false);
    a.expose(null);
    await expect(primary.exchange(idB, { plan: "still refused" })).resolves.toBeNull();
    await expect(claimant.exchange(idA, { plan: "listener closed" })).rejects.toThrow();

    const restarted = await loadNativePrivatePlanPeer(a.input);
    if (!restarted) throw new Error("The fixture could not restore custody.");
    stop.push(
      await restarted.listen(async () => {
        received++;
        a.expose(ledger);
        return { privatePlan: "cannot leave the Host" };
      }),
    );
    await expect(
      claimant.exchange(idA, { plan: "custody moved during handler" }),
    ).rejects.toThrow();
    expect(received).toBe(2);
    expect(restarted.hasPeer(idB)).toBe(false);

    await writeFile(fileB, originalB + "\n");
    await expect(claimant.exchange(idA, { plan: "changed local config" })).resolves.toBeNull();
    expect(claimant.hasPeer(idA)).toBe(false);
  } finally {
    await Promise.all(stop.map((dispose) => dispose()));
    await Promise.all([a.dispose(), b.dispose()]);
  }
}, 30_000);
