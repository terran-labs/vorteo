import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { expect, it, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "../../workspace-registry.js";
import { ProjectFactoryStateStore, projectFactoryStatePath } from "../project/state.js";
import { createLeanBootstrap, type LeanBootstrapDependencies } from "./bootstrap.js";
import type { LeanGitHubFacts } from "./github.js";
import { createLeanHandlers } from "./handlers.js";
import type { IssueLedger } from "./issue-state.js";
import { createShadowObservationStore } from "./shadow-observations.js";
import { recoverPausedLean, settleLeanStop } from "./pause.js";
import { createLeanStateStore } from "./state.js";
import { LEAN_PROTOCOL_MAJOR, type RunnerRef } from "./types.js";

const ports = vi.hoisted(() => ({
  facts: vi.fn(),
  rest: vi.fn(),
  merge: vi.fn(),
}));
vi.mock("./github-client.js", () => ({
  createLeanGitHubClient: () => ({ rest: ports.rest }),
}));
vi.mock("./github.js", async (load) => ({
  ...(await load<typeof import("./github.js")>()),
  createLeanGitHub: () => ({
    readFacts: ports.facts,
    readIssueGateInputs: async () => null,
    gateDeps: { readEvidence: ports.merge, dispatchMerge: ports.merge },
  }),
}));

const projectId = "shadow-fixture";
const repository = "example/synthetic";
const serverId = "host";
const installation = `${serverId}/${projectId}`;
const issue = 7;
const head = "1".repeat(40);
const base = "2".repeat(40);
const branch = `factory/issue-${issue}`;
const planRevision = "3".repeat(64);
const privateText = "SYNTHETIC_PRIVATE_SENTINEL";
const date = new Date().toISOString();

it("attempts the engine stop and paused runner cleanup after earlier failures", async () => {
  const pending = new Error("startup failed");
  const engine = new Error("engine stop failed");
  const close = vi.fn();
  await expect(
    settleLeanStop([
      () => Promise.reject(pending),
      () => Promise.reject(engine),
      (failed) => close(failed),
    ]),
  ).rejects.toMatchObject({ errors: [pending, engine] });
  expect(close).toHaveBeenCalledExactlyOnceWith(true);
});

it("attempts an acknowledged hosted close after interruption fails and retains the lease", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-pause-"));
  try {
    const state = createLeanStateStore(home);
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "saved-workspace",
      projectId,
      cwd: home,
      kind: "directory",
      displayName: "Fixture",
      title: "Fixture",
      createdAt: date,
      updatedAt: date,
    });
    const lease = fixtureFacts("review-rehearsal").leases[0]!;
    await state.mutate(projectId, (ledger) => {
      ledger.leases[issue] = lease;
      ledger.runners.runner = {
        agentId: "runner",
        role: "lead",
        serverId: null,
        account: "codex",
        accountDefinition: null,
        providerType: "codex",
        issue,
        attempt: 1,
        openedAt: date,
        closedAt: null,
        closeReason: null,
      };
    });
    const close = vi.fn(async () => {
      throw new Error("Host is reconnecting");
    });
    const release = vi.fn(async () => true);
    await expect(
      recoverPausedLean({
        projectId,
        serverId,
        paseoHome: home,
        state,
        claimMode: async () => "legacy",
        readProject: async () => ({
          enabled: true,
          paused: true,
          mode: "lean",
          repository,
          roles: {},
          workers: {
            planning: true,
            workerProfileId: null,
            reviewerProfileId: null,
            plannerProfileId: null,
          },
        }),
        workspaces: { get: async () => workspace },
        runner: {
          agentManager: {
            getAgent: () => ({
              workspaceId: workspace.workspaceId,
              provider: "codex",
              session: { isDurablyHosted: () => true },
            }),
            hasInFlightRun: () => true,
            cancelAgentRun: async () => ({ status: "refused" }),
            closeAgent: close,
          },
          agentStorage: { get: async () => null },
        },
        github: {
          rest: async () => {
            throw new Error("Unexpected GitHub call");
          },
        },
        canReleaseLeases: release,
        now: () => new Date(date),
      }),
    ).rejects.toThrow("Factory pause could not stop every owned runner.");
    expect(close).toHaveBeenCalledExactlyOnceWith("runner", { onlyIfIdle: true });
    expect(release).not.toHaveBeenCalled();
    expect((await state.read(projectId)).leases[issue]).toEqual(lease);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

function fixtureFacts(mode: "dry-run" | "review-rehearsal"): LeanGitHubFacts {
  const entry = {
    number: issue,
    title: privateText,
    labels: ["factory:ready"],
    trust: { trusted: true } as const,
    heavy: false,
    priority: false,
    createdAt: date,
    plan: { revision: planRevision, files: [privateText], postedAt: date, heavy: false },
    go: { at: date, files: [privateText] },
    questions: [],
    sendBacks: [],
  };
  return {
    issues: mode === "dry-run" ? [entry, { ...entry, number: 9 }] : [entry],
    pulls:
      mode === "dry-run"
        ? []
        : [
            {
              number: 8,
              head,
              branch,
              sameRepo: true,
              files: [privateText],
              checks: "passing",
              mergeable: true,
              trustedThreadsOpen: 0,
              labels: [],
            },
          ],
    leases: [
      {
        issue,
        branch,
        installation,
        renewedAt: date,
        seenUnchangedSince: date,
        expiresAt: new Date(Date.parse(date) + 120 * 60_000).toISOString(),
        protocol: LEAN_PROTOCOL_MAJOR,
        released: false,
      },
    ],
    verdicts: [],
    acceptances: [],
    defaultBranchSha: base,
    readAt: date,
    merged: [],
  };
}

function configureGitHub(mode: "dry-run" | "review-rehearsal") {
  const command = { run: "exit 99", where: "host" };
  const config = Buffer.from(
    JSON.stringify({
      schema: "vorteo-factory",
      version: 1,
      mode: "lean",
      shadow: mode,
      order: [installation],
      runners: { placement: "host" },
      providers: { builder: "codex" },
      release: {
        checkout: { name: "synthetic" },
        identity: "commit",
        channels: { beta: { tag: "beta" }, stable: { tag: "stable" } },
        gates: { beta: [], stable: [] },
        steps: {
          deployBeta: command,
          verifyBeta: command,
          promote: command,
          verifyStable: command,
          rollback: { kind: "none", where: "host" },
        },
      },
    }),
  );
  const blob = createHash("sha1").update(`blob ${config.length}\0`).update(config).digest("hex");
  const tree = "4".repeat(40);
  const directory = "5".repeat(40);
  const root = `repos/${repository}`;
  const reads = new Map<string, unknown>([
    [root, { full_name: repository, default_branch: "main" }],
    [
      `${root}/git/ref/heads/main`,
      { ref: "refs/heads/main", object: { type: "commit", sha: base } },
    ],
    [`${root}/git/commits/${base}`, { sha: base, tree: { sha: tree } }],
    [
      `${root}/git/trees/${tree}`,
      {
        sha: tree,
        truncated: false,
        tree: [{ path: ".github", mode: "040000", type: "tree", sha: directory }],
      },
    ],
    [
      `${root}/git/trees/${directory}`,
      {
        sha: directory,
        truncated: false,
        tree: [{ path: "vorteo-factory.json", mode: "100644", type: "blob", sha: blob }],
      },
    ],
    [
      `${root}/git/blobs/${blob}`,
      { sha: blob, encoding: "base64", content: config.toString("base64") },
    ],
  ]);
  ports.rest.mockImplementation(async (method, route) => {
    if (method !== "GET" || !reads.has(route))
      throw new Error(`Unexpected fixture request ${method} ${route}`);
    return { status: 200, body: reads.get(route) };
  });
}

it.each(["dry-run", "review-rehearsal"] as const)(
  "persists redacted %s observations through the authenticated owner view without merge or delivery",
  async (mode) => {
    vi.resetAllMocks();
    configureGitHub(mode);
    const facts = fixtureFacts(mode);
    ports.facts.mockImplementation(async () => structuredClone(facts));
    const home = await mkdtemp(join(tmpdir(), "factory-shadow-"));
    const projects = new ProjectFactoryStateStore(projectFactoryStatePath(home));
    const project = createPersistedProjectRecord({
      projectId,
      kind: "git",
      rootPath: home,
      displayName: "Fixture",
      createdAt: date,
      updatedAt: date,
    });
    await projects.mutate((data) => {
      data.projects[projectId] = {
        repository,
        enabled: true,
        paused: false,
        mode: "lean",
        roles: {},
        workers: {
          workerProfileId: null,
          reviewerProfileId: null,
          plannerProfileId: null,
          planning: true,
        },
        home: { environment: "host", projectId },
      };
    });
    const delivery = vi.fn(async () => null);
    const ensureConversation = vi.fn(async () => null);
    const createAgent = vi.fn(async () => {
      throw new Error("Unexpected fixture runner launch.");
    });
    const publisher = {
      privateRoot: join(home, "git"),
      socketRoot: join(home, "socket"),
      codexPath: "/fixture/bin/codex",
    };
    const deps = {
      paseoHome: home,
      serverId,
      localEnvironment: "host",
      logger: createTestLogger(),
      settings: () => MutableDaemonConfigSchema.parse({}),
      managedBuilderPublication: async () => publisher,
      factoryAccounts: { providerType: ({ provider }: { provider?: string }) => provider ?? null },
      runner: {
        createAgent,
        agentManager: { getAgent: () => null, hasInFlightRun: () => false },
        agentStorage: { get: async () => null },
        logger: createTestLogger(),
      },
      workspace: { projects: { get: async () => project }, workspaces: {} },
      delivery,
      ensureConversation,
      operations: { questions: {} },
    } as unknown as LeanBootstrapDependencies;
    const ledger = createLeanStateStore(home);
    function closedRunner(agentId: string, role: RunnerRef["role"]) {
      return {
        agentId,
        role,
        issue,
        serverId: null,
        account: null,
        accountDefinition: null,
        providerType: "claude",
        attempt: 1,
        openedAt: date,
        closedAt: date,
        closeReason: privateText,
      };
    }
    await ledger.mutate(projectId, (data: IssueLedger) => {
      data.leases[issue] = facts.leases[0]!;
      if (mode === "dry-run") return;
      const reviewer = closedRunner("reviewer", "reviewer");
      data.runners.reviewer = reviewer;
      data.runners.lead = closedRunner("lead", "foreman-op");
      data.localVerdicts = {
        [issue]: {
          sha: head,
          approved: true,
          reviewer,
          source: "local-runner",
          findings: privateText,
        },
      };
      data.acceptances[issue] = [
        {
          sha: head,
          planRevision,
          outcome: "accepted",
          improvements: [privateText],
          session: "lead",
          source: "local-session",
          at: date,
        },
      ];
    });
    const before = await ledger.read(projectId);
    let bootstrap = createLeanBootstrap(deps);
    function handlers() {
      return createLeanHandlers(bootstrap.runtime, undefined, { readShadow: bootstrap.readShadow });
    }
    const owner = { principalId: "owner", credential: "password" };
    async function view() {
      return handlers().invokeSocket("factory.lean.view", { projectId }, owner);
    }
    try {
      bootstrap.activate();
      await bootstrap.mode.start(projectId);
      const expected =
        mode === "dry-run"
          ? ["discovered", "discovered"]
          : ["acceptance", "delivery-held", "merge-held", "review"];
      await vi.waitFor(async () => {
        const read = await bootstrap.readShadow(projectId);
        expect(read?.entries.map((entry) => entry.decision).sort()).toEqual(expected);
      });
      const history = (await bootstrap.readShadow(projectId))?.entries;
      expect(history?.every((item) => item.mode === mode)).toBe(true);
      if (mode === "dry-run") {
        expect(history).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ issue, head: null, reason: "tracked" }),
            expect.objectContaining({ issue: 9, head: null, reason: "ready" }),
          ]),
        );
      } else {
        expect(history).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ issue, head, reason: "accepted", decidedAt: date }),
            expect.objectContaining({
              issue,
              head,
              reason: "rehearsal-policy",
              decision: "merge-held",
            }),
          ]),
        );
      }
      expect(await view()).toMatchObject({ shadow: history });
      expect(JSON.stringify(history)).not.toContain(privateText);
      if (mode === "dry-run") expect(await ledger.read(projectId)).toEqual(before);
      await bootstrap.shutdown();

      const priorReads = ports.facts.mock.calls.length;
      bootstrap = createLeanBootstrap(deps);
      bootstrap.activate();
      await bootstrap.mode.start(projectId);
      await vi.waitFor(() => expect(ports.facts.mock.calls.length).toBeGreaterThan(priorReads));
      if (mode === "dry-run") {
        await projects.mutate((data) => {
          data.projects[projectId]!.paused = true;
        });
        await expect(bootstrap.mode.stop(projectId, "pause")).rejects.toThrow(
          "lacks verified authority to release its owned leases",
        );
        expect(await ledger.read(projectId)).toEqual(before);
        expect(await view()).toMatchObject({
          shadow: history,
          readiness: { ownerActions: false, deliveryActions: false },
        });
      } else {
        await bootstrap.shutdown();
      }
      expect((await bootstrap.readShadow(projectId))?.entries).toEqual(history);
      await expect(
        handlers().invokeSocket(
          "factory.lean.view",
          { projectId },
          { principalId: "owner", credential: null },
        ),
      ).rejects.toThrow(/cannot read/);
      const storage = join(home, "factory", "lean", "shadow");
      const [file] = await readdir(storage);
      expect(await readFile(join(storage, file!), "utf8")).not.toContain(privateText);
      expect(delivery).not.toHaveBeenCalled();
      expect(createAgent).not.toHaveBeenCalled();
      expect(ports.merge).not.toHaveBeenCalled();
      expect(ports.rest.mock.calls.every(([method]) => method === "GET")).toBe(true);
    } finally {
      await bootstrap.shutdown();
      await rm(home, { recursive: true, force: true });
    }
  },
);

