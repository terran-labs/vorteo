import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { artifactFixture, directoryLink } from "./test-utils/artifact-fixture.js";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import pino from "pino";
import { FactoryConfigV1Schema, type ReleaseRecipeV1 } from "@getpaseo/server/factory-lean";
import { createLeanHandlers, type LeanProjectRuntime } from "../handlers.js";
import { createLeanOwnerIngress } from "../owner-ingress.js";
import { createLeanStateStore } from "../state.js";
import type { OwnerApproval } from "../types.js";
import type { StoredAgentRecord } from "../../../agent/agent-storage.js";
import { InMemoryAgentTimelineStore } from "../../../agent/agent-timeline-store.js";
import type { AgentTimelineRow } from "../../../agent/agent-timeline-store-types.js";
import { createAgentSessionPort } from "../../../session-host/agent-session-port.js";
import { createAppliedSeqStore } from "../../../session-host/applied-store.js";
import { createSessionHostConnector } from "../../../session-host/connector.js";
import { startSessionHost } from "../../../session-host/host.js";
import {
  readFactoryCloseHost,
  readFactoryCloseIntent,
  rotateSessionHostToken,
  sessionHostPaths,
} from "../../../session-host/host-files.js";
import { ControlledSession } from "../../../test-utils/controlled-provider-session.js";
import type { PersistedWorkspaceRecord } from "../../../workspace-registry.js";
import {
  createDeliveryRuntimeRegistry,
  deliveryWaitAlert,
  pauseProjectDelivery,
} from "../delivery-runtime.js";
import {
  createDeliveryRunner,
  retirePausedDeliveryRunners,
  type DeliveryRunnerPort,
} from "./runner.js";
import {
  createContainerStepAdapter,
  createHostStepAdapter,
  createDeliveryCheckout,
  createVerifiedCheckout,
  readArtifactEvidence,
  type GitRunner,
  type SpawnRequest,
} from "./adapters.js";
import {
  createDeliveryExecutor,
  type DeliveryExecutor,
  type DeliveryRun,
  type DeliveryExecutorDeps,
  cancelUnstartedBetas,
  type BranchCommit,
  type DeliveryCheckoutPort,
  type DeliveryLedger,
  type DeliveryStepAdapter,
  type SideEffect,
  type DeliveryStepRequest,
  type HostGateRecord,
  type LifecycleStatus,
  type StepOutput,
} from "./executor.js";

const projectId = "mira";

function digestOf(artifact: string): string {
  return createHash("sha256").update(artifact).digest("hex");
}
const commit = "a".repeat(40);
const secret = "SECRET-TOKEN-do-not-store";
const fixture = FactoryConfigV1Schema.parse(
  JSON.parse(readFileSync(new URL("./mira-vorteo-factory.json", import.meta.url), "utf8")),
);
function recipeOf(config: typeof fixture): ReleaseRecipeV1 {
  if (!config.release) throw new Error("The Mira fixture has no release recipe.");
  return config.release;
}
const mira = recipeOf(fixture);
type StepName =
  | "releaseNumber"
  | "deployBeta"
  | "verifyBeta"
  | "promote"
  | "verifyStable"
  | "rollback"
  | "version"
  | "install"
  | "guard"
  | `gate:${string}`;
type Behavior = "hang-before-launch" | "wait-before-launch" | "hang-after-launch" | "exit-1" | "ok";

function commandOf(recipe: ReleaseRecipeV1, name: (typeof STEP_NAMES)[number]): string {
  const step: unknown = recipe.steps[name];
  if (typeof step !== "object" || step === null || !("run" in step)) return "";
  return typeof step.run === "string" ? step.run : "";
}

const STEP_NAMES = [
  "guard",
  "releaseNumber",
  "deployBeta",
  "verifyBeta",
  "promote",
  "verifyStable",
  "rollback",
] as const;

function stepNameOf(command: string): StepName {
  const step = STEP_NAMES.find((name) => commandOf(mira, name) === command);
  if (step) return step;
  if (command === mira.version?.run) return "version";
  if (command.startsWith("npm ci")) return "install";
  const gates = [...mira.gates.beta, ...mira.gates.stable];
  const gate = gates.find((candidate) => candidate.run === command);
  return gate ? `gate:${gate.name}` : "deployBeta";
}

interface Launch {
  step: StepName;
  command: string;
  env: Record<string, string>;
}

interface HarnessState {
  home: string;
  recipe: ReleaseRecipeV1;
  store: ReturnType<typeof createLeanStateStore>;
  now: Date;
  entered: StepName[];
  launches: Launch[];
  lifecycleRequests: number;
  lifecycleStatus: LifecycleStatus;
  betaCount: number;
  epoch: number | null;
  branchHead: string;
  branchCommits: BranchCommit[] | null;
  tags: string[];
  prepared: string[];
  pushes: number;
  sideEffects: SideEffect[];
  vetoPush: boolean;
  /** Overrides what the fingerprint and stable verify steps report; null reports the truth. */
  /** What the daemon reads from a frozen artifact now; changed to simulate tampering. */
  artifactSalt: string;
  depsTarget: string;
  depsLockfile: string;
  /** Applied when the promote deploy runs: simulates bytes changing during the release. */
  saltDuringDeploy: string | null;
  notifyFails: boolean;
  localTags: Record<string, string>;
  pushedTags: string[];
  refuseTags: boolean;
  loseRecordsResponse: boolean;
  interruptTagPush: boolean;
  loseTagReply: boolean;
  releaseLaunch(): void;
  gate(sha: string): HostGateRecord | null;
}

async function harness(recipe: ReleaseRecipeV1 = mira) {
  const home = await mkdtemp(path.join(tmpdir(), "lean-delivery-"));
  const h: HarnessState = {
    home,
    recipe,
    store: createLeanStateStore(home),
    now: new Date("2026-11-27T20:00:00Z"),
    entered: [],
    launches: [],
    lifecycleRequests: 0,
    lifecycleStatus: { kind: "pending" },
    betaCount: 0,
    epoch: 1,
    branchHead: commit,
    branchCommits: [],
    tags: [],
    prepared: [],
    pushes: 0,
    sideEffects: [],
    vetoPush: false,
    loseRecordsResponse: false,
    interruptTagPush: false,
    loseTagReply: false,
    artifactSalt: "",
    depsTarget: "/Users/owner/dev/Syn3h-factory/node_modules",
    depsLockfile: "lock-1",
    saltDuringDeploy: null,
    notifyFails: false,
    localTags: { "release-135": "old-release", "v26.11.2606": "old-calver" },
    pushedTags: [],
    refuseTags: false,
    releaseLaunch: () => undefined,
    gate: (sha) => ({
      commit: sha,
      trust: { passed: true, sha },
      verdict: { passed: true, sha },
      ownerOnly: { passed: true, sha },
    }),
  };

  function output(step: StepName, env: Record<string, string>): StepOutput {
    if (step === "releaseNumber") return { exitCode: 0, stdout: '{"number":"136"}\n' };
    if (step === "version") {
      return { exitCode: 0, stdout: `v26.11.27${String(h.betaCount + 1).padStart(2, "0")}\n` };
    }
    if (step === "verifyBeta") {
      h.betaCount++;
      const report = {
        version: `v26.11.27${String(h.betaCount).padStart(2, "0")}`,
        commit: env.VORTEO_RELEASE_COMMIT,
        artifact: `frozen-${h.betaCount}`,
      };
      return { exitCode: 0, stdout: `${secret}\n${JSON.stringify(report)}\n` };
    }
    if (step === "verifyStable") {
      const report = {
        version: env.VORTEO_RELEASE_TARGET_VERSION ?? env.VORTEO_RELEASE_VERSION,
        commit: null,
        artifact: env.VORTEO_RELEASE_ARTIFACT,
      };
      return { exitCode: 0, stdout: JSON.stringify(report) };
    }
    return { exitCode: 0, stdout: `deployed with ${secret}` };
  }

  function adapter(behave: Partial<Record<StepName, Behavior>> = {}): DeliveryStepAdapter {
    return {
      async run(input) {
        const step = stepNameOf(input.command);
        const behavior = behave[step] ?? "ok";
        h.entered.push(step);
        if (behavior === "hang-before-launch") return new Promise(() => undefined);
        if (behavior === "wait-before-launch") {
          await new Promise<void>((resolve) => {
            h.releaseLaunch = resolve;
          });
        }
        if (!(await input.authorizeLaunch())) return null;
        h.launches.push({ step, command: input.command, env: input.env });
        if (behavior === "hang-after-launch") return new Promise(() => undefined);
        if (behavior === "exit-1") return { exitCode: 1, stdout: "failed" };
        if (step === "promote" && h.saltDuringDeploy !== null) h.artifactSalt = h.saltDuringDeploy;
        if (step === "promote") {
          h.localTags["release-136"] = "new-release";
          h.localTags["v26.11.2701"] = "new-calver";
          h.localTags["m-factory-v26.11.2701"] = "milestone";
        }
        const result = output(step, input.env);
        await mkdir(path.dirname(input.outputPath), { recursive: true });
        await writeFile(input.outputPath, result.stdout);
        return result;
      },
    };
  }

  function checkoutPort(where: "host" | "container"): DeliveryCheckoutPort {
    return {
      path: where === "host" ? "/Users/owner/dev/Syn3h-factory" : "/home/paseo/dev/Syn3h-factory",
      links:
        where === "host"
          ? [{ name: "Syn3h-stable", target: "/REPLACE-WITH-PRIVATE-STABLE-DIRECTORY" }]
          : [],
      async prepare(input) {
        h.prepared.push(`${where}:${input.commit}`);
        return { head: input.commit };
      },
      blob: async () => "blob-1",
      async artifactEvidence(request) {
        return {
          digest: digestOf(`${request.artifact}${h.artifactSalt}`),
          dependencies: { target: h.depsTarget, lockfile: h.depsLockfile },
        };
      },
      async tags(patterns) {
        const matches = (name: string) =>
          patterns.some((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p));
        return Object.fromEntries(Object.entries(h.localTags).filter(([name]) => matches(name)));
      },
      async pushTags(request) {
        if (request.recovery?.tags.every(({ name }) => h.pushedTags.includes(name)))
          return { recovered: [...request.recovery.tags] };
        const tags = request.names.map((name) => ({ name, object: h.localTags[name] ?? "" }));
        if (!(await request.authorizePush(tags))) return { withheld: true };
        if (h.interruptTagPush) throw new Error("Interrupted before sending tags.");
        if (h.refuseTags) return { refused: "The origin refused the tags." };
        h.pushedTags.push(...request.names);
        if (h.loseTagReply) throw new Error("Tag reply lost.");
        return { pushed: tags };
      },
      async tag(name) {
        h.tags.push(name);
        return { tagged: true };
      },
      async commitRecords(request) {
        const built = { commit: "d".repeat(40), parent: request.expectedHead };
        const result = { ...built, paths: ["release-notes/betas.tsv"] };
        if (request.previousPush === built.commit) return { recovered: result };
        if (!(await request.authorizePush({ ...built, expectedHead: request.expectedHead }))) {
          return { withheld: true };
        }
        h.pushes++;
        if (h.loseRecordsResponse) throw new Error("Records response lost.");
        return result;
      },
    };
  }

  function executorDeps(
    behave: Partial<Record<StepName, Behavior>> = {},
    host: DeliveryStepAdapter | null = null,
  ): DeliveryExecutorDeps {
    const steps = adapter(behave);
    return {
      projectId,
      installation: "srv/mira",
      state: h.store,
      adapters: { host: host ?? steps, container: steps },
      deliveryCheckouts: { host: checkoutPort("host"), container: checkoutPort("container") },
      branch: { head: async () => h.branchHead, firstParent: async () => h.branchCommits },
      async authorizeSideEffect(effect) {
        h.sideEffects.push(effect);
        return !(effect.kind === "records-push" && h.vetoPush);
      },
      lifecycle: {
        async request() {
          h.lifecycleRequests++;
          return "request-1";
        },
        async status() {
          return h.lifecycleStatus;
        },
      },
      checks: null,
      recipeAt: async () => ({ recipe: h.recipe, error: null }),
      hostGate: async (sha) => h.gate(sha),
      fence: async () => h.epoch,
      async notify() {
        if (h.notifyFails) throw new Error("The push service is unavailable.");
      },
      logDir: path.join(home, "delivery-logs"),
      stepTimeoutMs: 60_000,
      now: () => h.now,
    };
  }

  function executor(
    behave: Partial<Record<StepName, Behavior>> = {},
    host: DeliveryStepAdapter | null = null,
    deliveryRunner?: DeliveryRunnerPort,
  ): DeliveryExecutor {
    return createDeliveryExecutor({ ...executorDeps(behave, host), deliveryRunner });
  }

  function count(step: StepName): number {
    return h.launches.filter((launch) => launch.step === step).length;
  }

  function pastNotice(): void {
    h.now = new Date(h.now.getTime() + 11 * 60_000);
  }

  return { h, executor, executorDeps, count, pastNotice, adapter };
}

type Harness = Awaited<ReturnType<typeof harness>>;

function waitRuntime(
  h: HarnessState,
  live: () => boolean,
  baseline: () => Promise<string | null>,
  verified: () => boolean,
) {
  return createDeliveryRuntimeRegistry()({
    projectId,
    installation: "srv/mira",
    repository: "test/mira",
    github: { rest: vi.fn() },
    state: createLeanStateStore(h.home),
    laneEpoch: async () => (live() ? 1 : null),
    readBaseline: baseline,
    now: () => h.now,
    ports: {
      adapters: {},
      deliveryCheckouts: {},
      checks: null,
      lifecycle: null,
      notify: vi.fn(),
      logDir: h.home,
      stepTimeoutMs: 1000,
      hostGate: async () => {
        if (verified()) return h.gate(commit);
        throw new Error("History temporarily unavailable");
      },
    },
    onError: vi.fn(),
  });
}

function approval(eventId: string, version: string): OwnerApproval {
  return {
    actionId: `owner-${eventId}`,
    eventId,
    version,
    words: "Ship it",
    at: "now",
  };
}

async function only(executor: DeliveryExecutor) {
  const run = (await executor.list()).at(-1);
  if (!run) throw new Error("No delivery run was queued.");
  return run;
}

