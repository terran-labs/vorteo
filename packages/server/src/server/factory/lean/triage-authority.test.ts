import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { expect, it, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createPersistedProjectRecord } from "../../workspace-registry.js";
import { ProjectFactoryStateStore, projectFactoryStatePath } from "../project/state.js";
import { createLeanBootstrap, type LeanBootstrapDependencies } from "./bootstrap.js";
import type { LeanGitHubFacts } from "./github.js";
import type { LeanRuntimeOptions } from "./runtime.js";
import type { TriageEvaluatorInput } from "./triage.js";
import { LEAN_PROTOCOL_MAJOR } from "./types.js";

const harness = vi.hoisted(() => ({
  facts: vi.fn(),
  rest: vi.fn(),
  evaluate: vi.fn<(input: TriageEvaluatorInput) => Promise<string | null>>(),
  capturedRuntimeOptions: [] as LeanRuntimeOptions[],
  stuckFile: null as string | null,
}));

vi.mock("../../bounded-file-read.js", async (load) => {
  const actual = await load<typeof import("../../bounded-file-read.js")>();
  return {
    ...actual,
    readBoundedRegularFile: (file: string, maxBytes: number) =>
      harness.stuckFile && file.endsWith(harness.stuckFile)
        ? new Promise(() => {})
        : actual.readBoundedRegularFile(file, maxBytes),
  };
});

vi.mock("./github-client.js", () => ({
  createLeanGitHubClient: () => ({ rest: harness.rest }),
}));

vi.mock("./github.js", async (load) => ({
  ...(await load<typeof import("./github.js")>()),
  createLeanGitHub: () => ({
    readFacts: harness.facts,
    readIssueGateInputs: async () => null,
    gateDeps: { readEvidence: vi.fn(), dispatchMerge: vi.fn() },
  }),
}));

vi.mock("../project/trust.js", async (load) => ({
  ...(await load<typeof import("../project/trust.js")>()),
  readTrustedAccounts: async () => async (login: string | null | undefined) =>
    login?.toLowerCase() === "alice",
  readIssueFacts: async (_github: unknown, repo: string, issueNumber: number) => ({
    number: issueNumber,
    title: "Trusted issue for authority test",
    url: `https://github.com/${repo}/issues/${issueNumber}`,
    body: "Self-contained implementation request.",
    createdAt: "2026-12-03T12:00:00.000Z",
    author: { login: "alice" },
    userContentEdits: { totalCount: 0, nodes: [] },
    timelineItems: { nodes: [] },
    comments: { totalCount: 0, nodes: [] },
  }),
}));

vi.mock("./triage-ports.js", async (load) => ({
  ...(await load<typeof import("./triage-ports.js")>()),
  createConfinedTriageEvaluator: () => ({
    evaluate: (input: TriageEvaluatorInput) => harness.evaluate(input),
  }),
}));

vi.mock("./runtime.js", async (load) => {
  const actual = await load<typeof import("./runtime.js")>();
  return {
    ...actual,
    createLeanRuntime: (
      options: LeanRuntimeOptions,
      group: Parameters<typeof actual.createLeanRuntime>[1],
    ) => {
      harness.capturedRuntimeOptions.push(options);
      return actual.createLeanRuntime(options, group);
    },
  };
});

const projectId = "triage-authority-fixture";
const repository = "example/synthetic";
const serverId = "host";
const installation = `${serverId}/${projectId}`;
const otherInstallation = `other-host/${projectId}`;
const date = "2026-12-03T12:00:00.000Z";

interface ConfigSnapshot {
  commit: string;
  primary: string;
  shadow?: "review-rehearsal";
  triageEnabled: boolean;
  release?: boolean;
}

const releaseCommand = { run: "exit 99", where: "host" };
const releaseRecipe = {
  checkout: { name: "synthetic" },
  identity: "commit",
  channels: { beta: { tag: "beta" }, stable: { tag: "stable" } },
  gates: { beta: [], stable: [] },
  steps: {
    deployBeta: releaseCommand,
    verifyBeta: releaseCommand,
    promote: releaseCommand,
    verifyStable: releaseCommand,
    rollback: { kind: "none", where: "host" },
  },
};