it("preserves damaged shadow evidence and recovers from a failed write", async () => {
  const home = await mkdtemp(join(tmpdir(), "factory-shadow-damage-"));
  const warn = vi.fn();
  const store = createShadowObservationStore({ home, now: () => new Date(date), logger: { warn } });
  const write = store.writer(projectId, repository, async () => true);
  const observation = [
    { issue, head, decision: "discovered", reason: "ready", decidedAt: null },
  ] as const;
  try {
    await write("dry-run", observation);
    const directory = join(home, "factory", "lean", "shadow");
    const [name] = await readdir(directory);
    const path = join(directory, name!);
    const damaged = `{"incomplete":"${privateText}"`;
    await writeFile(path, damaged);

    await expect(store.list(projectId, repository)).resolves.toEqual([]);
    await expect(write("dry-run", observation)).resolves.toBeUndefined();
    expect(await readFile(path, "utf8")).toBe(damaged);

    await rm(path);
    const blockedWrite = store.writer(projectId, repository, async () => {
      await mkdir(path);
      return true;
    });
    await expect(blockedWrite("dry-run", observation)).resolves.toBeUndefined();
    expect(await readdir(directory)).toEqual([name]);
    expect(warn.mock.calls).toEqual([
      ["Factory shadow observations could not be read"],
      ["Factory shadow observations could not be read"],
      ["Factory shadow observations could not be recorded"],
    ]);

    await rm(path, { recursive: true });
    await write("dry-run", observation);
    await expect(store.list(projectId, repository)).resolves.toEqual([
      { ...observation[0], mode: "dry-run", observedAt: date },
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("binds serialized setup validation to the current checkout and reviewed policy", async () => {
  vi.resetAllMocks();
  configureGitHub("dry-run");
  const home = await mkdtemp(join(tmpdir(), "factory-setup-approval-"));
  let origin = repository;
  const bootstrap = createLeanBootstrap({
    paseoHome: home,
    serverId,
    setupRepository: async () => origin,
    workspace: {
      projects: {
        get: async () =>
          createPersistedProjectRecord({
            projectId,
            kind: "git",
            rootPath: home,
            displayName: "Fixture",
            createdAt: date,
            updatedAt: date,
          }),
      },
    },
  } as unknown as LeanBootstrapDependencies);
  const request = { projectId, repository, approvedPolicy: { branch: "main", commit: base } };
  try {
    await expect(bootstrap.mode.validateSetupActivation?.(request)).resolves.toBeUndefined();
    await expect(
      bootstrap.mode.validateSetupActivation?.({ projectId, repository }),
    ).rejects.toThrow("Reload Vorteo");
    await expect(
      bootstrap.mode.validateSetupActivation?.({
        ...request,
        approvedPolicy: { branch: "replacement", commit: base },
      }),
    ).rejects.toThrow("approved Factory policy changed");
    origin = "example/other";
    ports.rest.mockImplementation(async (_method, route) => {
      if (route === "repos/example/other")
        return { status: 200, body: { full_name: origin, default_branch: "main" } };
      return {
        status: 200,
        body: { ref: "refs/heads/main", object: { type: "commit", sha: base } },
      };
    });
    await expect(bootstrap.mode.validateSetupActivation?.(request)).rejects.toThrow(
      "approved Factory policy changed",
    );
    expect(ports.rest.mock.calls.every(([method]) => method === "GET")).toBe(true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("continues recovering and reconciling another issue when one issue fails recovery", async () => {
  vi.resetAllMocks();
  configureGitHub("review-rehearsal");
  const baseRest = ports.rest.getMockImplementation()!;
  ports.rest.mockImplementation(async (method: string, route: string, body?: unknown) => {
    if (method === "GET" && route === `repos/${repository}/git/ref/heads/factory/issue-9`) {
      return { status: 200, body: { object: { sha: head } } };
    }
    return baseRest(method, route, body);
  });
  const home = await mkdtemp(join(tmpdir(), "factory-recover-isolation-"));
  const projects = new ProjectFactoryStateStore(projectFactoryStatePath(home));
  const warn = vi.fn();
  const baseFacts = fixtureFacts("review-rehearsal");
  const multiFacts: LeanGitHubFacts = {
    ...baseFacts,
    leases: [
      baseFacts.leases[0]!,
      { ...baseFacts.leases[0]!, issue: 9, branch: "factory/issue-9" },
    ],
    pulls: [baseFacts.pulls[0]!, { ...baseFacts.pulls[0]!, number: 19, branch: "factory/issue-9" }],
    issues: [
      baseFacts.issues[0]!,
      {
        ...baseFacts.issues[0]!,
        number: 9,
        title: "Second healthy issue",
      },
    ],
  };
  ports.facts.mockImplementation(async (tracked?: readonly number[]) => {
    if (tracked?.length === 1 && tracked[0] === issue) {
      throw new Error("Simulated issue #7 recovery failure");
    }
    return multiFacts;
  });
  try {
    await projects.mutate((data) => {
      data.projects[projectId] = {
        enabled: true,
        paused: false,
        mode: "lean",
        repository,
        roles: {},
        workers: {
          planning: true,
          workerProfileId: null,
          reviewerProfileId: null,
          plannerProfileId: null,
        },
        home: { environment: "host", projectId },
      };
    });
    const ledger = createLeanStateStore(home);
    await ledger.mutate(projectId, (data: IssueLedger) => {
      data.local.runners = 2;
      data.leases[issue] = multiFacts.leases[0]!;
      data.leases[9] = multiFacts.leases[1]!;
      const reviewer9 = {
        agentId: "reviewer-9",
        role: "reviewer" as const,
        issue: 9,
        serverId: null,
        account: null,
        accountDefinition: null,
        providerType: "claude",
        attempt: 1,
        openedAt: date,
        closedAt: date,
        closeReason: "done",
      };
      data.runners["reviewer-9"] = reviewer9;
      data.localVerdicts = {
        9: {
          sha: head,
          approved: true,
          reviewer: reviewer9,
          source: "local-runner",
          findings: null,
        },
      };
    });
    const publisher = {
      privateRoot: join(home, "git"),
      socketRoot: join(home, "socket"),
      codexPath: "/fixture/bin/codex",
    };
    const deps = {
      paseoHome: home,
      serverId,
      localEnvironment: "host",
      logger: { ...createTestLogger(), warn },
      settings: () => MutableDaemonConfigSchema.parse({}),
      managedBuilderPublication: async () => publisher,
      factoryAccounts: { providerType: ({ provider }: { provider?: string }) => provider ?? null },
      workspace: {
        projects: {
          get: async () =>
            createPersistedProjectRecord({
              projectId,
              kind: "git",
              rootPath: home,
              displayName: "Fixture",
              createdAt: date,
              updatedAt: date,
            }),
        },
        workspaces: {},
      },
      runner: {
        logger: createTestLogger(),
        createAgent: vi.fn(async () => {
          throw new Error("Unexpected fixture runner launch.");
        }),
        agentManager: {
          getAgent: () => null,
          hasInFlightRun: () => false,
          subscribe: () => () => {},
        },
        agentStorage: { get: async () => null },
      },
      delivery: vi.fn(async () => null),
      ensureConversation: vi.fn(async () => null),
      operations: { questions: {} },
    } as unknown as LeanBootstrapDependencies;
    const bootstrap = createLeanBootstrap(deps);
    try {
      bootstrap.activate();
      await bootstrap.mode.start(projectId);
      await vi.waitFor(async () => {
        const read = await bootstrap.readShadow(projectId);
        expect(read?.entries.some((entry) => entry.issue === 9)).toBe(true);
      });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ projectId, issue }),
        "Lean Factory issue recovery failed",
      );
    } finally {
      await bootstrap.shutdown();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