async function latestRelease(t: Harness) {
  const event = (await t.h.store.read(projectId)).releases.at(-1);
  if (!event) throw new Error("No release was recorded.");
  return event;
}

async function shipBeta(t: Harness, executor: DeliveryExecutor, head = commit): Promise<void> {
  await executor.queueBeta({
    commit: head,
    number: "70",
    note: "batch",
    contents: [],
  });
  await executor.advance();
  t.pastNotice();
  await executor.advance();
}

async function deliverBeta(t: Harness, executor: DeliveryExecutor) {
  await shipBeta(t, executor);
  return latestRelease(t);
}

async function deliverProduction(t: Harness, executor: DeliveryExecutor) {
  const beta = await deliverBeta(t, executor);
  const production = (await t.h.store.read(projectId)).releases.filter((e) => e.kind !== "beta");
  await executor.queuePromote({
    eventId: beta.id,
    expectedProduction: production.at(-1)?.id ?? null,
    approval: approval(beta.id, beta.version),
    number: "70",
    note: "batch",
  });
  await executor.advance();
  return latestRelease(t);
}

function seen(t: Harness, list: "entered" | "launches"): StepName[] {
  return list === "entered" ? t.h.entered : t.h.launches.map((launch) => launch.step);
}

interface RestartCase {
  name: string;
  lifecycle?: boolean;
  first: Partial<Record<StepName, Behavior>>;
  /** What the first daemon is doing when it dies; null runs the first pass to completion. */
  waitFor: { step: StepName; list: "entered" | "launches" } | null;
  afterRestart?: (executor: DeliveryExecutor, t: Harness, runId: string) => Promise<void>;
  expected: {
    state: string;
    failure?: string;
    deployBeta: number;
    verifyBeta: number;
  };
}

const restartCases: RestartCase[] = [
  {
    name: "pending in the notice window",
    first: {},
    waitFor: null,
    expected: { state: "delivered", deployBeta: 1, verifyBeta: 1 },
  },
  {
    name: "running before the deploy launched",
    first: { deployBeta: "hang-before-launch" },
    waitFor: { step: "deployBeta", list: "entered" },
    expected: { state: "delivered", deployBeta: 1, verifyBeta: 1 },
  },
  {
    name: "running with the deploy launched: never deployed twice",
    first: { deployBeta: "hang-after-launch" },
    waitFor: { step: "deployBeta", list: "launches" },
    expected: {
      state: "failed",
      failure: "unknown",
      deployBeta: 1,
      verifyBeta: 0,
    },
  },
  {
    name: "running with the deploy launched, then the owner verifies only",
    first: { deployBeta: "hang-after-launch" },
    waitFor: { step: "deployBeta", list: "launches" },
    async afterRestart(executor, _t, runId) {
      await executor.advance();
      await executor.resolve(runId, {
        action: "verify-only",
        ownerAction: "owner-1",
      });
      await executor.advance();
    },
    expected: { state: "delivered", deployBeta: 1, verifyBeta: 1 },
  },
  {
    name: "awaiting a lifecycle approval",
    lifecycle: true,
    first: {},
    waitFor: null,
    async afterRestart(executor, t) {
      await executor.advance();
      expect((await only(executor)).state).toBe("awaiting-approval");
      t.h.lifecycleStatus = { kind: "completed" };
      await executor.advance();
    },
    expected: { state: "delivered", deployBeta: 0, verifyBeta: 1 },
  },
  {
    name: "verifying before the verify launched",
    first: { verifyBeta: "hang-before-launch" },
    waitFor: { step: "verifyBeta", list: "entered" },
    expected: { state: "delivered", deployBeta: 1, verifyBeta: 1 },
  },
  {
    name: "verifying with the verify launched, then the owner reruns it",
    first: { verifyBeta: "hang-after-launch" },
    waitFor: { step: "verifyBeta", list: "launches" },
    async afterRestart(executor, _t, runId) {
      await executor.resolve(runId, {
        action: "rerun",
        ownerAction: "owner-1",
      });
      await executor.advance();
    },
    expected: { state: "delivered", deployBeta: 1, verifyBeta: 2 },
  },
  {
    name: "delivered",
    first: {},
    waitFor: null,
    expected: { state: "delivered", deployBeta: 1, verifyBeta: 1 },
  },
  {
    name: "failed",
    first: { deployBeta: "exit-1" },
    waitFor: null,
    expected: {
      state: "failed",
      failure: "step-failed",
      deployBeta: 1,
      verifyBeta: 0,
    },
  },
];