function encodeGitObject(snapshot: ConfigSnapshot) {
  const config = Buffer.from(
    JSON.stringify({
      schema: "vorteo-factory",
      version: 1,
      mode: "lean",
      ...(snapshot.shadow ? { shadow: snapshot.shadow } : {}),
      order: [snapshot.primary],
      runners: { placement: "host" },
      providers: { builder: "codex" },
      triage: {
        enabled: snapshot.triageEnabled,
        intervalMinutes: 15,
        maxIssuesPerTick: 5,
      },
      ...(snapshot.release ? { release: releaseRecipe } : {}),
    }),
  );
  const blob = createHash("sha1").update(`blob ${config.length}\0`).update(config).digest("hex");
  const tree = createHash("sha1").update(`tree:${snapshot.commit}`).digest("hex");
  const directory = createHash("sha1").update(`dir:${snapshot.commit}`).digest("hex");
  return { config, blob, tree, directory };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function setupBootstrapFixture(
  home: string,
  activeSnapshot: () => ConfigSnapshot,
  snapshots: Record<string, ConfigSnapshot>,
  options?: {
    issueNumber?: number;
    issueLabels?: string[];
    onPublisherRead?: () => void;
    graphRuns?: LeanBootstrapDependencies["graphRuns"];
  },
) {
  const issueNumber = options?.issueNumber ?? 42;
  const issueLabels = options?.issueLabels ?? [];
  const labelPosts: string[] = [];
  const objects = new Map(
    Object.values(snapshots).map((snap) => [snap.commit, encodeGitObject(snap)]),
  );
  const root = `repos/${repository}`;

  harness.rest.mockImplementation(async (method: string, route: string, body?: unknown) => {
    if (method === "POST" && route === `${root}/issues/${issueNumber}/labels`) {
      labelPosts.push(JSON.stringify(body));
      return { status: 200, body: [] };
    }
    if (method !== "GET") {
      throw new Error(`Unexpected fixture write ${method} ${route}`);
    }
    const current = activeSnapshot();
    if (route === root) {
      return {
        status: 200,
        body: { full_name: repository, default_branch: "main", owner: { login: "example" } },
      };
    }
    if (route === `${root}/git/ref/heads/main`) {
      return {
        status: 200,
        body: { ref: "refs/heads/main", object: { type: "commit", sha: current.commit } },
      };
    }
    for (const [commit, encoded] of objects) {
      if (route === `${root}/git/commits/${commit}`) {
        return { status: 200, body: { sha: commit, tree: { sha: encoded.tree } } };
      }
      if (route === `${root}/git/trees/${encoded.tree}`) {
        return {
          status: 200,
          body: {
            sha: encoded.tree,
            truncated: false,
            tree: [{ path: ".github", mode: "040000", type: "tree", sha: encoded.directory }],
          },
        };
      }
      if (route === `${root}/git/trees/${encoded.directory}`) {
        return {
          status: 200,
          body: {
            sha: encoded.directory,
            truncated: false,
            tree: [
              { path: "vorteo-factory.json", mode: "100644", type: "blob", sha: encoded.blob },
            ],
          },
        };
      }
      if (route === `${root}/git/blobs/${encoded.blob}`) {
        return {
          status: 200,
          body: {
            sha: encoded.blob,
            encoding: "base64",
            content: encoded.config.toString("base64"),
          },
        };
      }
    }
    if (route === `${root}/issues?state=open&per_page=100&page=1`) {
      return {
        status: 200,
        body: [
          {
            number: issueNumber,
            state: "open",
            title: "Trusted issue for authority test",
            html_url: `https://github.com/${repository}/issues/${issueNumber}`,
            updated_at: date,
            labels: issueLabels.map((name) => ({ name })),
          },
        ],
      };
    }
    if (route === `${root}/issues/${issueNumber}`) {
      return {
        status: 200,
        body: {
          number: issueNumber,
          state: "open",
          title: "Trusted issue for authority test",
          body: "Self-contained implementation request.",
          html_url: `https://github.com/${repository}/issues/${issueNumber}`,
          created_at: date,
          updated_at: date,
          user: { login: "alice" },
          author_association: "OWNER",
          labels: issueLabels.map((name) => ({ name })),
        },
      };
    }
    if (route === `${root}/issues/${issueNumber}/comments?per_page=100&page=1`) {
      return { status: 200, body: [] };
    }
    if (route === `${root}/issues/${issueNumber}/timeline?per_page=100&page=1`) {
      return { status: 200, body: [] };
    }
    if (route === `${root}/collaborators?permission=push&per_page=100&page=1`) {
      return {
        status: 200,
        body: [{ login: "alice", permissions: { admin: true, maintain: true, push: true } }],
      };
    }
    if (route === `${root}/git/matching-refs/heads/factory/issue-`) {
      return { status: 200, body: [] };
    }
    if (route === `${root}/git/ref/heads/factory/issue-${issueNumber}`) {
      return { status: 404, body: { message: "Not Found" } };
    }
    throw new Error(`Unexpected fixture request ${method} ${route}`);
  });

  const projects = new ProjectFactoryStateStore(projectFactoryStatePath(home));
  const project = createPersistedProjectRecord({
    projectId,
    kind: "git",
    rootPath: home,
    displayName: "Authority Fixture",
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

  const publisher = {
    privateRoot: join(home, "git"),
    socketRoot: join(home, "socket"),
    codexPath: "/fixture/bin/codex",
  };
  const warn = vi.fn();
  const deps = {
    paseoHome: home,
    serverId,
    localEnvironment: "host",
    logger: { ...createTestLogger(), warn },
    graphRuns: options?.graphRuns,
    settings: () => MutableDaemonConfigSchema.parse({}),
    managedBuilderPublication: async () => {
      options?.onPublisherRead?.();
      return publisher;
    },
    factoryAccounts: { providerType: ({ provider }: { provider?: string }) => provider ?? null },
    runner: {
      createAgent: vi.fn(async () => {
        throw new Error("Unexpected fixture runner launch.");
      }),
      agentManager: {
        getAgent: () => null,
        hasInFlightRun: () => false,
        subscribe: () => () => {},
      },
      agentStorage: { get: async () => null },
      logger: createTestLogger(),
    },
    workspace: { projects: { get: async () => project }, workspaces: {} },
    delivery: vi.fn(async () => null),
    ensureConversation: vi.fn(async () => null),
    operations: {
      questions: {
        readQuestions: vi.fn(async () => []),
        mutateQuestions: vi.fn(async () => []),
      },
    },
  } as unknown as LeanBootstrapDependencies;

  return { bootstrap: createLeanBootstrap(deps), labelPosts, warn };
}

it("keeps intake epoch stable in review-rehearsal while triage stays disabled", async () => {
  vi.resetAllMocks();
  harness.capturedRuntimeOptions.length = 0;
  const commitA = "a".repeat(40);
  const snapshotA: ConfigSnapshot = {
    commit: commitA,
    primary: installation,
    shadow: "review-rehearsal",
    triageEnabled: true,
  };
  const facts: LeanGitHubFacts = {
    issues: [
      {
        number: 7,
        title: "Rehearsal issue",
        body: "Rehearsal body",
        labels: ["factory:ready"],
        trust: { trusted: true, reason: "owner" },
        plan: null,
        go: false,
        needsOwner: false,
        updatedAt: date,
      },
    ],
    prs: [],
    leases: [
      {
        issue: 7,
        branch: "factory/issue-7",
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
    defaultBranchSha: commitA,
    readAt: date,
    merged: [],
  };
  harness.facts.mockImplementation(async () => structuredClone(facts));

  const home = await mkdtemp(join(tmpdir(), "factory-rehearsal-fence-"));
  try {
    const { bootstrap, labelPosts } = await setupBootstrapFixture(
      home,
      () => snapshotA,
      { [commitA]: snapshotA },
      { issueNumber: 7, issueLabels: ["factory:ready"] },
    );
    try {
      bootstrap.activate();
      await bootstrap.mode.start(projectId);
      await vi.waitFor(() => {
        expect(harness.capturedRuntimeOptions.length).toBeGreaterThan(0);
      });
      const runtimeOptions = harness.capturedRuntimeOptions[0]!;
      const epoch = await runtimeOptions.laneEpoch("intake");
      expect(epoch).not.toBeNull();
      expect(await runtimeOptions.fenceLane("intake", epoch!)).toBe(true);
      expect(await runtimeOptions.laneEpoch("intake")).toBe(epoch);
      expect(await runtimeOptions.fenceLane("intake", epoch!)).toBe(true);
      expect(harness.evaluate).not.toHaveBeenCalled();
      expect(labelPosts).toEqual([]);
    } finally {
      await bootstrap.shutdown();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("starts Factory without waiting for graph bindings that are never read", async () => {
  vi.resetAllMocks();
  harness.stuckFile = "graph-bindings.json";
  const commit = "a".repeat(40);
  const snapshot: ConfigSnapshot = { commit, primary: installation, triageEnabled: false };
  const none = { issues: [], prs: [], leases: [], verdicts: [], acceptances: [], merged: [] };
  harness.facts.mockImplementation(async () => ({
    ...none,
    pulls: [],
    defaultBranchSha: commit,
    readAt: date,
  }));
  const home = await mkdtemp(join(tmpdir(), "factory-stuck-binding-"));
  try {
    const load = vi.fn();
    const { bootstrap, warn } = await setupBootstrapFixture(
      home,
      () => snapshot,
      { [commit]: snapshot },
      { graphRuns: { graphs: { load } } },
    );
    const reason = "The graph binding was not read in time.";
    const wasUpWhenGivenUp: boolean[] = [];
    warn.mockImplementation((about: { reason?: string }) => {
      if (about.reason === reason) wasUpWhenGivenUp.push(bootstrap.runtime(projectId) !== null);
    });
    try {
      bootstrap.activate();
      await bootstrap.mode.start(projectId);
      await vi.waitFor(() => expect(harness.facts).toHaveBeenCalled(), { timeout: 4000 });
      expect(bootstrap.runtime(projectId)).not.toBeNull();
      await vi.waitFor(
        () => expect(warn).toHaveBeenCalledWith({ projectId, reason }, "Practice mode stays off"),
        { timeout: 4000 },
      );
      // The project's Factory was up before the reading was given up, so it did not wait for it.
      expect(wasUpWhenGivenUp[0]).toBe(true);
    } finally {
      await bootstrap.shutdown();
    }
  } finally {
    harness.stuckFile = null;
    await rm(home, { recursive: true, force: true });
  }
});

it("invalidates a suspended live triage pass when primary ownership leaves and returns between reads", async () => {
  vi.resetAllMocks();
  harness.capturedRuntimeOptions.length = 0;
  const commitA = "a".repeat(40);
  const commitB = "b".repeat(40);
  const commitC = "c".repeat(40);
  const snapshots: Record<string, ConfigSnapshot> = {
    [commitA]: { commit: commitA, primary: installation, triageEnabled: true },
    [commitB]: { commit: commitB, primary: otherInstallation, triageEnabled: true },
    [commitC]: { commit: commitC, primary: installation, triageEnabled: true },
  };
  let currentCommit = commitA;

  const facts: LeanGitHubFacts = {
    issues: [
      {
        number: 7,
        title: "Already active issue for runtime handle",
        body: "Active",
        labels: ["factory:ready"],
        trust: { trusted: true, reason: "owner" },
        plan: null,
        go: false,
        needsOwner: false,
        updatedAt: date,
      },
    ],
    prs: [],
    leases: [],
    verdicts: [],
    acceptances: [],
    defaultBranchSha: commitA,
    readAt: date,
    merged: [],
  };
  harness.facts.mockImplementation(async () => structuredClone(facts));

  const evalStarted = createDeferred<void>();
  const releaseEval = createDeferred<string | null>();
  harness.evaluate.mockImplementation(async () => {
    evalStarted.resolve();
    return releaseEval.promise;
  });

  const home = await mkdtemp(join(tmpdir(), "factory-authority-bounce-"));
  try {
    const { bootstrap, labelPosts, warn } = await setupBootstrapFixture(
      home,
      () => snapshots[currentCommit]!,
      snapshots,
      { issueNumber: 42, issueLabels: [] },
    );
    try {
      bootstrap.activate();
      await bootstrap.mode.start(projectId);
      await evalStarted.promise;
      await vi.waitFor(() => {
        expect(harness.capturedRuntimeOptions.length).toBeGreaterThan(0);
      });

      const runtimeOptions = harness.capturedRuntimeOptions[0]!;
      const epochBefore = await runtimeOptions.laneEpoch("intake");
      expect(epochBefore).not.toBeNull();

      // Authority moves to another primary (commitB) and returns to this host (commitC)
      // with zero intervening reads before the suspended pass resumes and checks authority.
      currentCommit = commitB;
      currentCommit = commitC;

      releaseEval.resolve(
        JSON.stringify({
          verdict: "ready",
          summary: "Clear implementation task",
          reason: "Trusted author and self-contained scope",
        }),
      );

      await vi.waitFor(async () => {
        expect(await runtimeOptions.fenceLane("intake", epochBefore!)).toBe(false);
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(harness.evaluate).toHaveBeenCalledTimes(1);
      expect(labelPosts).toEqual([]);
      expect(warn).not.toHaveBeenCalledWith(expect.anything(), "Lean Factory triage pass failed");
    } finally {
      await bootstrap.shutdown();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("keeps a failed owner configuration read during delivery attachment a handled retry", async () => {
  vi.resetAllMocks();
  harness.capturedRuntimeOptions.length = 0;
  const commitA = "a".repeat(40);
  const snapshotA: ConfigSnapshot = {
    commit: commitA,
    primary: installation,
    triageEnabled: false,
    release: true,
  };
  const facts: LeanGitHubFacts = {
    issues: [
      {
        number: 7,
        title: "Active issue for runtime handle",
        body: "Active",
        labels: ["factory:ready"],
        trust: { trusted: true, reason: "owner" },
        plan: null,
        go: false,
        needsOwner: false,
        updatedAt: date,
      },
    ],
    prs: [],
    leases: [],
    verdicts: [],
    acceptances: [],
    defaultBranchSha: commitA,
    readAt: date,
    merged: [],
  };
  harness.facts.mockImplementation(async () => structuredClone(facts));

  // The reconcile pass resolves the publisher between its own configuration read and the
  // detached delivery attachment, so failing the next repository read lands on the attachment.
  let armed = false;
  let failNext = false;
  let injected = 0;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  const home = await mkdtemp(join(tmpdir(), "factory-delivery-attach-"));
  try {
    const { bootstrap, warn } = await setupBootstrapFixture(
      home,
      () => snapshotA,
      { [commitA]: snapshotA },
      {
        issueNumber: 7,
        issueLabels: ["factory:ready"],
        onPublisherRead() {
          if (!armed) return;
          armed = false;
          failNext = true;
        },
      },
    );
    const fixtureRest = harness.rest.getMockImplementation()!;
    harness.rest.mockImplementation(async (method: string, route: string, body?: unknown) => {
      if (failNext && method === "GET" && route === `repos/${repository}`) {
        failNext = false;
        injected += 1;
        return { status: 502, body: {} };
      }
      return fixtureRest(method, route, body);
    });
    try {
      bootstrap.activate();
      await bootstrap.mode.start(projectId);
      await vi.waitFor(() => {
        expect(harness.capturedRuntimeOptions.length).toBeGreaterThan(0);
      });
      await new Promise((resolve) => setTimeout(resolve, 100));

      armed = true;
      await harness.capturedRuntimeOptions[0]!.operationActions.retryWait("project", 1);
      await vi.waitFor(() => expect(injected).toBe(1));
      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ projectId }),
          "Lean Factory delivery initialization failed",
        );
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(unhandled).toEqual([]);
    } finally {
      await bootstrap.shutdown();
    }
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await rm(home, { recursive: true, force: true });
  }
});