describe("delivery executor", () => {
  it.each(restartCases)("resumes after a restart: $name", async (c) => {
    const lifecycleRecipe: ReleaseRecipeV1 = {
      ...mira,
      steps: { ...mira.steps, deployBeta: { lifecycle: "host-source-update" } },
    };
    const t = await harness(c.lifecycle ? lifecycleRecipe : mira);
    const first = t.executor(c.first);
    const queued = await first.queueBeta({
      commit,
      number: "70",
      note: "n",
      contents: [],
    });
    if (!("runId" in queued)) throw new Error(queued.refused);
    await first.advance();
    const noticeOnly = c.name.startsWith("pending");
    if (!noticeOnly) t.pastNotice();
    if (c.waitFor && !noticeOnly) {
      const { step, list } = c.waitFor;
      void first.advance();
      await vi.waitFor(() => expect(seen(t, list)).toContain(step));
    } else if (!noticeOnly) {
      await first.advance();
    }

    const second = t.executor();
    await second.resume();
    await second.advance();
    if (noticeOnly) {
      expect((await only(second)).state).toBe("pending");
      expect(t.h.launches).toEqual([]);
      t.pastNotice();
      await second.advance();
    }
    await c.afterRestart?.(second, t, queued.runId);
    await second.advance();

    const run = await only(second);
    expect(`${run.state}: ${run.failure?.reason}`).toMatch(new RegExp(`^${c.expected.state}`));
    expect(run.failure?.kind).toBe(c.expected.failure);
    expect(t.count("deployBeta")).toBe(c.expected.deployBeta);
    expect(t.count("verifyBeta")).toBe(c.expected.verifyBeta);
    expect(t.h.lifecycleRequests).toBe(c.lifecycle ? 1 : 0);
  });

  it.each([
    { name: "no owner approval", approve: () => null, refused: true },
    {
      name: "approval of another version",
      approve: (id: string) => approval(id, "v0"),
      refused: true,
    },
    {
      name: "approval of another release",
      approve: (_id: string, version: string) => approval("other", version),
      refused: true,
    },
    { name: "approval of that exact beta", approve: approval, refused: false },
  ])("promote with $name", async ({ approve, refused }) => {
    const t = await harness();
    const executor = t.executor();
    const beta = await deliverBeta(t, executor);
    const result = await executor.queuePromote({
      eventId: beta.id,
      expectedProduction: null,
      approval: approve(beta.id, beta.version),
      number: "70",
      note: "n",
    });
    await executor.advance();
    expect("refused" in result).toBe(refused);
    expect(t.count("promote")).toBe(refused ? 0 : 1);
    if (!refused) {
      const promote = t.h.launches.find((launch) => launch.step === "promote");
      expect(promote?.env.VORTEO_RELEASE_APPROVAL).toBe("Ship it");
      expect(promote?.env.VORTEO_RELEASE_ARTIFACT).toBe(beta.artifact);
      expect((await only(executor)).state).toBe("delivered");
    }
  });

  it.each([
    { name: "no merge gate record", gate: () => null },
    {
      name: "a verdict for another commit",
      gate: (sha: string) => ({
        commit: sha,
        trust: { passed: true, sha },
        verdict: { passed: true, sha: "b".repeat(40) },
        ownerOnly: { passed: true, sha },
      }),
    },
    {
      name: "an owner-only file change",
      gate: (sha: string) => ({
        commit: sha,
        trust: { passed: true, sha },
        verdict: { passed: true, sha },
        ownerOnly: { passed: false, sha },
      }),
    },
  ])("refuses a Host step with $name", async ({ gate }) => {
    const t = await harness();
    t.h.gate = gate;
    const executor = t.executor();
    await shipBeta(t, executor);
    const run = await only(executor);
    expect(run.state).toBe("failed");
    expect(run.failure?.kind).toBe("refused");
    expect(t.count("deployBeta")).toBe(0);
    expect(t.h.launches.map((launch) => launch.step)).not.toContain("deployBeta");
  });

  it.each(["read", "malformed", "compare", "historical read"] as const)(
    "times a failed prerequisite (%s) only with live authority and clears it on an idle verified pass",
    async (failure) => {
      const { h } = await harness();
      let live = true;
      let broken = true;
      let revoke = true;
      let reads = 0;
      const previous = "b".repeat(40);
      const fail = () => {
        if (revoke) live = false;
        throw new Error("unavailable");
      };
      const readBaseline = async () => {
        reads++;
        if (!broken) return commit;
        if (failure === "malformed") {
          if (revoke) live = false;
          return "invalid";
        }
        if (failure === "read" || (failure === "historical read" && reads === 3)) return fail();
        return commit;
      };
      const start = () =>
        createDeliveryRuntimeRegistry()({
          projectId,
          installation: "test",
          repository: "test/repo",
          github: {
            rest: async () =>
              broken
                ? fail()
                : {
                    status: 200,
                    body: { status: "ahead", merge_base_commit: { sha: previous } },
                  },
          },
          state: createLeanStateStore(h.home),
          laneEpoch: async () => (live ? 1 : null),
          readBaseline,
          now: () => h.now,
          ports: {
            adapters: {},
            deliveryCheckouts: {},
            checks: null,
            lifecycle: null,
            notify: vi.fn(),
            logDir: h.home,
            stepTimeoutMs: 1000,
            hostGate: async () => h.gate(commit),
          },
          onError: vi.fn(),
        });
      try {
        await h.store.mutate(projectId, ({ delivery }) => {
          if (failure === "historical read")
            Object.assign(delivery, { waitingForCommit: commit, waitingOn: "Missing evidence" });
          if (failure === "compare")
            delivery.receipts.push({
              jobId: "previous",
              kind: "cut-beta",
              commits: [previous],
              target: "test",
              verifiedAt: h.now.toISOString(),
              verification: "verified",
              outcome: "delivered",
              laneEpoch: 1,
              notesUrl: null,
            });
        });
        const first = start();
        const before = (await h.store.read(projectId)).delivery;
        await first.tick();
        expect((await h.store.read(projectId)).delivery).toEqual(before);
        live = true;
        revoke = false;
        reads = 0;
        await first.tick();
        expect(deliveryWaitAlert(await h.store.read(projectId))).toBeNull();
        first.stop();
        h.now = new Date(h.now.getTime() + 15 * 60_000);
        const restarted = start();
        reads = 0;
        await restarted.tick();
        expect(deliveryWaitAlert(await h.store.read(projectId))).toBeTruthy();
        broken = false;
        await restarted.tick();
        expect(deliveryWaitAlert(await h.store.read(projectId))).toBeNull();
        expect(await restarted.owner.executor.list()).toEqual([]);
      } finally {
        await rm(h.home, { recursive: true, force: true });
      }
    },
  );

  it("tracks the first observation of each delivery runner wait through restart", async () => {
    const { h, executor } = await harness();
    const start = () =>
      waitRuntime(
        h,
        () => true,
        async () => null,
        () => false,
      );
    const alert = async () => deliveryWaitAlert(await h.store.read(projectId));
    const minutes = (n: number) => {
      h.now = new Date(h.now.getTime() + n * 60_000);
    };
    try {
      const e = executor();
      await e.queueBeta({ commit, note: null, number: null, contents: [] });
      const original = await only(e);
      async function setWait(id: string, category?: DeliveryRun["runnerWait"]) {
        await h.store.mutate(projectId, ({ delivery }) => {
          const run: DeliveryRun = {
            ...original,
            id,
            state: "running",
            runnerRequired: true,
            runnerWait: category,
          };
          delivery.runs = { [id]: run };
          delivery.lock = {
            holder: { kind: "executor", installation: "srv/mira" },
            job: {
              id,
              kind: "cut-beta",
              commits: [commit],
              releaseEventId: null,
              ownerAction: null,
            },
            takenAt: h.now.toISOString(),
            expiresAt: new Date(h.now.getTime() + 3_600_000).toISOString(),
            laneEpoch: 1,
          };
        });
      }
      await setWait(original.id, "account");
      const first = start();
      await first.tick();
      minutes(10);
      await first.tick();
      first.stop();
      const restarted = start();
      minutes(5);
      await restarted.tick();
      const accountAlert = await alert();
      expect(accountAlert).toBeTruthy();
      await setWait(original.id, "notes");
      const baselineAlert = await alert();
      expect(baselineAlert).toBeTruthy();
      expect(baselineAlert).not.toBe(accountAlert);
      await restarted.tick();
      minutes(15);
      await restarted.tick();
      expect(await alert()).not.toBe(baselineAlert);
      await setWait("second-run", "notes");
      expect(await alert()).toBe(baselineAlert);
      await restarted.tick();
      minutes(14);
      await restarted.tick();
      expect(await alert()).toBe(baselineAlert);
      await setWait("second-run", "close");
      await restarted.tick();
      minutes(15);
      await restarted.tick();
      expect(await alert()).not.toBe(baselineAlert);
      await setWait("second-run");
      await restarted.tick();
      expect(await alert()).toBe(baselineAlert);
      expect((await h.store.read(projectId)).delivery).not.toHaveProperty("runnerWaitTimer");
    } finally {
      await rm(h.home, { recursive: true, force: true });
    }
  });

  it.each(["baseline", "historical commit"] as const)(
    "persists and clears an overdue delivery wait for a %s",
    async (subject) => {
      const { h } = await harness();
      let live = true;
      let recovered = false;
      const historical = subject === "historical commit";
      if (historical) {
        // Resume the recorded historical wait left by an earlier daemon.
        await h.store.mutate(projectId, ({ delivery }) => {
          Object.assign(delivery, { waitingOn: "Missing evidence", waitingForCommit: commit });
        });
      }
      const start = () =>
        waitRuntime(
          h,
          () => live,
          async () => (historical || recovered ? commit : null),
          () => recovered,
        );
      const alert = async () => deliveryWaitAlert(await h.store.read(projectId));
      try {
        const first = start();
        await first.tick();
        expect(await alert()).toBeNull();
        first.stop();
        const restarted = start();
        h.now = new Date(h.now.getTime() + 15 * 60_000);
        live = false;
        const before = await h.store.read(projectId);
        await restarted.tick();
        expect(await h.store.read(projectId)).toEqual(before);
        live = true;
        await restarted.tick();
        expect(await alert()).toBeTruthy();
        if (historical) expect(await alert()).toContain(commit.slice(0, 12));
        const escalated = await h.store.read(projectId);
        await restarted.tick();
        expect(await h.store.read(projectId)).toEqual(escalated);
        recovered = true;
        await restarted.tick();
        expect(await alert()).toBeNull();
      } finally {
        await rm(h.home, { recursive: true, force: true });
      }
    },
  );

  it("holds an unfinished linked release across restart when directory identity was lost or changed", async () => {
    const t = await harness();
    const deps = t.executorDeps();
    const host = deps.deliveryCheckouts.host;
    if (!host) throw new Error("Expected the Host checkout fixture.");
    const linked = (identity: string | undefined, ports = deps) =>
      createDeliveryExecutor({
        ...ports,
        deliveryCheckouts: {
          ...ports.deliveryCheckouts,
          host: { ...host, artifactDirectoryIdentity: identity },
        },
      });
    try {
      const legacy = linked(undefined);
      await legacy.queueBeta({ commit, number: "7", note: null, contents: [] });
      const original = linked("original-directory");
      await original.advance();
      const old = await only(original);
      expect(old.waitingOn).toContain("private artifact directory");
      expect(old.noticeSentAt).toBeNull();
      expect(await original.hold(old.id, "Fixture held the legacy run")).toEqual({
        cancelled: true,
      });
      await original.queueBeta({ commit, number: "8", note: null, contents: [] });
      const swapped = linked("replacement-directory");
      await swapped.advance();
      const runs = await swapped.list();
      expect(runs[1]).toMatchObject({
        artifactDirectoryIdentity: "original-directory",
        state: "pending",
        receipts: {},
        noticeSentAt: null,
      });
      expect(runs[1].waitingOn).toContain("private artifact directory");
      expect(t.h.prepared).toEqual([]);
      expect(t.h.launches).toEqual([]);
      await linked("original-directory").advance();
      expect((await original.list())[1].noticeSentAt).not.toBeNull();
      t.pastNotice();
      const adapter = t.adapter();
      const waiting = t.executorDeps(
        {},
        {
          async run(request) {
            if (stepNameOf(request.command) !== "deployBeta") return adapter.run(request);
            return null;
          },
        },
      );
      await linked("original-directory", waiting).advance();
      expect((await original.snapshot()).active?.state).toBe("running");
      await swapped.advance();
      const blocked = await swapped.snapshot();
      expect(blocked.needsOwner?.failure).toMatchObject({ kind: "refused" });
      expect(blocked.needsOwner?.receipts.deploy).toBeUndefined();
      expect(blocked.resolve).toEqual({ rerun: false, verifyOnly: false, abandon: true });
      const blockedId = blocked.needsOwner?.id;
      if (!blockedId) throw new Error("Expected the held run.");
      expect(
        await swapped.resolve(blockedId, { action: "rerun", ownerAction: "fixture" }),
      ).toHaveProperty("refused");
      expect(
        await swapped.resolve(blockedId, { action: "abandon", ownerAction: "fixture" }),
      ).toEqual({ resolved: true });
      expect((await swapped.snapshot()).needsOwner).toBeNull();
    } finally {
      await rm(t.h.home, { recursive: true, force: true });
    }
  });

  it("retries read-only verification evidence after restart without repeating either command", async () => {
    const recipe = structuredClone(mira);
    recipe.steps.verifyBeta.where = "host";
    const t = await harness(recipe);
    const deps = t.executorDeps();
    const original = deps.recipeAt;
    const originalGate = deps.hostGate;
    const host = deps.deliveryCheckouts.host!;
    const readArtifact = host.artifactEvidence;
    let readOutage = true;
    let artifactOutage = true;
    let gateOutage = true;
    deps.hostGate = async (sha) => {
      const gate = await originalGate(sha);
      return gate && t.count("deployBeta") && gateOutage
        ? { ...gate, retryable: true, reason: "History temporarily unavailable." }
        : gate;
    };
    deps.recipeAt = async (sha) =>
      t.count("verifyBeta") && readOutage
        ? { recipe: null, error: "Recipe temporarily unavailable.", retryable: true }
        : original(sha);
    host.artifactEvidence = async (request) => {
      if (artifactOutage) throw new Error("Read temporarily unavailable.");
      return readArtifact(request);
    };
    const executor = createDeliveryExecutor(deps);
    await executor.queueBeta({ commit, number: "7", note: null, contents: [] });
    await executor.advance();
    t.pastNotice();
    await executor.advance();
    expect(await only(executor)).toMatchObject({
      state: "verifying",
      waitingOn: "History temporarily unavailable.",
      receipts: { deploy: { status: "succeeded" } },
    });
    expect(t.count("verifyBeta")).toBe(0);
    gateOutage = false;
    await expect(executor.advance()).rejects.toThrow("Recipe temporarily unavailable.");
    const pending = await only(executor);
    expect(pending).toMatchObject({
      state: "verifying",
      receipts: { deploy: { status: "succeeded" }, verify: { status: "succeeded" } },
      report: { commit, artifact: "frozen-1" },
    });
    readOutage = false;
    const restarted = createDeliveryExecutor(deps);
    await restarted.resume();
    await expect(restarted.advance()).rejects.toThrow("Read temporarily unavailable.");
    expect(await only(restarted)).toEqual(pending);
    artifactOutage = false;
    await restarted.advance();
    expect(await only(restarted)).toMatchObject({
      state: "delivered",
      artifactEvidence: { digest: digestOf("frozen-1") },
    });
    expect(t.count("deployBeta")).toBe(1);
    expect(t.count("verifyBeta")).toBe(1);
  });

  it("offers owner verify-only after a refused verification without launching a second deploy", async () => {
    const recipe = structuredClone(mira);
    recipe.steps.verifyBeta.where = "host";
    const t = await harness(recipe);
    const deps = t.executorDeps();
    const readGate = deps.hostGate;
    let blocked = true;
    deps.hostGate = async (sha) => {
      const current = await readGate(sha);
      return current && blocked && t.count("deployBeta")
        ? { ...current, verdict: { passed: false, sha }, reason: "Verification was refused." }
        : current;
    };
    const first = createDeliveryExecutor(deps);
    await shipBeta(t, first);
    const run = await only(first);
    expect(run).toMatchObject({
      state: "failed",
      receipts: { deploy: { status: "succeeded" } },
      failure: { kind: "refused", reason: "Verification was refused." },
    });
    expect(t.count("deployBeta")).toBe(1);
    expect(t.count("verifyBeta")).toBe(0);
    const restarted = createDeliveryExecutor(deps);
    await restarted.resume();
    const runtime = {
      state: t.h.store,
      holdsIntake: async () => true,
      status: async () => ({
        projectId,
        mode: "lean",
        installation: deps.installation,
        revision: 1,
        lanes: [],
        issues: [],
        escalations: [],
        alerts: [],
      }),
    } as LeanProjectRuntime;
    const handlers = createLeanHandlers(
      () => runtime,
      () => t.h.now,
      {
        delivery: () => ({ executor: restarted, ready: async () => true }),
        ownerIngressReady: async () => true,
      },
    );
    const view = await handlers.invokeSocket(
      "factory.lean.view",
      { projectId },
      {
        principalId: "owner",
        credential: "password",
      },
    );
    expect(view).toMatchObject({
      delivery: {
        jobId: run.id,
        state: "failed",
        resolve: { verifyOnly: true, rerun: true, abandon: true },
      },
    });
    const installationId = "00000000-0000-4000-8000-000000000017";
    const serverId = "srv";
    const token = "x".repeat(43);
    const ingress = createLeanOwnerIngress({
      installationId,
      serverId,
      handlers,
      localOrigins: new Set(),
      sessions: {
        expiresAt: (candidate) =>
          candidate === token ? new Date(Date.now() + 30_000).toISOString() : null,
      },
    });
    const request = {
      installationId,
      serverId,
      action: {
        method: "factory.lean.delivery.resolve",
        input: { projectId, jobId: run.id, action: "verify-only" },
      },
    };
    await expect(ingress(undefined, request)).resolves.toMatchObject({ status: 401 });
    blocked = false;
    await expect(ingress(`Bearer ${token}`, request)).resolves.toEqual({
      status: 200,
      body: { output: { resolved: true } },
    });
    await restarted.advance();
    expect(await only(restarted)).toMatchObject({
      state: "delivered",
      receipts: { deploy: run.receipts.deploy, verify: { status: "succeeded" } },
    });
    expect(t.count("deployBeta")).toBe(1);
    expect(t.count("verifyBeta")).toBe(1);
  });

  it("passes hostile values only through the environment and keeps output out of the ledger", async () => {
    const t = await harness();
    const executor = t.executor();
    const number = `1"; touch /tmp/pwned; echo "`;
    const note = "$(rm -rf ~) `id` ${HOME}";
    await executor.queueBeta({ commit, number, note, contents: [] });
    await executor.advance();
    t.pastNotice();
    await executor.advance();

    const deploy = t.h.launches.find((launch) => launch.step === "deployBeta");
    expect(deploy?.command).toBe(commandOf(mira, "deployBeta"));
    expect(deploy?.env.VORTEO_RELEASE_NUMBER).toBe(number);
    expect(deploy?.env.VORTEO_RELEASE_NOTE).toBe(note);
    expect((await only(executor)).state).toBe("delivered");

    const ledger = await readFile(
      path.join(t.h.home, "factory", "lean", `${projectId}.json`),
      "utf8",
    );
    expect(ledger).not.toContain(secret);
    const logs = await readdir(path.join(t.h.home, "delivery-logs"));
    const log = await readFile(path.join(t.h.home, "delivery-logs", logs[0]), "utf8");
    expect(log).toContain(secret);

    const placeholder: ReleaseRecipeV1 = {
      ...mira,
      steps: { ...mira.steps, deployBeta: { run: "tools/ship.sh {version}" } },
    };
    const legacy = await harness(placeholder);
    await shipBeta(legacy, legacy.executor());
    expect(legacy.count("deployBeta")).toBe(0);
  });

  it("lets the owner's rollback cancel a pending beta and wait behind a running one", async () => {
    const t = await harness();
    const executor = t.executor({});
    const earlier = await deliverProduction(t, executor);
    const current = await deliverProduction(t, executor);
    const oldBeta = (await t.h.store.read(projectId)).releases.find(
      (event) => event.kind === "beta",
    );
    if (!oldBeta) throw new Error("Expected an accepted beta for the earlier release");
    await expect(
      executor.queuePromote({
        eventId: oldBeta.id,
        expectedProduction: current.id,
        approval: approval(oldBeta.id, oldBeta.version),
        number: null,
        note: null,
      }),
    ).resolves.toHaveProperty(
      "refused",
      "Choose a beta released after the beta currently in production.",
    );
    const rollback = {
      targetEventId: earlier.id,
      expectedProduction: current.id,
      approval: approval(earlier.id, earlier.version),
      target: "release-69",
    };

    const pending = await executor.queueBeta({
      commit,
      number: "72",
      note: "n",
      contents: [],
    });
    const cancelling = await executor.queueRollback(rollback);
    expect(cancelling).toMatchObject({
      cancelled: ["runId" in pending ? pending.runId : ""],
    });
    await executor.advance();
    expect((await only(executor)).state).toBe("delivered");

    const hanging = t.executor({ deployBeta: "hang-after-launch" });
    const beta = await hanging.queueBeta({
      commit,
      number: "73",
      note: "n",
      contents: [],
    });
    await hanging.advance();
    t.pastNotice();
    void hanging.advance();
    await vi.waitFor(() => expect(t.count("deployBeta")).toBe(3));
    const latest = await latestRelease(t);
    const behind = await hanging.queueRollback({
      ...rollback,
      targetEventId: current.id,
      expectedProduction: latest.id,
      approval: approval(current.id, current.version),
    });
    expect(behind).toMatchObject({ behind: "runId" in beta ? beta.runId : "" });
    expect(t.count("rollback")).toBe(1);
  });
  it("orders a newer beta against the live build after delayed promotion and rollback", async () => {
    const t = await harness();
    const executor = t.executor({});
    const betaA = await deliverBeta(t, executor);
    const later = "b".repeat(40);
    t.h.branchHead = later;
    await shipBeta(t, executor, later);
    const betaB = await latestRelease(t);
    function promote(
      beta: Awaited<ReturnType<typeof deliverBeta>>,
      expectedProduction: string | null,
    ) {
      return executor.queuePromote({
        eventId: beta.id,
        expectedProduction,
        approval: approval(beta.id, beta.version),
        number: "70",
        note: "batch",
      });
    }
    await expect(promote(betaA, null)).resolves.toHaveProperty("runId");
    await executor.advance();
    const productionA = await latestRelease(t);
    expect(productionA).toMatchObject({ kind: "promote", commit, artifact: betaA.artifact });
    expect(t.h.prepared.at(-1)).toBe(`host:${commit}`);
    expect(Date.parse(betaB.at)).toBeLessThanOrEqual(Date.parse(productionA.at));
    await expect(promote(betaB, productionA.id)).resolves.toHaveProperty("runId");
    await executor.advance();
    const productionB = await latestRelease(t);
    t.h.branchHead = "c".repeat(40);
    await expect(
      executor.queueRollback({
        targetEventId: productionA.id,
        expectedProduction: productionB.id,
        approval: approval(productionA.id, productionA.version),
        target: "release-70",
      }),
    ).resolves.toHaveProperty("runId");
    await executor.advance();
    const restoredA = await latestRelease(t);
    expect(restoredA).toMatchObject({ kind: "rollback", version: betaA.version });
    expect(t.h.prepared.at(-1)).toBe(`host:${later}`);
    expect(t.h.launches.find(({ step }) => step === "rollback")?.env).toMatchObject({
      VORTEO_RELEASE_COMMIT: later,
      VORTEO_RELEASE_ARTIFACT: betaA.artifact,
    });
    await expect(promote(betaB, productionA.id)).resolves.toHaveProperty(
      "refused",
      expect.stringContaining("Production changed"),
    );
    await expect(promote(betaB, restoredA.id)).resolves.toHaveProperty("runId");
  });

  it.each(["artifact", "release-number", "none"] as const)(
    "restores a never-promoted beta only when the pinned recipe can restore it (%s)",
    async (mode) => {
      const recipe = structuredClone(mira);
      if (mode === "none") recipe.steps.rollback.kind = "none";
      else recipe.steps.rollback.target = mode;
      const t = await harness(recipe);
      const executor = t.executor({});
      const earlier = await deliverBeta(t, executor);
      const current = await deliverProduction(t, executor);
      const request = {
        targetEventId: earlier.id,
        expectedProduction: current.id,
        approval: approval(earlier.id, earlier.version),
      };
      await expect(
        executor.queueRollback({ ...request, expectedProduction: earlier.id }),
      ).resolves.toHaveProperty("refused", expect.stringContaining("Production changed"));
      const beforeTags = structuredClone({
        local: t.h.localTags,
        created: t.h.tags,
        pushed: t.h.pushedTags,
      });
      const result = await executor.queueRollback(request);
      if (mode !== "artifact") {
        expect(result).toHaveProperty(
          "refused",
          expect.stringMatching(/cannot restore|does not support rollback/),
        );
        expect(t.count("rollback")).toBe(0);
        return;
      }
      expect(result).toHaveProperty("runId");
      await executor.advance();
      expect(await latestRelease(t)).toMatchObject({
        kind: "rollback",
        version: earlier.version,
        artifact: earlier.artifact,
      });
      expect(t.h.launches.find(({ step }) => step === "rollback")?.env).toMatchObject({
        VORTEO_RELEASE_TARGET: earlier.artifact,
        VORTEO_RELEASE_ARTIFACT: earlier.artifact,
      });
      expect({ local: t.h.localTags, created: t.h.tags, pushed: t.h.pushedTags }).toEqual(
        beforeTags,
      );
    },
  );
  it("bounds rollback preparation, ignores late notes, and retries only after verified closure", async () => {
    const recipe = structuredClone(mira);
    recipe.steps.rollback.target = "artifact";
    const t = await harness(recipe);
    const initial = t.executor();
    const earlier = await deliverBeta(t, initial);
    const current = await deliverProduction(t, initial);
    const late = Promise.withResolvers<void>();
    let attempts = 0;
    let closureReady = false;
    const preparation = vi.fn<DeliveryRunnerPort["prepare"]>(async (input) => {
      attempts++;
      if (attempts === 2) await late.promise;
      else {
        expect(await input.authorizeOpen()).toBe(true);
        expect(await input.authorizeProviderCreate()).toBe(true);
        expect(await input.authorizeFirstTurn()).toBe(true);
      }
      if (attempts === 1) return { kind: "waiting", reason: "Waiting for notes." };
      return {
        kind: "ready",
        agentId: input.binding.agentId,
        notes: {
          ready: true,
          summary: "Rollback",
          notes: attempts === 2 ? "Late notes" : "Fresh notes",
        },
      };
    });
    const close = vi.fn(async () => closureReady);
    const port: DeliveryRunnerPort = {
      choose: async () => ({
        account: "claude:fixture",
        accountDefinition: "fixture",
        providerType: "claude",
        profileId: null,
      }),
      prepare: preparation,
      close,
    };
    const first = t.executor({}, null, port);
    const queued = await first.queueRollback({
      targetEventId: earlier.id,
      expectedProduction: current.id,
      approval: approval(earlier.id, earlier.version),
    });
    if ("refused" in queued) throw new Error(queued.refused);
    await first.advance();
    const waiting = await only(first);
    const deadline = Date.parse(waiting.rollbackPreparationDeadline!);
    expect(deadline).toBe(t.h.now.getTime() + 15 * 60_000);
    t.h.now = new Date(deadline - 100);
    await first.advance();
    const timedOut = await only(first);
    expect(timedOut).toMatchObject({
      state: "failed",
      rollbackPreparationTimeout: { effects: "none", runnerClosure: "unknown" },
      failure: { kind: "refused", reason: expect.stringContaining("No release command started") },
      runner: { agentId: waiting.runner?.agentId, closedAt: null },
      notes: null,
    });
    expect(close).not.toHaveBeenCalled();
    expect(t.count("rollback")).toBe(0);
    late.resolve();
    await vi.waitFor(async () => {
      await first.advance();
      expect(close).toHaveBeenCalled();
    });
    expect(await only(first)).toEqual(timedOut);
    t.h.now = new Date(deadline + 60_000);
    const restarted = t.executor({}, null, port);
    await restarted.resume();
    expect(await only(restarted)).toEqual(timedOut);
    expect((await restarted.snapshot()).resolve).toEqual({
      rerun: false,
      verifyOnly: false,
      abandon: false,
    });
    const retry = { action: "rerun", ownerAction: "owner-retry" } as const;
    await expect(restarted.resolve(queued.runId, retry)).resolves.toHaveProperty(
      "refused",
      expect.stringContaining("verify the previous Delivery runner closed"),
    );
    await expect(
      restarted.resolve(queued.runId, { ...retry, action: "abandon" }),
    ).resolves.toHaveProperty("refused");
    closureReady = true;
    await vi.waitFor(async () => {
      await restarted.advance();
      expect(await only(restarted)).toMatchObject({
        rollbackPreparationTimeout: { effects: "none", runnerClosure: "observed" },
        runner: { agentId: waiting.runner?.agentId, closedAt: expect.any(String) },
      });
    });
    expect(t.count("rollback")).toBe(0);
    expect((await restarted.snapshot()).resolve).toEqual({
      rerun: true,
      verifyOnly: false,
      abandon: true,
    });
    // A newly observed production release invalidates the earlier approval even after closure.
    await t.h.store.mutate(projectId, (ledger) => {
      ledger.releases.push({ ...current, id: "intervening-production" });
    });
    await expect(restarted.resolve(queued.runId, retry)).resolves.toHaveProperty(
      "refused",
      expect.stringContaining("Production changed"),
    );
    expect((await restarted.snapshot()).resolve.rerun).toBe(false);
    expect(t.count("rollback")).toBe(0);
    await t.h.store.mutate(projectId, (ledger) => {
      ledger.releases.pop();
    });
    await expect(restarted.resolve(queued.runId, retry)).resolves.toEqual({ resolved: true });
    await restarted.advance();
    const restored = await only(restarted);
    expect(restored).toMatchObject({
      state: "delivered",
      notes: "Fresh notes",
      releaseEventId: earlier.id,
      expectedProduction: current.id,
    });
    expect(restored.runner?.agentId).not.toBe(waiting.runner?.agentId);
    expect(t.count("rollback")).toBe(1);
    await restarted.advance();
    expect(t.count("rollback")).toBe(1);
  });

  it("fails the beta at a failed gate before anything deploys and records the failure", async () => {
    const t = await harness();
    await shipBeta(t, t.executor({ "gate:unit suite": "exit-1" }));
    const run = await only(t.executor());
    expect(run.failure?.kind).toBe("step-failed");
    expect(t.count("deployBeta")).toBe(0);
    expect(t.count("gate:tools suite")).toBe(0);
    const failed = await latestRelease(t);
    expect(failed.kind).toBe("failed");
    expect(failed.gates.map((gate) => gate.result)).toEqual(["pass", "fail", "not-run"]);
  });

  // This fixture uses the native runner's POSIX workspace custody check.
  it
    .skipIf(process.platform === "win32")
    .each([
      "registered",
      "uncertain",
      "first turn",
      "legacy open",
      "confirmed turn",
      "pre-provider pause",
    ] as const)("reconciles a %s Delivery launch through the runtime registry", async (outcome) => {
    const t = await harness();
    const repository = "fixture/project";
    const at = () => t.h.now.toISOString();
    const notes = { ready: true, summary: "Smoother jumps", notes: "Jump movement is smoother." };
    const workspaces = new Map<string, PersistedWorkspaceRecord>();
    let stored: StoredAgentRecord | null = null;
    function updateStored(changes: Partial<StoredAgentRecord>) {
      if (!stored) throw new Error("The fixture session was not registered.");
      stored = { ...stored, ...changes };
    }
    let live: ReturnType<Parameters<typeof createDeliveryRunner>[0]["agentManager"]["getAgent"]> =
      null;
    const timeline: AgentTimelineRow[] = [];
    let interruptedBeforeProvider = false;
    const preProviderInterruption = new Error("Interrupted before calling Agent Manager.");
    const choose = vi.fn(async () => ({
      account: "claude:fixture",
      accountDefinition: "fixture-account",
      profileId: null,
      providerType: "claude",
    }));
    const createAgent = vi.fn<Parameters<typeof createDeliveryRunner>[0]["createAgent"]>(
      async (input) => {
        if (input.kind !== "session" || !input.agentId)
          throw new Error("The composition did not request a bound Delivery session.");
        const { agentId, config, workspaceId } = input;
        if (outcome === "uncertain") throw new Error("Creation outcome unavailable.");
        expect(config.toolAccess).toBe("none");
        expect(input.initialPrompt).toBeUndefined();
        live = {
          workspaceId,
          provider: config.provider,
          config,
          currentModeId: "default",
          lifecycle: "idle",
          session: null,
        };
        stored = {
          id: agentId,
          cwd: config.cwd,
          provider: config.provider,
          workspaceId,
          factoryRunnerProjectId: projectId,
          config: { ...config, modeId: "default", toolAccess: "none" },
          createdAt: at(),
          updatedAt: at(),
          labels: input.labels,
          lastStatus: "idle",
        };
        await input.onCreated?.({ agentId, createdWorktree: null });
        throw new Error("Registration succeeded but the creation reply was lost.");
      },
    );
    const makeRunner = () =>
      createDeliveryRunner({
        projectId,
        repository,
        paseoHome: t.h.home,
        choose,
        createAgent,
        verifyAccount: async ({ accountDefinition }) => accountDefinition === "fixture-account",
        now: () => t.h.now,
        workspaces: {
          get: async (id) => workspaces.get(id) ?? null,
          async upsert(workspace) {
            workspaces.set(workspace.workspaceId, workspace);
          },
        },
        agentStorage: { get: async (id) => (stored?.id === id ? stored : null) },
        agentManager: {
          getAgent: (id) => (stored?.id === id ? live : null),
          getPaseoToolPolicy: () => ({ enabled: false }),
          getTimelineRows: async () => timeline,
          async fetchSavedTimeline(id, options) {
            const saved = new InMemoryAgentTimelineStore();
            saved.initialize(id, { rows: timeline, epoch: "fixture" });
            return saved.fetch(id, options);
          },
          hasInFlightRun: () => false,
          cancelAgentRun: vi.fn(),
          async closeAgent() {
            live = null;
          },
          async archiveSnapshot(id, archivedAt) {
            if (!stored || stored.id !== id) throw new Error("The fixture session disappeared.");
            stored = { ...stored, archivedAt, lastStatus: "closed" };
            return stored;
          },
          reserveFactoryWorkspace: vi.fn(),
          trackFactoryHostRunner: vi.fn(),
          async withFactoryDeliveryCreate(_id, authorize, create) {
            if (!interruptedBeforeProvider) {
              interruptedBeforeProvider = true;
              throw preProviderInterruption;
            }
            if (!(await authorize())) throw new Error("The provider call was withheld.");
            return create();
          },
          async startFactoryDeliveryPrompt(agentId, prompt, _restore, authorize) {
            if (!(await authorize())) return false;
            if (outcome === "first turn") throw new Error("First prompt response lost.");
            timeline.push(
              {
                seq: 1,
                timestamp: at(),
                item: {
                  type: "user_message",
                  text: prompt,
                  origin: "agent",
                  clientMessageId: agentId,
                },
              },
              {
                seq: 2,
                timestamp: at(),
                item: { type: "assistant_message", text: JSON.stringify(notes) },
              },
            );
            if (outcome === "confirmed turn") throw new Error("First prompt response lost.");
            return true;
          },
        },
      });
    const raw = Buffer.from(JSON.stringify(fixture));
    const digest = createHash("sha1").update(`blob ${raw.length}\0`).update(raw).digest("hex");
    const tree = "1".repeat(40);
    const githubTree = "2".repeat(40);
    const routes = new Map<string, unknown>([
      ["", { full_name: repository, default_branch: "main" }],
      ["/git/ref/heads/main", { ref: "refs/heads/main", object: { sha: commit } }],
      [`/git/commits/${commit}`, { sha: commit, tree: { sha: tree } }],
      [
        `/git/trees/${tree}`,
        {
          sha: tree,
          truncated: false,
          tree: [{ path: ".github", mode: "040000", type: "tree", sha: githubTree }],
        },
      ],
      [
        `/git/trees/${githubTree}`,
        {
          sha: githubTree,
          truncated: false,
          tree: [{ path: "vorteo-factory.json", mode: "100644", type: "blob", sha: digest }],
        },
      ],
      [
        `/git/blobs/${digest}`,
        { sha: digest, encoding: "base64", content: raw.toString("base64") },
      ],
    ]);
    const onError = vi.fn();
    const deps = t.executorDeps();
    const registry = createDeliveryRuntimeRegistry();
    const makeRuntime = () =>
      registry({
        projectId,
        installation: deps.installation,
        repository,
        deliveryRunner: makeRunner(),
        github: {
          async rest(method, route) {
            expect(method).toBe("GET");
            const body = routes.get(route.slice(`repos/${repository}`.length));
            if (!body) throw new Error(`Unexpected GitHub request ${route}`);
            return { status: 200, body };
          },
        },
        state: t.h.store,
        now: deps.now,
        laneEpoch: deps.fence,
        readBaseline: async () => commit,
        ports: { ...deps, hostGate: async (head) => t.h.gate(head) },
        onError,
      });
    const runtime = makeRuntime();
    const { executor } = runtime.owner;
    const queued = await executor.queueBeta({
      commit,
      number: null,
      note: null,
      contents: [{ pr: 12, issue: 3, title: "Raw PR title" }],
    });
    if (!("runId" in queued)) throw new Error(queued.refused);
    await vi.waitFor(async () => {
      runtime.tick();
      expect((await only(executor)).noticeSentAt).toBe(at());
    });
    expect(createAgent).not.toHaveBeenCalled();
    // A tick joins a pass that is still running, so let the notice's pass end first.
    await runtime.tick();
    t.pastNotice();
    runtime.tick();
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledExactlyOnceWith(preProviderInterruption),
    );
    const interrupted = (await only(executor)).runner!;
    expect(interrupted.openAttemptedAt).not.toBeNull();
    expect(interrupted.providerCreateStartedAt).toBeUndefined();
    expect(createAgent).not.toHaveBeenCalled();
    expect(
      (await executor.snapshot({ includeRunnerRecovery: true })).runnerRecovery,
    ).toBeUndefined();

    const retire = () =>
      retirePausedDeliveryRunners({
        projectId,
        installation: deps.installation,
        state: t.h.store,
        port: makeRunner(),
        stillPaused: async () => true,
        now: () => t.h.now,
      });
    if (outcome === "pre-provider pause") {
      await retire();
      expect((await only(executor)).runner?.closedAt).not.toBeNull();
      expect(t.h.launches).toEqual([]);
      return;
    }

    const resumed = makeRuntime();
    resumed.tick();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    const attempted = (await only(executor)).runner!;
    expect(attempted.agentId).toBe(interrupted.agentId);
    expect(attempted.providerCreateStartedAt).toBeDefined();
    expect(attempted.firstTurnStartedAt).toBeUndefined();
    expect(createAgent).toHaveBeenCalledOnce();

    const restarted = makeRuntime().owner.executor;
    await restarted.resume();
    if (outcome === "first turn" || outcome === "confirmed turn") {
      await expect(restarted.advance()).rejects.toThrow("First prompt response lost");
      expect((await only(restarted)).runner?.firstTurnStartedAt).toBeDefined();
      updateStored({ lastStatus: "error" });
      live = null;
    } else if (outcome === "legacy open") {
      await t.h.store.mutate(projectId, (ledger: DeliveryLedger) => {
        const legacy = ledger.delivery.runs?.[queued.runId]?.runner;
        if (!legacy) throw new Error("The test did not reserve a Delivery runner.");
        delete legacy.providerCreateFence;
        delete legacy.providerCreateStartedAt;
      });
      updateStored({
        persistence: { provider: "claude:fixture", sessionId: "saved-native-handle" },
      });
      live = null;
    } else {
      await restarted.advance();
    }
    if (outcome !== "registered") {
      const stage = outcome === "first turn" ? "first-turn" : "creation";
      const afterRestart = makeRuntime().owner;
      await afterRestart.executor.resume();
      const operational = "foreman-control";
      await t.h.store.mutate(projectId, (ledger) => {
        ledger.runners[operational] = {
          ...ledger.runners[interrupted.agentId]!,
          agentId: operational,
          role: "foreman-op",
        };
      });
      const readRuntime = {
        state: t.h.store,
        status: async () => ({
          projectId,
          mode: "lean",
          installation: deps.installation,
          revision: 1,
          lanes: [],
          issues: [],
          escalations: [],
          alerts: [],
        }),
      } as LeanProjectRuntime;
      const handlers = createLeanHandlers(
        () => readRuntime,
        () => t.h.now,
        {
          delivery: () => afterRestart,
        },
      );
      const method = "factory.lean.view";
      const ownerView = await handlers.invokeSocket(
        method,
        { projectId },
        {
          principalId: "owner",
          credential: "password",
        },
      );
      if (outcome === "confirmed turn") {
        expect(timeline).toHaveLength(2);
        expect(ownerView).not.toHaveProperty("delivery.runnerRecovery");
        expect(t.h.launches).toEqual([]);
        return;
      }
      expect(ownerView).toMatchObject({
        delivery: { jobId: queued.runId, kind: "cut-beta", runnerRecovery: { commit, stage } },
      });
      expect(JSON.stringify(ownerView)).not.toContain("fixture-account");
      expect(JSON.stringify(ownerView)).not.toContain(t.h.home);
      const agentView = await handlers.invokeAgent(operational, method, { projectId });
      expect(agentView).not.toHaveProperty("delivery.runnerRecovery");
      expect((await afterRestart.executor.snapshot()).runnerRecovery).toBeUndefined();
      await afterRestart.executor.advance();
      expect(timeline).toEqual([]);
      expect(createAgent).toHaveBeenCalledOnce();
      await expect(retire()).rejects.toThrow("cannot verify");
      expect((await only(restarted)).runner?.closedAt).toBeNull();
      expect((await t.h.store.read(projectId)).delivery.lock?.job.id).toBe(queued.runId);
      expect(t.h.launches).toEqual([]);
      return;
    }
    expect(timeline.filter(({ item }) => item.type === "user_message")).toHaveLength(1);
    expect((await only(restarted)).state).toBe("delivered");
    expect(choose).toHaveBeenCalledOnce();
    expect(createAgent).toHaveBeenCalledOnce();
    expect(t.count("install")).toBe(1);
    const run = await only(executor);
    expect(run).toMatchObject({
      id: queued.runId,
      notes: notes.notes,
      values: { note: notes.summary },
    });
    expect(run.runnerWait).toBeUndefined();
    expect((await latestRelease(t)).by.runner).toBe(run.runner?.agentId);
    for (const step of ["install", "deployBeta"] as const) {
      expect(t.h.launches.find((launch) => launch.step === step)?.env).toMatchObject({
        VORTEO_RELEASE_NOTE: notes.summary,
        VORTEO_RELEASE_NOTES: notes.notes,
      });
    }
  });

  it("reuses the exact Delivery launch after restart and refuses stale or foreign readiness", async () => {
    const t = await harness();
    const opened: string[] = [];
    let reply: "lost" | "foreign" | "stale" | "exact" = "lost";
    const notes = {
      ready: true as const,
      summary: "Safer jumps",
      notes: "Jump timing is more stable.",
    };
    const runner: DeliveryRunnerPort = {
      async choose() {
        return {
          account: "claude:fixture",
          accountDefinition: "fixture",
          profileId: null,
          providerType: "claude",
        };
      },
      async prepare({
        binding,
        authorize,
        authorizeOpen,
        authorizeProviderCreate,
        authorizeFirstTurn,
      }) {
        expect(await authorize()).toBe(true);
        if (await authorizeOpen()) {
          expect(await authorizeProviderCreate()).toBe(true);
          expect(await authorizeFirstTurn()).toBe(true);
          opened.push(binding.agentId);
        }
        if (reply === "lost") throw new Error("Delivery creation reply lost.");
        if (reply === "stale") t.h.epoch = null;
        return {
          kind: "ready",
          agentId: reply === "foreign" ? "other-session" : binding.agentId,
          notes,
        };
      },
      close: vi.fn(async () => true),
    };
    const initial = t.executor({}, null, runner);
    await initial.queueBeta({ commit, number: null, note: null, contents: [] });
    await initial.advance();
    t.pastNotice();
    await expect(initial.advance()).rejects.toThrow("Delivery creation reply lost");
    const bound = (await only(initial)).runner;
    expect(bound?.agentId).toBe(opened[0]);
    expect(bound?.openAttemptedAt).not.toBeNull();
    expect(t.h.launches).toEqual([]);

    const restarted = t.executor({}, null, runner);
    await restarted.resume();
    reply = "foreign";
    await restarted.advance();
    expect(await only(restarted)).toMatchObject({ notes: null, runnerWait: "notes" });
    reply = "stale";
    await restarted.advance();
    expect((await only(restarted)).notes).toBeNull();
    expect(t.h.launches).toEqual([]);
    expect(runner.close).not.toHaveBeenCalled();

    t.h.epoch = 1;
    reply = "exact";
    await restarted.advance();
    expect(opened).toEqual([bound?.agentId]);
    expect(runner.close).toHaveBeenCalledOnce();
    expect(t.count("deployBeta")).toBe(1);
    expect((await latestRelease(t)).by.runner).toBe(bound?.agentId);
  });

  it("opens a separately bound Delivery runner for owner-confirmed promotion and rollback", async () => {
    const t = await harness();
    const betaExecutor = t.executor();
    const first = await deliverBeta(t, betaExecutor);
    const second = await deliverBeta(t, betaExecutor);
    const prepare = vi.fn<DeliveryRunnerPort["prepare"]>(
      async ({ binding, authorizeOpen, authorizeProviderCreate, authorizeFirstTurn }) => {
        expect(await authorizeOpen()).toBe(true);
        expect(await authorizeProviderCreate()).toBe(true);
        expect(await authorizeFirstTurn()).toBe(true);
        return {
          kind: "ready",
          agentId: binding.agentId,
          notes: {
            ready: true,
            summary: "Approved delivery",
            notes: "Applies the selected release.",
          },
        };
      },
    );
    const executor = t.executor({}, null, {
      prepare,
      close: async () => true,
      choose: async () => ({
        account: "claude:fixture",
        accountDefinition: "fixture",
        profileId: null,
        providerType: "claude",
      }),
    });
    async function promote(
      beta: typeof first,
      expectedProduction: string | null,
      duplicate = false,
    ) {
      const approved = approval(beta.id, beta.version);
      const request = {
        eventId: beta.id,
        expectedProduction,
        approval: approved,
        number: "70",
        note: null,
      };
      await expect(executor.queuePromote(request)).resolves.toHaveProperty("runId");
      if (duplicate) await expect(executor.queuePromote(request)).resolves.toHaveProperty("runId");
      await executor.advance();
      if (duplicate)
        expect((await only(executor)).failure?.reason).toBe(
          "Production changed after this delivery was approved.",
        );
      const delivered = await latestRelease(t);
      expect(delivered.by).toMatchObject({
        ownerAction: approved.actionId,
        runner: expect.any(String),
      });
      return delivered;
    }
    const productionA = await promote(first, null);
    const productionB = await promote(second, productionA.id, true);
    const approved = approval(productionA.id, productionA.version);
    const rollback = await executor.queueRollback({
      targetEventId: productionA.id,
      expectedProduction: productionB.id,
      approval: approved,
      target: "release-70",
    });
    expect(rollback).toHaveProperty("runId");
    await executor.advance();
    const restored = await latestRelease(t);
    expect(restored).toMatchObject({
      kind: "rollback",
      by: { ownerAction: approved.actionId, runner: expect.any(String) },
    });
    const bindings = prepare.mock.calls.map(([{ binding }]) => binding);
    expect(bindings.map(({ kind }) => kind)).toEqual(["promote", "promote", "rollback"]);
    expect(new Set(bindings.map(({ agentId }) => agentId)).size).toBe(3);
    expect(bindings.at(-1)).toMatchObject({
      runId: restored.id,
      agentId: restored.by.runner,
      releaseEventId: productionA.id,
      approvalId: approved.actionId,
      laneEpoch: 1,
    });
  });

  // The native session host listens on a POSIX socket.
  it.skipIf(process.platform === "win32").each(["closed", "finished", "active"] as const)(
    "keeps and replays authenticated hosted Delivery custody (%s)",
    async (marker) => {
      const t = await harness();
      const account = "codex:fixture";
      const accountDefinition = "fixture-account";
      const executor = t.executor({}, null, {
        choose: async () => ({
          account,
          accountDefinition,
          providerType: "codex",
          profileId: null,
        }),
        async prepare({ authorizeOpen, authorizeProviderCreate, authorizeFirstTurn }) {
          expect(await authorizeOpen()).toBe(true);
          expect(await authorizeProviderCreate()).toBe(true);
          if (marker !== "closed") expect(await authorizeFirstTurn()).toBe(true);
          return { kind: "waiting", reason: "Awaiting Delivery evidence." };
        },
        close: vi.fn(),
      });
      await shipBeta(t, executor);
      const { runner: assigned, id: runId } = await only(executor);
      if (!assigned) throw new Error("Expected a sealed Delivery reservation.");
      const { agentId, workspaceId } = assigned;
      const cwd = path.join(
        await realpath(t.h.home),
        "factory",
        "lean",
        "delivery-runners",
        workspaceId,
      );
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      const config = {
        provider: account,
        cwd,
        modeId: "auto",
        factoryCodexBoundary: "no-tool-effects" as const,
      };
      const at = t.h.now.toISOString();
      const workspace = {
        workspaceId,
        projectId,
        cwd,
        kind: "directory" as const,
        archivedAt: null,
      } as PersistedWorkspaceRecord;
      const stored: StoredAgentRecord = {
        id: agentId,
        workspaceId,
        factoryRunnerProjectId: projectId,
        provider: account,
        cwd,
        config,
        createdAt: at,
        updatedAt: at,
        labels: {},
        lastStatus: marker === "closed" ? "closed" : "idle",
        ...(marker === "finished" && { attentionReason: "finished" as const }),
      };
      const paths = sessionHostPaths(t.h.home);
      const token = await rotateSessionHostToken(paths);
      const native = new ControlledSession(config, [], { provider: "codex" });
      const providerClose = vi.spyOn(native, "close");
      const host = await startSessionHost({
        socketPath: paths.socketPath,
        token,
        mcpToken: "fixture-token",
        factoryManagedCodex: true,
        openSession: () => createAgentSessionPort(native),
      });
      const connection = createSessionHostConnector({ paths, logger: pino({ level: "silent" }) });
      try {
        const client = await connection.connect();
        if (!client) throw new Error("The fixture Host did not authenticate.");
        const factoryManagedCodex = {
          providerId: account,
          accountKey: accountDefinition,
          codexHome: "/test-codex",
          codexBinary: "/test-codex/bin/codex",
          boundary: "no-tool-effects" as const,
        };
        let channel = await client.open({
          sessionId: agentId,
          provider: "codex",
          config: null,
          factoryManagedCodex,
        });
        if (marker !== "closed") {
          await channel.call({ method: "startTurn", prompt: "Fixture notes" });
          native.complete();
        }
        channel.release();
        const applied = createAppliedSeqStore(paths);
        expect(await applied.read(agentId)).toBeNull();
        expect(await client.list()).toMatchObject([{ sessionId: agentId, attached: false }]);
        const scope = { sessionId: agentId, pauseId: runId, binding: factoryManagedCodex };
        const readIntent = () => readFactoryCloseIntent(paths.directory, scope);
        const readReceipt = () => readFactoryCloseHost(paths.directory, scope);
        if (marker === "active") {
          await t.h.store.mutate(projectId, (ledger: DeliveryLedger) => {
            const ready = ledger.delivery.runs?.[runId];
            if (!ready?.runner) throw new Error("The fixture runner is missing.");
            ready.runner.readyAt = at;
            ready.notes = "Verified release notes.";
            ready.values.note = "Verified summary";
          });
        } else {
          t.h.epoch = null;
          await pauseProjectDelivery(t.h.store, projectId, () => t.h.now);
        }

        let hostedActor: boolean | null = null;
        let beforeDetach = false;
        let beforeRpc = false;
        let originalHostAvailable = true;
        let useSuccessorHost = false;
        let accountAvailable = true;
        let stillPaused = true;
        const close = vi.fn(
          async (_id, _expected, settle: (detach?: () => Promise<void>) => Promise<boolean>) => {
            const prove = await settle(
              hostedActor
                ? async () => {
                    if (beforeDetach) throw new Error("Interrupted before detach.");
                    channel.release();
                    hostedActor = false;
                  }
                : undefined,
            );
            if (prove) hostedActor = null;
            return prove;
          },
        );
        const original = {
          ...client,
          closeFactoryOrphan: async (
            request: Parameters<NonNullable<typeof client.closeFactoryOrphan>>[0],
          ) => {
            if (beforeRpc) throw new Error("Interrupted before Host request.");
            return client.closeFactoryOrphan!(request);
          },
        };
        const successorClose = vi.fn();
        const successor = {
          ...original,
          host: { ...client.host, id: "successor-host" },
          closeFactoryOrphan: successorClose,
        };
        const archive = vi.fn(async (_id, archivedAt) => Object.assign(stored, { archivedAt }));
        const makeRunner = () =>
          createDeliveryRunner({
            projectId,
            repository: "fixture/project",
            paseoHome: t.h.home,
            hostedSessions: {
              connector: {
                ...connection,
                connect: async () => {
                  if (useSuccessorHost) return successor;
                  return originalHostAvailable ? original : null;
                },
              },
              resolveFactoryManagedCodexAccount: async () =>
                accountAvailable ? factoryManagedCodex : null,
            },
            choose: vi.fn(),
            createAgent: vi.fn(),
            verifyAccount: vi.fn(),
            now: () => t.h.now,
            workspaces: { get: async () => workspace, upsert: vi.fn() },
            agentStorage: { get: async () => stored },
            agentManager: {
              getAgent: () =>
                hostedActor === null
                  ? null
                  : {
                      workspaceId,
                      provider: account,
                      config,
                      currentModeId: "auto",
                      lifecycle: "idle",
                      session: { isDurablyHosted: () => hostedActor === true },
                    },
              getPaseoToolPolicy: () => ({ enabled: false }),
              hasInFlightRun: () => false,
              fetchSavedTimeline: vi.fn(),
              getTimelineRows: vi.fn(),
              cancelAgentRun: vi.fn(),
              closeAgent: vi.fn(),
              closeFactoryDeliveryAgent: close,
              archiveSnapshot: archive,
              reserveFactoryWorkspace: vi.fn(),
              trackFactoryHostRunner: vi.fn(),
              withFactoryDeliveryCreate: vi.fn(),
              startFactoryDeliveryPrompt: vi.fn(),
            },
          });
        const retire = () =>
          retirePausedDeliveryRunners({
            projectId,
            installation: t.executorDeps().installation,
            state: t.h.store,
            port: makeRunner(),
            stillPaused: async () => stillPaused,
            now: () => t.h.now,
          });
        if (marker !== "active") {
          await expect(retire()).rejects.toThrow("cannot verify");
          hostedActor = false;
          await expect(retire()).rejects.toThrow("cannot verify");
          expect(archive).not.toHaveBeenCalled();
          expect(await readIntent()).toBeNull();
          expect(await readReceipt()).toBeNull();
          expect(native.closed).toBe(false);
          expect(await client.list()).toMatchObject([{ sessionId: agentId, attached: false }]);
          expect(await only(executor)).toMatchObject({
            failure: { kind: "cancelled" },
            runner: { closedAt: null },
          });
          expect((await t.h.store.read(projectId)).runners[agentId]?.closedAt).toBeNull();
          expect(t.h.launches).toEqual([]);
        }

        channel = await client.attach({ sessionId: agentId, afterSeq: null, factoryManagedCodex });
        hostedActor = true;
        if (marker === "closed") {
          beforeDetach = true;
          await expect(retire()).rejects.toThrow("Interrupted before detach");
          expect(await readIntent()).toBe(client.host.id);
          expect(await readReceipt()).toBeNull();
          expect(await client.list()).toMatchObject([{ sessionId: agentId, attached: true }]);
          beforeDetach = false;
          beforeRpc = true;
          await expect(retire()).rejects.toThrow("Interrupted before Host request");
          expect(await client.list()).toMatchObject([{ sessionId: agentId, attached: false }]);
          expect(await readReceipt()).toBeNull();
          expect(providerClose).not.toHaveBeenCalled();
          originalHostAvailable = false;
          hostedActor = null;
          await expect(retire()).rejects.toThrow("cannot verify");
          useSuccessorHost = true;
          await expect(retire()).rejects.toThrow("cannot verify");
          expect(successorClose).not.toHaveBeenCalled();
          useSuccessorHost = false;
          expect((await only(executor)).runner?.closedAt).toBeNull();
          expect(archive).not.toHaveBeenCalled();
          originalHostAvailable = true;
          beforeRpc = false;
        }

        if (marker === "active") {
          const liveExecutor = t.executor({}, null, makeRunner());
          archive.mockRejectedValueOnce(new Error("Archive write failed after Host reply."));
          await expect(liveExecutor.advance()).rejects.toThrow("Archive write failed");
        } else {
          const write = vi
            .spyOn(t.h.store, "mutate")
            .mockRejectedValueOnce(new Error("Retirement write failed after Host reply."));
          await expect(retire()).rejects.toThrow("Retirement write failed");
          write.mockRestore();
        }
        expect(await readReceipt()).toBe(client.host.id);
        expect(hostedActor).toBeNull();
        expect(await applied.read(agentId)).toBeNull();
        expect((await only(executor)).runner?.closedAt).toBeNull();
        expect(providerClose).toHaveBeenCalledOnce();
        expect(t.h.launches).toEqual([]);

        // Receipt replay is local and exact even after the account and original Host disappear.
        accountAvailable = false;
        originalHostAvailable = false;
        await expect(
          makeRunner().close(
            { ...assigned, accountDefinition: "different-account" },
            async () => true,
          ),
        ).resolves.toBe(false);
        await expect(makeRunner().close(assigned, async () => false)).resolves.toBe(false);
        if (marker === "active") {
          const restarted = t.executor({}, null, makeRunner());
          await restarted.resume();
          await restarted.advance();
          expect((await only(restarted)).state).toBe("delivered");
          expect(t.count("deployBeta")).toBe(1);
        } else {
          stillPaused = false;
          await expect(retire()).rejects.toThrow("cannot verify");
          expect((await only(executor)).runner?.closedAt).toBeNull();
          stillPaused = true;
          await retire();
          await retire();
          expect(t.h.launches).toEqual([]);
        }
        expect(providerClose).toHaveBeenCalledOnce();
        expect(archive).toHaveBeenCalledTimes(marker === "active" ? 2 : 1);
        expect(await client.list()).toEqual([]);
        expect((await only(executor)).runner?.closedAt).not.toBeNull();
      } finally {
        connection.close();
        await host.close();
      }
    },
  );

  it("keeps paused Delivery closed and never starts a pending recipe", async () => {
    const t = await harness();
    const port: DeliveryRunnerPort = {
      choose: async () => ({
        account: "claude:fixture",
        accountDefinition: "fixture",
        profileId: null,
        providerType: "claude",
      }),
      async prepare({ authorizeOpen }) {
        expect(await authorizeOpen()).toBe(true);
        return { kind: "waiting", reason: "Writing notes." };
      },
      close: vi.fn(async () => true),
    };
    const executor = t.executor({}, null, port);
    await shipBeta(t, executor);
    const run = await only(executor);
    expect(run.runnerWait).toBe("notes");
    t.h.epoch = null;
    await pauseProjectDelivery(t.h.store, projectId, () => t.h.now);
    await retirePausedDeliveryRunners({
      projectId,
      installation: t.executorDeps().installation,
      state: t.h.store,
      port,
      stillPaused: async () => true,
      now: () => t.h.now,
    });
    t.h.epoch = 1;
    await executor.resume();
    await executor.advance();
    expect(await only(executor)).toMatchObject({
      state: "failed",
      failure: { kind: "cancelled" },
      runner: { agentId: run.runner?.agentId, closedAt: t.h.now.toISOString() },
    });
    expect((await only(executor)).runnerWait).toBeUndefined();
    expect(port.close).toHaveBeenCalledOnce();
    expect(t.h.launches).toEqual([]);
  });

  it.each([
    { name: "the merged pull request titles", supplied: null, notes: "- Fix the jump (#12)" },
    { name: "notes supplied by the caller", supplied: "Faster boats.", notes: "Faster boats." },
  ])("reports the release number, records gates and passes $name", async ({ supplied, notes }) => {
    const t = await harness();
    const executor = t.executor();
    const contents = [{ pr: 12, issue: 3, title: "Fix the jump" }];
    const queued = await executor.queueBeta({ commit, number: null, note: null, contents });
    if (!("runId" in queued)) throw new Error(queued.refused);
    if (supplied) await executor.supplyNotes(queued.runId, supplied);
    await executor.advance();
    t.pastNotice();
    await executor.advance();

    const deploy = t.h.launches.find((launch) => launch.step === "deployBeta");
    expect(t.count("releaseNumber")).toBe(1);
    expect(deploy?.env.VORTEO_RELEASE_NUMBER).toBe("136");
    expect(deploy?.env.VORTEO_RELEASE_NOTES).toBe(notes);
    expect(deploy?.env.VORTEO_RELEASE_NOTE).toBe("Fix the jump");
    const beta = await latestRelease(t);
    expect(beta.kind).toBe("beta");
    expect(beta.gates.map((gate) => gate.result)).toEqual(["pass", "pass", "pass"]);
  });

  it.each([
    {
      name: "only release records",
      commits: [{ sha: "e".repeat(40), paths: ["release-notes/betas.tsv"] }],
      delivered: true,
    },
    {
      name: "a change outside the records",
      commits: [{ sha: "f".repeat(40), paths: ["src/game.ts", "release-notes/betas.tsv"] }],
      delivered: false,
    },
    { name: "an unprovable history", commits: null, delivered: false },
  ])(
    "accepts commits landing during the deploy only with $name",
    async ({ commits, delivered }) => {
      const t = await harness();
      t.h.branchCommits = commits;
      const executor = t.executor();
      await shipBeta(t, executor);
      const run = await only(executor);
      expect(run.state).toBe(delivered ? "delivered" : "failed");
      expect(t.count("verifyBeta")).toBe(delivered ? 1 : 0);
      expect(t.h.sideEffects[0]).toEqual({ runId: run.id, kind: "deploy", expectedHead: commit });
      if (!delivered) {
        if (commits) expect(run.failure?.reason).toContain("f".repeat(40));
        return;
      }
      const receipt = (await t.h.store.read(projectId)).delivery.receipts.at(-1);
      expect(receipt).toMatchObject({
        branch: { before: commit, after: commit, commits },
        records: { commit: "d".repeat(40), parent: commit, paths: ["release-notes/betas.tsv"] },
      });
    },
  );

  it.each(["missing", "wrong workspace", "legacy"] as const)(
    "gates verification, records and tags on the saved runner seal (%s)",
    async (evidence) => {
      const t = await harness();
      const beta = await deliverBeta(t, t.executor());
      const prepare = vi.fn<DeliveryRunnerPort["prepare"]>(async (input) => {
        expect(await input.authorizeOpen()).toBe(true);
        expect(await input.authorizeProviderCreate()).toBe(true);
        expect(await input.authorizeFirstTurn()).toBe(true);
        return {
          kind: "ready",
          agentId: input.binding.agentId,
          notes: { ready: true, summary: "Approved delivery", notes: "Promotes the beta." },
        };
      });
      const runner: DeliveryRunnerPort = {
        choose: async () => ({
          account: "claude:fixture",
          accountDefinition: "fixture",
          profileId: null,
          providerType: "claude",
        }),
        prepare,
        close: async () => true,
      };
      const executor = t.executor({}, null, runner);
      t.h.vetoPush = true;
      const before = t.h.pushes;
      await executor.queuePromote({
        eventId: beta.id,
        expectedProduction: null,
        approval: approval(beta.id, beta.version),
        number: "136",
        note: null,
      });
      await executor.advance();
      const held = await only(executor);
      expect(held).toMatchObject({
        state: "verifying",
        receipts: { verify: { status: "succeeded" } },
      });
      expect(held.runner?.closedAt).toBeTruthy();
      await t.h.store.mutate(projectId, (ledger: DeliveryLedger) => {
        const run = ledger.delivery.runs![held.id]!;
        if (evidence !== "wrong workspace") delete run.runner;
        else run.runner!.workspaceId = "wrong-workspace";
        if (evidence === "legacy") delete run.runnerRequired;
        if (evidence === "missing") delete run.receipts.verify;
      });
      t.h.vetoPush = false;
      const restarted = t.executor({}, null, runner);
      await restarted.resume();
      await restarted.advance();
      expect(prepare).toHaveBeenCalledOnce();
      expect(t.count("verifyStable")).toBe(1);
      if (evidence === "legacy") {
        expect((await only(restarted)).state).toBe("delivered");
        expect(t.h.pushes).toBe(before + 1);
        expect(t.h.pushedTags).toHaveLength(2);
      } else {
        expect(await only(restarted)).toMatchObject({
          state: "verifying",
          waitingOn: expect.stringContaining("seal"),
        });
        expect(t.h.pushes).toBe(before);
        expect(t.h.pushedTags).toEqual([]);
        expect((await latestRelease(t)).id).toBe(beta.id);
      }
    },
  );

  it("tags the beta with its version and holds the records push until the composition allows it", async () => {
    const t = await harness();
    t.h.vetoPush = true;
    const executor = t.executor();
    await shipBeta(t, executor);
    expect(t.h.tags).toEqual(["m-factory-v26.11.2701"]);
    expect(t.h.prepared).toEqual([`host:${commit}`]);
    const held = await only(executor);
    expect(held.state).toBe("verifying");
    expect(held.waitingOn).toContain("records push");
    expect(t.h.pushes).toBe(0);

    t.h.vetoPush = false;
    await executor.advance();
    expect((await only(executor)).state).toBe("delivered");
    expect(t.h.pushes).toBe(1);
  });

  it.each(["records", "tags", "tag reply"] as const)(
    "recovers a promotion interrupted during %s",
    async (step) => {
      const t = await harness();
      const executor = t.executor();
      const beta = await deliverBeta(t, executor);
      t.h.loseRecordsResponse = step === "records";
      t.h.interruptTagPush = step === "tags";
      t.h.loseTagReply = step === "tag reply";
      await executor.queuePromote({
        eventId: beta.id,
        expectedProduction: null,
        approval: approval(beta.id, beta.version),
        number: "70",
        note: "batch",
      });
      const errors = {
        records: "Records response lost.",
        tags: "Interrupted before sending tags.",
        "tag reply": "Tag reply lost.",
      };
      await expect(executor.advance()).rejects.toThrow(errors[step]);
      await executor.resume();
      const failed = await only(executor);
      expect(failed.state).toBe("failed");
      expect(failed.receipts.records).toMatchObject({
        status: step === "records" ? "unknown" : "succeeded",
        detail: "d".repeat(40),
        attempt: 1,
      });
      expect(t.h.pushes).toBe(2);
      const names = ["release-136", "v26.11.2701"];
      expect(t.h.pushedTags).toEqual(step === "tag reply" ? names : []);
      if (step === "tag reply") {
        expect(failed.receipts.tags).toMatchObject({
          status: "unknown",
          attempt: 1,
          attemptedTags: [
            { name: "release-136", object: "new-release" },
            { name: "v26.11.2701", object: "new-calver" },
          ],
        });
        t.h.localTags["release-136"] = "moved-locally";
      }
      t.h.loseRecordsResponse = false;
      t.h.interruptTagPush = false;
      t.h.loseTagReply = false;
      await expect(
        executor.resolve(failed.id, { action: "rerun", ownerAction: "owner-retry" }),
      ).resolves.toEqual({
        resolved: true,
      });
      await executor.advance();
      const delivered = await only(executor);
      expect(delivered.state).toBe("delivered");
      expect(delivered.receipts.records).toMatchObject({
        status: "succeeded",
        detail: "d".repeat(40),
        attempt: 1,
      });
      expect(t.h.pushes).toBe(2);
      expect(t.h.pushedTags.sort()).toEqual(names);
      if (step === "tag reply") {
        expect(delivered.receipts.tags).toMatchObject({ status: "succeeded", attempt: 1 });
        expect(delivered.tagsPublished).toEqual(failed.receipts.tags.attemptedTags);
      }
    },
  );

  it("reauthorizes rebuilt records on moved main without repeating the deploy", async () => {
    const t = await harness();
    const deps = t.executorDeps();
    const executor = createDeliveryExecutor(deps);
    const beta = await deliverBeta(t, executor);
    const firstAttempt = "1".repeat(40);
    const rebuilt = "2".repeat(40);
    const newHead = "3".repeat(40);
    const port = deps.deliveryCheckouts.host!;
    port.commitRecords = async ({ expectedHead, previousPush, retryAbsent, authorizePush }) => {
      if (!previousPush) {
        expect(await authorizePush({ commit: firstAttempt, parent: commit, expectedHead })).toBe(
          true,
        );
        return { unknown: "Records push response lost." };
      }
      expect(previousPush).toBe(firstAttempt);
      expect(expectedHead).toBe(newHead);
      if (!retryAbsent)
        return { refused: "The default branch no longer proves the previous records push." };
      const proposal = { commit: rebuilt, parent: newHead, expectedHead };
      expect(await authorizePush(proposal)).toBe(false);
      expect(await authorizePush({ ...proposal, replaces: firstAttempt })).toBe(true);
      return { commit: rebuilt, parent: newHead, paths: ["release-notes/betas.tsv"] };
    };
    const queued = await executor.queuePromote({
      eventId: beta.id,
      expectedProduction: null,
      approval: approval(beta.id, beta.version),
      number: "70",
      note: "batch",
    });
    if ("refused" in queued) throw new Error(queued.refused);
    await executor.advance();
    expect(await only(executor)).toMatchObject({
      state: "failed",
      receipts: { records: { status: "unknown", detail: firstAttempt } },
    });
    t.h.branchHead = newHead;
    const recovered = createDeliveryExecutor(deps);
    await recovered.resume();
    await recovered.resolve(queued.runId, { action: "verify-only", ownerAction: "observe only" });
    await recovered.advance();
    expect(await only(recovered)).toMatchObject({ state: "failed", failure: { kind: "unknown" } });
    expect((await recovered.snapshot()).needsOwner?.id).toBe(queued.runId);
    await recovered.resolve(queued.runId, { action: "rerun", ownerAction: "retry exact rows" });
    await recovered.advance();
    expect(await only(recovered)).toMatchObject({
      state: "delivered",
      records: { commit: rebuilt, parent: newHead },
      receipts: { records: { status: "succeeded", detail: rebuilt, attempt: 2 } },
    });
    expect(t.count("promote")).toBe(1);
    expect(t.h.sideEffects.findLast(({ kind }) => kind === "records-push")).toMatchObject({
      runId: queued.runId,
      expectedHead: newHead,
    });
    await recovered.advance();
    expect(t.count("promote")).toBe(1);
  });

  it("installs dependencies again only when the lockfile changed", async () => {
    const t = await harness();
    const executor = t.executor();
    await shipBeta(t, executor);
    await shipBeta(t, executor);
    const betas = (await t.h.store.read(projectId)).releases.filter((e) => e.kind === "beta");
    expect(betas).toHaveLength(2);
    expect(t.count("install")).toBe(1);
  });

  it.each([
    {
      name: "after its gates ran",
      step: "deployBeta",
      behavior: "wait-before-launch",
      cancels: true,
    },
    {
      name: "while its deploy runs",
      step: "deployBeta",
      behavior: "hang-after-launch",
      cancels: false,
    },
    {
      name: "while a gate runs",
      step: "gate:unit suite",
      behavior: "hang-after-launch",
      cancels: false,
    },
  ] as const)("lets the owner's pause cancel a beta $name", async ({ step, behavior, cancels }) => {
    const t = await harness();
    const executor = t.executor({ [step]: behavior });
    await executor.queueBeta({ commit, number: "70", note: "n", contents: [] });
    await executor.advance();
    t.pastNotice();
    const pass = executor.advance();
    await vi.waitFor(() => expect(t.h.entered).toContain(step));
    if (behavior === "hang-after-launch") await vi.waitFor(() => expect(t.count(step)).toBe(1));

    const at = t.h.now.toISOString();
    const reason = "Paused by the owner.";
    const ids = await t.h.store.mutate(projectId, (ledger) =>
      cancelUnstartedBetas(ledger, { reason, at }),
    );
    expect(ids).toHaveLength(cancels ? 1 : 0);
    if (!cancels) return;
    t.h.releaseLaunch();
    await pass;
    const run = await only(executor);
    expect(run.failure?.kind).toBe("cancelled");
    expect(t.count("deployBeta")).toBe(0);
    expect((await t.h.store.read(projectId)).delivery.lock).toBeNull();
  });

  it.each([
    {
      name: "its frozen copy is unchanged",
      change: "none",
      delivered: true,
      deployed: 1,
      because: "",
    },
    {
      name: "a file in its frozen copy changed",
      change: "file",
      delivered: false,
      deployed: 0,
      because: "changed since its beta",
    },
    {
      name: "its dependency link was retargeted",
      change: "target",
      delivered: false,
      deployed: 0,
      because: "Dependencies changed since this beta was verified",
    },
    {
      name: "its installed dependencies changed",
      change: "lockfile",
      delivered: false,
      deployed: 0,
      because: "Dependencies changed since this beta was verified",
    },
    {
      name: "no beta recorded its evidence",
      change: "strip",
      delivered: false,
      deployed: 0,
      because: "No delivered beta recorded evidence",
    },
    {
      name: "its bytes change during the release",
      change: "during",
      delivered: false,
      deployed: 1,
      because: "changed during the release",
    },
  ] as const)("promotes only when $name", async ({ change, delivered, deployed, because }) => {
    const t = await harness();
    const executor = t.executor();
    const beta = await deliverBeta(t, executor);
    if (change === "strip") {
      await t.h.store.mutate(projectId, (ledger) => {
        for (const receipt of ledger.delivery.receipts) Reflect.deleteProperty(receipt, "artifact");
      });
    }
    if (change === "file") t.h.artifactSalt = "edited";
    if (change === "target") t.h.depsTarget = "/Users/owner/dev/Syn3h/node_modules";
    if (change === "lockfile") t.h.depsLockfile = "lock-2";
    if (change === "during") t.h.saltDuringDeploy = "edited";
    await executor.queuePromote({
      eventId: beta.id,
      expectedProduction: null,
      approval: approval(beta.id, beta.version),
      number: "70",
      note: "n",
    });
    await executor.advance();
    const run = await only(executor);
    expect(run.state).toBe(delivered ? "delivered" : "failed");
    expect(t.count("promote")).toBe(deployed);
    expect(t.count("install")).toBe(1);
    if (!delivered) {
      expect(run.failure?.reason).toContain(because);
      return;
    }
    const ledger: DeliveryLedger = await t.h.store.read(projectId);
    const evidence = {
      id: beta.artifact,
      digest: digestOf(beta.artifact ?? ""),
      dependencies: { target: t.h.depsTarget, lockfile: "lock-1" },
    };
    expect(ledger.delivery.receipts.map((receipt) => receipt.artifact)).toEqual([
      evidence,
      evidence,
    ]);
  });

  it("refuses a beta whose version or number already exists locally but not on the origin", async () => {
    const t = await harness();
    const executor = t.executor({ guard: "exit-1" });
    await executor.queueBeta({ commit, number: null, note: "n", contents: [] });
    await executor.advance();
    t.pastNotice();
    await executor.advance();
    const run = await only(executor);
    expect(run.failure?.reason).toContain("push the project's release records and tags first");
    expect(t.count("deployBeta")).toBe(0);
  });

  it("records the notice attempt before handing it to the sender", async () => {
    const t = await harness();
    t.h.notifyFails = true;
    const executor = t.executor();
    await executor.queueBeta({ commit, number: "70", note: "n", contents: [] });
    await expect(executor.advance()).rejects.toThrow("push service");
    const attempted = (await executor.snapshot()).pendingBeta;
    expect(attempted?.noticeAttemptedAt).toBe(t.h.now.toISOString());
    expect(attempted?.noticeSentAt).toBeNull();

    t.h.notifyFails = false;
    await executor.advance();
    expect((await executor.snapshot()).pendingBeta?.noticeSentAt).toBe(t.h.now.toISOString());
  });

  it.each([
    {
      name: "a bare checkout path from older settings is refused",
      release: { checkout: "/Users/owner/dev/Syn3h-factory" },
      refused: "Re-approve the delivery checkout",
    },
    {
      name: "a checkout whose links differ is refused",
      release: {
        checkout: {
          name: "Syn3h-factory",
          links: [{ name: "Syn3h-stable", target: "/tmp/elsewhere" }],
        },
      },
      refused: "no delivery checkout named Syn3h-factory",
    },
    {
      name: "a single install step is accepted",
      release: {
        steps: {
          ...mira.steps,
          install: { where: "host", run: "npm ci", lockfile: "package-lock.json" },
        },
      },
      refused: null,
    },
  ])("reads settings: $name", async ({ release, refused }) => {
    const t = await harness({ ...mira, ...release });
    const executor = t.executor();
    const queued = await executor.queueBeta({ commit, number: "70", note: "n", contents: [] });
    if (refused) {
      expect(queued).toEqual({ refused: expect.stringContaining(refused) });
      return;
    }
    await executor.advance();
    t.pastNotice();
    await executor.advance();
    expect((await only(executor)).state).toBe("delivered");
    expect(t.count("install")).toBe(1);
  });

  it.each([
    {
      name: "declared tags are published",
      declared: true,
      refuse: false,
      pushed: ["release-136", "v26.11.2701"],
      reason: null,
    },
    {
      name: "a refused tag push leaves the release delivered",
      declared: true,
      refuse: true,
      pushed: [],
      reason: "refused",
    },
    {
      name: "undeclared tags are never published",
      declared: false,
      refuse: false,
      pushed: [],
      reason: null,
    },
  ])("after a promotion: $name", async ({ declared, refuse, pushed, reason }) => {
    const recipe = declared ? mira : { ...mira, tags: undefined };
    const t = await harness(recipe);
    t.h.refuseTags = refuse;
    const executor = t.executor();
    const beta = await deliverBeta(t, executor);
    expect(t.h.pushedTags).toEqual([]);
    await executor.queuePromote({
      eventId: beta.id,
      expectedProduction: null,
      approval: approval(beta.id, beta.version),
      number: "136",
      note: "n",
    });
    await executor.advance();
    const run = await only(executor);
    expect(run.state).toBe("delivered");
    expect(t.h.pushedTags).toEqual(pushed);
    expect((await latestRelease(t)).kind).toBe("promote");
    const ledger: DeliveryLedger = await t.h.store.read(projectId);
    const receipt = ledger.delivery.receipts.at(-1);
    if (!declared) {
      expect(receipt).not.toHaveProperty("tags");
      return;
    }
    expect(receipt?.tags?.map((tag) => tag.name)).toEqual(pushed);
    if (reason) expect(receipt?.tagsNotPublished).toContain(reason);
    else expect(receipt?.tagsNotPublished).toBeNull();
  });
});

interface FakeProcess {
  spawned: SpawnRequest[];
  spawner: {
    spawn(
      request: SpawnRequest,
    ): Promise<{ pid: number; exited: Promise<never> | Promise<{ code: number; signal: null }> }>;
  };
}

function fakeSpawner(exit: "exit-0" | "never"): FakeProcess {
  const spawned: SpawnRequest[] = [];
  return {
    spawned,
    spawner: {
      async spawn(request) {
        spawned.push(request);
        const exited =
          exit === "never"
            ? new Promise<never>(() => undefined)
            : Promise.resolve({ code: 0, signal: null });
        return { pid: 4242, exited };
      },
    },
  };
}

function fakeGit(head: string, options: { dirty?: boolean; changed?: string } = {}): GitRunner {
  return {
    async run(_cwd, args) {
      if (args[0] === "rev-parse") return head;
      if (args[0] === "diff") return options.dirty ? (options.changed ?? "tools/ship.sh") : "";
      throw Object.assign(new Error(`unexpected git ${args.join(" ")}`), { code: 1 });
    },
  };
}

const hostile = `1"; touch /tmp/pwned; echo "$(id)`;
const later = "c".repeat(40);
const files = { tail: async () => "tail" };

function stepRequest(
  overrides: Partial<DeliveryStepRequest> = {},
): DeliveryStepRequest & { pids: number[]; authorized: number } {
  const pids: number[] = [];
  const state = { pids, authorized: 0 };
  return Object.assign(state, {
    commit,
    records: ["release-notes/betas.tsv"],
    command: 'exec tools/ship.sh "$VORTEO_RELEASE_NUMBER"',
    env: { VORTEO_RELEASE_NUMBER: hostile },
    timeoutMs: 1_000,
    heavy: false,
    outputPath: "/private/delivery-logs/run.log",
    authorizeLaunch: async () => {
      state.authorized++;
      return true;
    },
    onSpawned: async (pid: number) => {
      pids.push(pid);
    },
    ...overrides,
  });
}

describe("delivery step adapters", () => {
  it.each([
    {
      name: "at the accepted commit",
      git: fakeGit(commit),
      runs: true,
    },
    { name: "at another commit", git: fakeGit(later), runs: false },
    {
      name: "with only the release record changed",
      git: fakeGit(commit, { dirty: true, changed: "release-notes/betas.tsv" }),
      runs: true,
    },
    {
      name: "with uncommitted changes",
      git: fakeGit(commit, { dirty: true }),
      runs: false,
    },
  ] as const)("runs a Host step only in a verified checkout: $name", async ({ git, runs }) => {
    const fake = fakeSpawner("exit-0");
    const checkout = createVerifiedCheckout({ gitPath: "/mira", cwd: "/mira", git });
    const adapter = createHostStepAdapter({
      spawner: fake.spawner,
      files,
      checkout,
      baseEnv: { PATH: "/usr/bin:/bin", HOME: "/Users/owner" },
      heavyWrapper: null,
    });
    const step = stepRequest();
    const output = await adapter.run(step);

    expect(fake.spawned.length).toBe(runs ? 1 : 0);
    expect(step.authorized).toBe(runs ? 1 : 0);
    if (!runs) {
      expect(output).toHaveProperty("notStarted");
      return;
    }
    expect(output).toEqual({ exitCode: 0, stdout: "tail" });
    expect(step.pids).toEqual([4242]);
    expect(fake.spawned[0]).toMatchObject({
      file: "/bin/sh",
      args: ["-c", step.command],
      cwd: "/mira",
      env: { PATH: "/usr/bin:/bin", HOME: "/Users/owner", VORTEO_RELEASE_NUMBER: hostile },
    });
  });

  it("names release values to docker exec without putting them in its arguments", async () => {
    const fake = fakeSpawner("exit-0");
    const adapter = createContainerStepAdapter({
      spawner: fake.spawner,
      files,
      checkout: { at: async () => ({ cwd: "/home/paseo/mira", head: commit }) },
      dockerBinary: "/usr/local/bin/docker",
      container: "vorteo-dev",
      clientEnv: { PATH: "/usr/bin:/bin" },
    });
    const step = stepRequest();
    await adapter.run(step);
    const [spawned] = fake.spawned;
    expect(spawned?.args).toEqual([
      "exec",
      "--workdir",
      "/home/paseo/mira",
      "--env",
      "VORTEO_RELEASE_NUMBER",
      "vorteo-dev",
      "/bin/sh",
      "-c",
      step.command,
    ]);
    expect(spawned?.args.join(" ")).not.toContain(hostile);
    expect(spawned?.env.VORTEO_RELEASE_NUMBER).toBe(hostile);
  });

  it("records the deploy's process id and leaves an overrun or orphaned deploy unknown", async () => {
    const t = await harness();
    const fake = fakeSpawner("never");
    const deploying = createHostStepAdapter({
      spawner: fake.spawner,
      files,
      checkout: { at: async () => ({ cwd: "/mira", head: commit }) },
      baseEnv: { PATH: "/usr/bin:/bin" },
      heavyWrapper: null,
    });
    const others = t.adapter();
    const host: DeliveryStepAdapter = {
      run: (request) =>
        request.command === commandOf(mira, "deployBeta")
          ? deploying.run(request)
          : others.run(request),
    };
    const first = t.executor({}, host);
    await first.queueBeta({ commit, number: "70", note: "n", contents: [] });
    await first.advance();
    t.pastNotice();
    void first.advance();
    await vi.waitFor(async () => expect((await only(first)).receipts.deploy?.pid).toBe(4242));

    const second = t.executor({}, host);
    await second.resume();
    await second.advance();
    const run = await only(second);
    expect(run.receipts.deploy?.status).toBe("unknown");
    expect(run.failure?.kind).toBe("unknown");
    expect(fake.spawned.length).toBe(1);
  });

  it.each([
    {
      name: "an appended row",
      working: "row-1\nrow-2\n",
      upstream: "row-1",
      other: false,
      allow: true,
      push: true,
      result: "commit",
    },
    {
      name: "an edited row",
      working: "row-x\nrow-2\n",
      upstream: "row-1",
      other: false,
      allow: true,
      push: true,
      result: "refused",
    },
    {
      name: "rows that changed upstream",
      working: "row-1\nrow-2\n",
      upstream: "row-0",
      other: false,
      allow: true,
      push: true,
      result: "refused",
    },
    {
      name: "another dirty file",
      working: "row-1\nrow-2\n",
      upstream: "row-1",
      other: true,
      allow: true,
      push: true,
      result: "refused",
    },
    {
      name: "a withheld push",
      working: "row-1\nrow-2\n",
      upstream: "row-1",
      other: false,
      allow: false,
      push: true,
      result: "withheld",
    },
    {
      name: "a rejected push",
      working: "row-1\nrow-2\n",
      upstream: "row-1",
      other: false,
      allow: true,
      push: false,
      result: "unknown",
    },
  ] as const)("commits release records only as $name allows", async (c) => {
    const base = "a".repeat(40);
    const expectedHead = "e".repeat(40);
    const calls: string[][] = [];
    const git: GitRunner = {
      async run(_cwd, args, env) {
        calls.push(args);
        const [command, target = ""] = args;
        expect(env?.GH_TOKEN).toBe(command === "push" ? "fixture-viewer" : undefined);
        if (command === "diff") {
          return c.other ? "release-notes/betas.tsv\0src/game.ts\0" : "release-notes/betas.tsv\0";
        }
        if (command === "log") return "";
        if (command === "show") return target.startsWith(base) ? "row-1" : c.upstream;
        if (command === "hash-object") return "b".repeat(40);
        if (command === "write-tree") return "t".repeat(40);
        if (command === "commit-tree") return "c".repeat(40);
        if (command === "push" && !c.push) throw Object.assign(new Error("rejected"), { code: 1 });
        return "";
      },
    };
    const checkout = createDeliveryCheckout({
      pool: "/mira-pool",
      path: "/mira-factory",
      links: [],
      remoteUrl: "https://example.invalid/mira.git",
      git,
      defaultBranch: "main",
      identity: { name: "Vorteo Factory", email: "factory@example.invalid" },
      authorizeGitPush: async () => "fixture-viewer",
      exists: async () => true,
      readWorking: async () => c.working,
    });
    const result = await checkout.commitRecords({
      base,
      expectedHead,
      records: ["release-notes/betas.tsv"],
      message: "Record Factory release v1 (run)",
      authorizePush: async () => c.allow,
    });
    const pushed = calls.some(([command]) => command === "push");
    if (c.result === "commit") {
      expect(result).toEqual({
        commit: "c".repeat(40),
        parent: expectedHead,
        paths: ["release-notes/betas.tsv"],
      });
      expect(calls.find(([command]) => command === "push")).toEqual([
        "push",
        "--quiet",
        `--force-with-lease=refs/heads/main:${expectedHead}`,
        "origin",
        `${"c".repeat(40)}:refs/heads/main`,
      ]);
      return;
    }
    expect(result).toHaveProperty(c.result);
    expect(pushed).toBe(c.result === "unknown");
  });

  it.each(["landed", "absent", "owner retry", "moved"] as const)(
    "recovers the exact records commit when the previous push is %s",
    async (scenario) => {
      const parent = "a".repeat(40);
      const recordsCommit = "b".repeat(40);
      const advancedHead = "c".repeat(40);
      const file = "release-notes/betas.tsv";
      const message = "Record Factory release v1 (run)";
      const head = scenario === "landed" || scenario === "moved" ? advancedHead : parent;
      const calls: string[][] = [];
      const checkout = createDeliveryCheckout({
        pool: "/mira-pool",
        path: "/mira-factory",
        links: [],
        remoteUrl: "https://example.invalid/mira.git",
        defaultBranch: "main",
        identity: { name: "Vorteo Factory", email: "factory@example.invalid" },
        authorizeGitPush: async () => "fixture-viewer",
        git: {
          async run(_cwd, args) {
            calls.push(args);
            switch (args[0]) {
              case "rev-parse":
                return head;
              case "show":
                return recordsCommit + " " + parent + "\0" + message;
              case "diff-tree":
                return file;
              case "rev-list":
                return scenario === "landed" ? advancedHead + "\n" + recordsCommit : "";
              case "merge-base":
                if (args[2] === recordsCommit && scenario === "landed") return "";
                if (args[2] === parent && head === parent) return "";
                throw Object.assign(new Error("Not an ancestor."), { code: 1 });
              case "fetch":
              case "push":
                return "";
              default:
                throw new Error(`Unexpected Git command ${args[0]}`);
            }
          },
        },
      });
      const authorizePush = vi.fn(async () => true);
      const result = await checkout.commitRecords({
        base: parent,
        expectedHead: head,
        records: [file],
        message,
        previousPush: recordsCommit,
        retryAbsent: scenario === "owner retry" || scenario === "moved",
        authorizePush,
      });
      const record = { commit: recordsCommit, parent, paths: [file] };
      const outcomes = {
        landed: { recovered: record },
        "owner retry": record,
        moved: { refused: expect.any(String) },
        absent: { refused: expect.any(String) },
      };
      expect(result).toMatchObject(outcomes[scenario]);
      expect(authorizePush).toHaveBeenCalledTimes(scenario === "owner retry" ? 1 : 0);
      expect(calls.filter(([command]) => command === "push")).toEqual(
        scenario === "owner retry"
          ? [
              [
                "push",
                "--quiet",
                `--force-with-lease=refs/heads/main:${parent}`,
                "origin",
                `${recordsCommit}:refs/heads/main`,
              ],
            ]
          : [],
      );
    },
  );

  it("refuses an existing path that is not this project's delivery worktree", async () => {
    const calls: string[][] = [];
    const git: GitRunner = {
      async run(cwd, args) {
        calls.push(args);
        if (args.includes("--git-common-dir"))
          return cwd === "/mira-pool" ? "/mira-pool" : "/other/.git";
        if (args.includes("--is-bare-repository")) return "true";
        if (args[0] === "config") return "https://example.invalid/mira.git";
        return "";
      },
    };
    const checkout = createDeliveryCheckout({
      pool: "/mira-pool",
      path: "/Users/owner/dev/Syn3h-factory",
      links: [],
      remoteUrl: "https://example.invalid/mira.git",
      git,
      authorizeGitPush: async () => "fixture-viewer",
      defaultBranch: "main",
      identity: { name: "Vorteo Factory", email: "factory@example.invalid" },
      exists: async () => true,
    });
    const prepared = await checkout.prepare({ commit, records: [], importTags: [] });
    expect(prepared).toHaveProperty("notStarted");
    expect(calls.some(([command]) => command === "checkout" || command === "worktree")).toBe(false);
  });

  it.each([
    { name: "rereading an untouched copy", change: "none", expect: "same" },
    { name: "an edited file", change: "file", expect: "differs" },
    { name: "a file the release tools wrote under .wrangler", change: "excluded", expect: "same" },
    { name: "an added empty directory", change: "empty-dir", expect: "differs" },
    { name: "a reinstalled dependency tree", change: "lockfile", expect: "lockfile" },
    {
      name: "a node_modules link retargeted outside the checkout",
      change: "retarget",
      expect: "refused",
    },
  ] as const)(
    "reads frozen artifact evidence without executing anything: $name",
    async ({ change, expect: outcome }) => {
      const { copy, deps, otherDeps, read, before } = await artifactFixture();
      if (change === "file")
        await writeFile(path.join(copy, "dist", "index.html"), "<html>edited</html>");
      if (change === "excluded") await writeFile(path.join(copy, ".wrangler", "state"), "2");
      if (change === "empty-dir") await mkdir(path.join(copy, "dist", "empty"));
      if (change === "lockfile")
        await writeFile(path.join(deps, ".package-lock.json"), '{"lockfileVersion":3,"x":1}');
      if (change === "retarget") {
        await rm(path.join(copy, "node_modules"));
        await symlink(otherDeps, path.join(copy, "node_modules"), directoryLink);
      }
      const after = await read();

      if (outcome === "refused") {
        expect(after).toHaveProperty("notStarted");
        return;
      }
      if ("notStarted" in after) throw new Error(after.notStarted);
      expect(after.digest === before.digest).toBe(outcome === "same" || outcome === "lockfile");
      expect(after.dependencies?.target).toBe(deps);
      expect(after.dependencies?.lockfile === before.dependencies?.lockfile).toBe(
        outcome !== "lockfile",
      );
    },
  );

  it("refuses an artifact id that leaves the configured folder", async () => {
    const result = await readArtifactEvidence(
      [{ name: "Syn3h-stable", target: "/tmp" }],
      { link: "Syn3h-stable", artifact: "../etc", exclude: [], dependencies: null },
      null,
    );
    expect(result).toHaveProperty("notStarted");
  });
});
