import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createPersistedWorkspaceRecord } from "../../workspace-registry.js";
import type { FactoryGitHub } from "../project/claims.js";
import type { ClaimState } from "../project/state.js";
import { recoverPausedLean } from "./pause.js";
import { makePrivatePlan } from "./private-plan.js";
import { createLeanOperationGroup, createLeanRuntime, type LeanRuntimeOptions } from "./runtime.js";
import { createLeanStateStore } from "./state.js";
import { LEAN_PROTOCOL_MAJOR, type LeanLedger, type RunnerRecord } from "./types.js";

let resolveWorkspaceOverride:
  | (() => Promise<{
      workspaceId: string;
      reviewHead: string | null;
      authorizedBuilderHead?: string;
      title?: string;
    }>)
  | null = null;

vi.mock("./runner-workspaces.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./runner-workspaces.js")>();
  return {
    ...actual,
    createRunnerWorkspaceResolver(
      deps: Parameters<typeof actual.createRunnerWorkspaceResolver>[0],
    ) {
      const real = actual.createRunnerWorkspaceResolver(deps);
      return (input: Parameters<typeof real>[0]) =>
        resolveWorkspaceOverride ? resolveWorkspaceOverride() : real(input);
    },
  };
});

const execute = promisify(execFile);

async function initGitCheckout(cwd: string, targetBranch: string): Promise<void> {
  await execute("git", ["init", "-q", "-b", targetBranch], { cwd });
  await execute(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    ],
    { cwd },
  );
}

const projectId = "prj_mira_fixture";
const serverId = "srv_host_fixture";
const here = `${serverId}/${projectId}`;
const repository = "terran-labs/mira-fixture";
const ownerLogin = "vorteo-owner";
const actorId = 4242;
const issue = 157;
const branch = `factory/issue-${issue}`;
const agentId = "1e721701-6996-5652-8eaf-e532e3ecffcf";
const workspaceId = "wks_builder_157";
const attemptId = "ef5d93b9-967a-4987-9ddf-58138fdcbaa8";
const baseHead = "944fcff1ce426019e26f9c13a2f395491fff391e";
const publishedHead = "c".repeat(40);
const movedHead = "d".repeat(40);
const commentId = 7360992340;
const commentNodeId = "IC_fixture_lease_157";
const commentIssueUrl = `https://api.github.com/repos/${repository}/issues/${issue}`;
const baseTime = new Date("2026-12-03T03:25:00.000Z");

const planProposal = {
  issue,
  planRequest: "1".repeat(64),
  approach: "Group player release notes by Pacific day with a Releases section.",
  tests: "Run updates unit tests and browser checks.",
  risks: "Timezone boundary formatting.",
  outOfScope: "Unrelated settings UI.",
  files: ["src/ui/updates/days.ts", "src/ui/updates/about.ts"],
  heavy: false,
};

function leaseBody(installation: string, expiresAt: string, releasedAt: string | null): string {
  const released = releasedAt ? ` released=${releasedAt}` : "";
  return [
    "(AI Generated)",
    "",
    `<!-- factory-lease v1 installation=${installation} protocol=${LEAN_PROTOCOL_MAJOR} expires=${expiresAt}${released} -->`,
    releasedAt ? "Factory released the issue lease." : "Factory holds the issue lease.",
  ].join("\n");
}

interface FixtureOptions {
  initialReleased: boolean;
  foreignLease?: boolean;
  branchHeadSha?: string;
  overrideClaim?: ClaimState | null;
  preseedPublishedHead?: string;
  omitSavedPlan?: boolean;
  omitInitialRunner?: boolean;
  seedPendingLaunch?: boolean;
  failFirstRecordOpenWrite?: boolean;
  spyIngress?: boolean;
  failBranchReadAt?: number;
  startLoaded?: boolean;
  hostDispatchMode?: boolean;
  onLoadAgent?: (ctx: {
    state: ReturnType<typeof createLeanStateStore>;
    setBranchHead: (sha: string) => void;
  }) => Promise<void>;
  now?: Date;
}

let createdGroups: Array<{ drain(): Promise<void> }> = [];

async function createPauseResumeFixture(root: string, opts: FixtureOptions) {
  let currentNow = new Date((opts.now ?? baseTime).getTime());
  const now = () => new Date(currentNow.getTime());
  const workspaceDir = join(root, "builder-157");
  const socketRoot = join(root, "sockets");
  const privateRoot = join(root, "private");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(socketRoot, { recursive: true });
  await mkdir(privateRoot, { recursive: true });
  if (opts.failFirstRecordOpenWrite) {
    await initGitCheckout(workspaceDir, branch);
  }

  const rawState = createLeanStateStore(root);
  let failedRecordOpen = false;
  const state: ReturnType<typeof createLeanStateStore> = opts.failFirstRecordOpenWrite
    ? {
        ...rawState,
        mutate(pid, fn) {
          return rawState.mutate(pid, (draft) => {
            const before = Object.keys(draft.runners).length;
            const out = fn(draft);
            if (!failedRecordOpen && Object.keys(draft.runners).length > before) {
              failedRecordOpen = true;
              throw new Error("Simulated recordOpen ledger write failure.");
            }
            return out;
          });
        },
      }
    : rawState;
  const planScope = { projectId, repository, installation: here, issue, branch };
  const hostGeneration = "72faabf5-f529-4127-847c-01801862edac";
  const hostConfigCommit = "a".repeat(40);
  const effectiveAttemptId = opts.hostDispatchMode
    ? createHash("sha256")
        .update(JSON.stringify(["machine-private-plan", hostGeneration, hostConfigCommit]))
        .digest("hex")
    : attemptId;
  const privatePlan = makePrivatePlan(
    planScope,
    agentId,
    effectiveAttemptId,
    baseHead,
    planProposal,
    "2026-12-03T03:20:16.993Z",
  );
  const readyPayload = {
    issue,
    planId: privatePlan.record.revision,
    expectedHead: baseHead,
    files: planProposal.files.map((path) => ({ path, kind: "write" as const })),
  };
  const savedReply = `FACTORY BUILDER READY\n${JSON.stringify(readyPayload)}`;
  const publicationKey = createHash("sha256")
    .update(JSON.stringify([agentId, readyPayload]))
    .digest("hex");

  const receiptKey = JSON.stringify([repository, here, issue]);
  const initialExpires = new Date(currentNow.getTime() + 60 * 60_000).toISOString();
  const initialReleasedAt = opts.initialReleased ? "2026-12-03T03:24:00.000Z" : null;
  let currentBranchHead =
    opts.branchHeadSha ?? (opts.preseedPublishedHead === "" ? baseHead : publishedHead);
  let commentBody = leaseBody(here, initialExpires, initialReleasedAt);
  let openPulls: Array<{
    number: number;
    node_id: string;
    title: string;
    body: string;
    state: "open";
    draft: boolean;
    mergeable: boolean;
    mergeable_state: string;
    merged: boolean;
    merge_commit_sha: string | null;
    changed_files: number;
    labels: Array<{ name: string }>;
    head: { ref: string; sha: string; repo: { full_name: string } };
    base: { ref: string; repo: { full_name: string } };
  }> = [];

  const pullPosts: unknown[] = [];
  const leaseMutations: Array<{ kind: "rest-patch" | "graphql-update"; body: string }> = [];

  const storedClaim: ClaimState | undefined =
    opts.overrideClaim === null
      ? undefined
      : (opts.overrideClaim ?? {
          branch,
          status: "held",
          attemptId,
          baseSha: baseHead,
          startedAt: "2026-12-02T22:39:34.154Z",
          archivesAtClaim: [],
          claimedAt: "2026-12-02T22:39:34.154Z",
        });

  const runnerRecord: RunnerRecord = {
    agentId,
    serverId: null,
    role: "lead",
    account: "codex-account-1",
    accountDefinition: "account/builder-1",
    providerType: "codex",
    installation: here,
    openedAt: "2026-12-03T03:18:25.060Z",
    attempt: 1,
    issue,
    closedAt: null,
    closeReason: null,
    workspaceId,
  };

  await state.mutate(
    projectId,
    (
      ledger: LeanLedger & {
        runtimeClaims?: Record<string, ClaimState>;
        privatePlans?: Record<string, typeof privatePlan>;
        runtimeGo?: Record<string, { plan: typeof privatePlan.record; at: string }>;
        runtimeBuilderHead?: Record<string, { planId: string; head: string }>;
        rehearsalLeaseComments?: Record<
          string,
          { id: number; nodeId: string; issueUrl: string; authorId: number }
        >;
        builderPublications?: Record<string, unknown>;
        builderReplyPublications?: Record<
          string,
          { issue: number; agentId: string; head: string; pull: number | null }
        >;
        pendingRunnerLaunches?: Record<
          string,
          {
            runner: Omit<RunnerRecord, "issue" | "closedAt" | "closeReason">;
            issue: number | null;
            workspaceId: string | null;
            choice: {
              providerType: string;
              account: string | null;
              accountDefinition: string | null;
              profileId: string | null;
              expectedQuotaModel: string | null;
            };
          }
        >;
      },
    ) => {
      ledger.leases[issue] = {
        issue,
        branch,
        installation: here,
        protocol: LEAN_PROTOCOL_MAJOR,
        expiresAt: initialExpires,
        renewedAt: "2026-12-03T03:20:00.000Z",
        seenUnchangedSince: "2026-12-03T03:20:00.000Z",
        released: opts.initialReleased,
      };
      if (storedClaim) {
        ledger.runtimeClaims = { [issue]: storedClaim };
      }
      if (!opts.omitSavedPlan) {
        ledger.privatePlans = { [issue]: privatePlan };
        ledger.runtimeGo = {
          [issue]: { plan: privatePlan.record, at: "2026-12-03T03:20:36.258Z" },
        };
        ledger.runtimeBuilderHead = {
          [issue]: { planId: privatePlan.record.revision, head: baseHead },
        };
      }
      if (opts.seedPendingLaunch) {
        const {
          issue: _issue,
          closedAt: _closedAt,
          closeReason: _closeReason,
          ...pendingRunner
        } = runnerRecord;
        ledger.pendingRunnerLaunches = {
          [agentId]: {
            runner: pendingRunner,
            issue,
            workspaceId,
            choice: {
              providerType: "codex",
              account: "codex-account-1",
              accountDefinition: "account/builder-1",
              profileId: null,
              expectedQuotaModel: null,
            },
          },
        };
      } else if (!opts.omitInitialRunner) {
        ledger.runners[agentId] = runnerRecord;
      }
      ledger.rehearsalLeaseComments = {
        [receiptKey]: {
          id: commentId,
          nodeId: commentNodeId,
          issueUrl: commentIssueUrl,
          authorId: actorId,
        },
      };
      if (!opts.omitSavedPlan && opts.preseedPublishedHead !== "") {
        const preseedHead = opts.preseedPublishedHead ?? publishedHead;
        ledger.builderPublications = {
          receipt: {
            issue,
            builderAgentId: agentId,
            workspaceId,
            planId: privatePlan.record.revision,
            branch,
            previousHead: baseHead,
            head: preseedHead,
            paths: planProposal.files,
            preparedAt: "2026-12-03T03:23:47.000Z",
            pushedAt: "2026-12-03T03:23:47.000Z",
          },
        };
        ledger.builderReplyPublications = {
          [publicationKey]: {
            issue,
            agentId,
            head: preseedHead,
            pull: null,
          },
        };
      }
    },
  );

  const foreignLeaseComment = opts.foreignLease
    ? {
        id: 999999,
        node_id: "IC_foreign_lease_157",
        issue_url: commentIssueUrl,
        html_url: `https://github.com/${repository}/issues/${issue}#issuecomment-999999`,
        body: leaseBody("srv_other/prj_other", initialExpires, null),
        created_at: "2026-12-03T03:24:30.000Z",
        updated_at: "2026-12-03T03:24:30.000Z",
        user: { id: actorId, login: ownerLogin },
      }
    : null;

  const listComments = () => [
    {
      id: commentId,
      node_id: commentNodeId,
      issue_url: commentIssueUrl,
      html_url: `https://github.com/${repository}/issues/${issue}#issuecomment-${commentId}`,
      body: commentBody,
      created_at: "2026-12-03T03:20:00.000Z",
      updated_at: currentNow.toISOString(),
      user: { id: actorId, login: ownerLogin },
    },
    ...(foreignLeaseComment ? [foreignLeaseComment] : []),
  ];

  function handleGraphql(body: unknown) {
    const payload = body as { query: string; variables?: Record<string, unknown> };
    if (payload.query.includes("updateIssueComment")) {
      const nextBody = String(payload.variables?.body ?? "");
      commentBody = nextBody;
      leaseMutations.push({ kind: "graphql-update", body: nextBody });
      return {
        status: 200,
        body: { data: { updateIssueComment: { issueComment: { id: commentNodeId } } } },
      };
    }
    if (payload.query.includes("statusCheckRollup")) {
      return {
        status: 200,
        body: {
          data: {
            repository: {
              object: {
                oid: publishedHead,
                statusCheckRollup: {
                  contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                },
              },
            },
          },
        },
      };
    }
    if (payload.query.includes("reviewThreads")) {
      return {
        status: 200,
        body: {
          data: {
            node: {
              headRefOid: publishedHead,
              mergeStateStatus: "CLEAN",
              mergeQueueEntry: null,
              reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        },
      };
    }
    if (payload.query.includes("issue(number:$number)")) {
      return {
        status: 200,
        body: {
          data: {
            repository: {
              issue: {
                number: issue,
                title: "Group updates by Pacific day",
                url: `https://github.com/${repository}/issues/${issue}`,
                body: "Daily summary with Releases list.",
                createdAt: "2026-12-02T20:00:00.000Z",
                author: { login: ownerLogin },
                userContentEdits: { totalCount: 0, nodes: [] },
                timelineItems: {
                  nodes: [
                    {
                      __typename: "LabeledEvent",
                      createdAt: "2026-12-02T20:01:00.000Z",
                      actor: { login: ownerLogin },
                      label: { name: "factory:ready" },
                    },
                  ],
                },
                comments: { totalCount: 0, nodes: [] },
              },
            },
          },
        },
      };
    }
    return {
      status: 200,
      body: {
        data: {
          viewer: { login: ownerLogin },
          repository: {
            defaultBranchRef: {
              name: "main",
              target: { oid: baseHead },
              branchProtectionRule: null,
            },
            mergeQueue: null,
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            rebaseMergeAllowed: false,
          },
        },
      },
    };
  }

  function handleGet(route: string) {
    const exact: Record<string, () => { status: number; body: unknown }> = {
      user: () => ({ status: 200, body: { id: actorId, login: ownerLogin } }),
      [`repos/${repository}`]: () => ({
        status: 200,
        body: { default_branch: "main", owner: { login: ownerLogin, type: "User" } },
      }),
      [`repos/${repository}/collaborators?per_page=100&page=1`]: () => ({
        status: 200,
        body: [{ login: ownerLogin, permissions: { admin: true, maintain: true, push: true } }],
      }),
      [`repos/${repository}/git/ref/heads/main`]: () => ({
        status: 200,
        body: { ref: "refs/heads/main", object: { sha: baseHead } },
      }),
      [`repos/${repository}/git/ref/heads/${branch}`]: () => {
        branchReadCalls += 1;
        if (opts.failBranchReadAt === branchReadCalls) {
          return { status: 500, body: { message: "transient git ref read failure" } };
        }
        return {
          status: 200,
          body: { ref: `refs/heads/${branch}`, object: { sha: currentBranchHead } },
        };
      },
      [`repos/${repository}/issues/${issue}`]: () => ({
        status: 200,
        body: {
          number: issue,
          node_id: "I_fixture_157",
          title: "Group updates by Pacific day",
          body: "Daily summary with Releases list.",
          state: "open",
          created_at: "2026-12-02T20:00:00.000Z",
          updated_at: "2026-12-02T20:00:00.000Z",
          user: { login: ownerLogin },
          labels: [{ name: "factory:ready" }],
        },
      }),
      [`repos/${repository}/issues/comments/${commentId}`]: () => ({
        status: 200,
        body: listComments()[0],
      }),
      [`repos/${repository}/pulls/201`]: () => ({ status: 200, body: openPulls[0] }),
    };
    if (Object.hasOwn(exact, route)) return exact[route]!();
    const prefixes: Array<[string, () => { status: number; body: unknown }]> = [
      [`repos/${repository}/contents/`, () => ({ status: 404, body: {} })],
      [
        `repos/${repository}/git/matching-refs/heads/factory-released/`,
        () => ({ status: 200, body: [] }),
      ],
      [
        `repos/${repository}/issues/${issue}/comments`,
        () => ({ status: 200, body: listComments() }),
      ],
      [`repos/${repository}/pulls?`, () => ({ status: 200, body: openPulls })],
      [
        `repos/${repository}/pulls/201/files`,
        () => ({
          status: 200,
          body: planProposal.files.map((filename) => ({ filename, status: "modified" })),
        }),
      ],
      [
        `repos/${repository}/commits/`,
        () => ({ status: 200, body: { check_runs: [], statuses: [] } }),
      ],
      [`repos/${repository}/compare/`, () => ({ status: 200, body: { files: [] } })],
      [
        `repos/${repository}/git/commits/`,
        () => ({ status: 200, body: { sha: baseHead, tree: { sha: "e".repeat(40) } } }),
      ],
      [
        `repos/${repository}/git/trees/`,
        () => ({ status: 200, body: { sha: "e".repeat(40), truncated: false, tree: [] } }),
      ],
      [`repos/${repository}/rules/branches/`, () => ({ status: 200, body: [] })],
      [`repos/${repository}/issues?`, () => ({ status: 200, body: [] })],
    ];
    for (const [prefix, handler] of prefixes) {
      if (route.startsWith(prefix)) return handler();
    }
    throw new Error(`Unexpected GitHub request GET ${route}`);
  }

  const github: FactoryGitHub = {
    async rest(method, route, body) {
      if (method === "GET") return handleGet(route);
      if (method === "POST" && route === "graphql") return handleGraphql(body);
      if (method === "PATCH" && route === `repos/${repository}/issues/comments/${commentId}`) {
        const nextBody = (body as { body: string }).body;
        commentBody = nextBody;
        leaseMutations.push({ kind: "rest-patch", body: nextBody });
        return { status: 200, body: listComments()[0] };
      }
      if (method === "POST" && route === `repos/${repository}/pulls`) {
        pullPosts.push(body);
        const created = {
          number: 201,
          node_id: "PR_fixture_201",
          title: (body as { title: string }).title,
          body: (body as { body: string }).body,
          state: "open" as const,
          draft: false,
          mergeable: true,
          mergeable_state: "clean",
          merged: false,
          merge_commit_sha: null,
          changed_files: planProposal.files.length,
          labels: [],
          head: { ref: branch, sha: publishedHead, repo: { full_name: repository } },
          base: { ref: "main", repo: { full_name: repository } },
        };
        openPulls = [created];
        return { status: 201, body: created };
      }
      throw new Error(`Unexpected GitHub request ${method} ${route}`);
    },
  };

  let trackedAgentId = agentId;
  let branchReadCalls = 0;
  let loaded = opts.startLoaded ?? !opts.initialReleased;
  let storedStatus: "idle" | "closed" = loaded ? "idle" : "closed";
  let archivedAt: string | null = null;
  const activeIngress = new Set<string>();
  const ingressRegister = vi.fn(async (input: { agentId: string }) => {
    activeIngress.add(input.agentId);
  });
  const ingressRevoke = vi.fn((id: string) => {
    activeIngress.delete(id);
  });
  const setBranchHead = (sha: string) => {
    currentBranchHead = sha;
  };
  const loadAgent = vi.fn(async (id: string) => {
    expect(id).toBe(trackedAgentId);
    if (opts.onLoadAgent) {
      await opts.onLoadAgent({ state, setBranchHead });
    }
    loaded = true;
    storedStatus = "idle";
  });
  const closeAgent = vi.fn(async (id: string) => {
    expect(id).toBe(trackedAgentId);
    loaded = false;
    storedStatus = "closed";
  });
  const archiveAgent = vi.fn(async (id: string) => {
    expect(id).toBe(trackedAgentId);
    loaded = false;
    archivedAt = currentNow.toISOString();
  });
  const createAgent = vi.fn(
    async (cmd: { agentId: string; onCreated?: (info: { agentId: string }) => Promise<void> }) => {
      if (!opts.failFirstRecordOpenWrite) {
        throw new Error("Factory must not open a duplicate Builder during paused recovery.");
      }
      trackedAgentId = cmd.agentId;
      loaded = true;
      storedStatus = "idle";
      archivedAt = null;
      await cmd.onCreated?.({ agentId: cmd.agentId });
      return { snapshot: { id: cmd.agentId }, liveSnapshot: { config: {} } };
    },
  );
  const subscribers = new Set<(event: unknown) => void>();

  const getLastAssistantMessage = vi.fn(async (id: string) =>
    id === trackedAgentId ? savedReply : null,
  );
  const agentManager = {
    getAgent(id: string) {
      if (id !== trackedAgentId || !loaded) return undefined;
      return {
        id: trackedAgentId,
        workspaceId,
        provider: "codex-account-1",
        currentModeId: "auto",
        labels: {},
        lifecycle: "idle" as const,
        status: "idle" as const,
        config: { modeId: "auto", factoryCodexBoundary: "checkout-write" as const },
        pendingPermissions: new Map(),
        session: { isDurablyHosted: () => true },
      };
    },
    getPaseoToolPolicy: () => ({ enabled: false }),
    getRegisteredProviderIds: () => new Set(["codex-account-1"]),
    resumeAgentFromPersistence: async (_handle: unknown, _overrides: unknown, id: string) => {
      await loadAgent(id);
      return agentManager.getAgent(id);
    },
    hydrateTimelineFromProvider: async () => {},
    needsTimelineHydration: () => false,
    getLastAssistantMessage,
    getTimeline: (id: string) =>
      id === trackedAgentId ? [{ type: "assistant_message", text: savedReply }] : [],
    hasInFlightRun: () => false,
    cancelAgentRun: vi.fn(async () => ({ status: "idle" as const })),
    closeAgent,
    archiveAgent,
    subscribe(listener: (event: unknown) => void) {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    getFullTimeline: vi.fn(async (id: string) => {
      if (id !== trackedAgentId) return [];
      return [{ type: "assistant_message", text: savedReply }];
    }),
  };

  const agentStorage = {
    async get(id: string) {
      if (id !== trackedAgentId) return null;
      return {
        id: trackedAgentId,
        workspaceId,
        provider: "codex-account-1",
        archivedAt,
        lastStatus: storedStatus,
        lastModeId: "auto",
        persistence: { provider: "codex-account-1", sessionId: "sess_157" },
        config: { modeId: "auto", factoryCodexBoundary: "checkout-write" as const },
      };
    },
  };

  const workspace = createPersistedWorkspaceRecord({
    workspaceId,
    projectId,
    cwd: workspaceDir,
    kind: "worktree",
    branch,
    displayName: "builder-157",
    title: "builder-157",
    createdAt: "2026-12-03T03:18:25.000Z",
    updatedAt: "2026-12-03T03:18:25.000Z",
  });
  const workspaces = {
    get: async (id: string) => (id === workspaceId ? workspace : null),
  };

  const runtimeOptions = (): LeanRuntimeOptions => ({
    projectId,
    issue,
    repository,
    here,
    now,
    state,
    paseoHome: root,
    leaseTtlMs: 60 * 60_000,
    executionMode: async () => "live",
    laneEpoch: async () => 1,
    fenceLane: async () => true,
    canClaim: async () => true,
    releaseRecipeFiles: async () => [],
    async context() {
      const data = await state.read(projectId);
      return {
        config: {
          schema: "vorteo-factory",
          version: 1,
          mode: "lean",
          order: [here],
          runners: { placement: "host" },
        },
        capacity: {
          runners: {
            open: Object.values(data.runners).filter((r) => r.closedAt === null).length,
            max: 1,
          },
          heavy: { running: false, waiting: 0, queueLimit: 0 },
          memory: { ok: true, reason: null },
        },
      };
    },
    github,
    ...(opts.hostDispatchMode
      ? {
          machineRunnerPlacement: async () => ({
            configCommit: hostConfigCommit,
            placement: "host" as const,
          }),
          hostDispatch: {
            isPrimary: () => true,
            verifyWorkBase: async () => true,
            refs: {
              read: async () => ({
                revision: "f".repeat(40),
                body: JSON.stringify({
                  kind: "unsigned-host",
                  repository,
                  issue,
                  record: {
                    version: 1,
                    installation: here,
                    generation: hostGeneration,
                    nonce: "ecc00481-01f8-4c54-a942-f5d97acf220c",
                    expiresAt: Math.floor((currentNow.getTime() + 60 * 60_000) / 1000),
                    released: false,
                    submission: null,
                    workBase: baseHead,
                    publishedHead: currentBranchHead,
                  },
                }),
              }),
              compareAndSwap: async () => true,
            },
          } as unknown as LeanRuntimeOptions["hostDispatch"],
        }
      : {}),
    ...(opts.spyIngress
      ? {}
      : {
          builderPublication: {
            socketRoot,
            privateRoot,
            codexPath: join(root, "codex"),
            authorizeGitPush: async () => "fixture-token",
          },
        }),
    runner: {
      logger: createTestLogger(),
      agentManager,
      agentStorage,
      createAgent,
      loadAgent,
      ...(opts.spyIngress
        ? { builderIngress: { register: ingressRegister, revoke: ingressRevoke } }
        : {}),
      roleAccounts: async (role: string) =>
        role === "lead"
          ? { providerType: "codex", profileId: null, allowedDefinitions: null }
          : { providerType: "claude", profileId: null, allowedDefinitions: [] },
      accounts: {
        readyProviders: async () => ["codex-account-1"],
        providerType: ({ provider }: { provider?: string }) =>
          provider === "codex-account-1" ? "codex" : null,
        profileAccount: () => null,
        readUsage: async () => ({ providers: [], fetchedAt: currentNow.toISOString() }),
        defaultProvider: async () => "codex-account-1",
        destinationAccounts: async () => new Map<string, string>(),
      },
      accountDefinitions: async () => new Map([["codex-account-1", "account/builder-1"]]),
      ...(opts.failFirstRecordOpenWrite
        ? {
            accountPolicy: async () => ({
              providerType: "codex",
              account: "codex-account-1",
              accountDefinition: "account/builder-1",
              profileId: null,
              expectedQuotaModel: null,
            }),
          }
        : {}),
    } as unknown as LeanRuntimeOptions["runner"],
    workspace: { workspaces } as unknown as LeanRuntimeOptions["workspace"],
    operations: {
      ownerThread: async () => "owner-thread",
      questions: { readQuestions: async () => [], mutateQuestions: async () => [] },
    },
    operationActions: {
      applyAnswer: async () => {},
      describeWait: async () => null,
      retryWait: async () => {},
    },
    enqueue: vi.fn(async () => true),
  });

  function startRuntime() {
    const optsBuilt = runtimeOptions();
    const group = createLeanOperationGroup(optsBuilt);
    createdGroups.push(group);
    const runtime = createLeanRuntime(optsBuilt, group);
    return { runtime, group };
  }

  async function pauseWithRecoverPausedLean() {
    await recoverPausedLean({
      projectId,
      serverId,
      paseoHome: root,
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
      workspaces,
      runner: {
        agentManager: agentManager as never,
        agentStorage: agentStorage as never,
      },
      github,
      canReleaseLeases: async () => true,
      now,
    });
  }

  return {
    state,
    startRuntime,
    pauseWithRecoverPausedLean,
    loadAgent,
    closeAgent,
    archiveAgent,
    createAgent,
    getLastAssistantMessage,
    pullPosts,
    leaseMutations,
    activeIngress,
    ingressRegister,
    ingressRevoke,
    trackedAgentId: () => trackedAgentId,
    branchReadCalls: () => branchReadCalls,
    setBranchHead,
    advanceTimeMs: (ms: number) => {
      currentNow = new Date(currentNow.getTime() + ms);
    },
    publicationKey,
  };
}

describe("Lean local pause/resume Builder continuity (design b)", () => {
  let root: string;

  beforeEach(async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    root = await mkdtemp(join(await realpath(tmpdir()), "lean-pause-resume-"));
  });

  afterEach(async () => {
    resolveWorkspaceOverride = null;
    const groups = createdGroups;
    createdGroups = [];
    for (const group of groups) await group.drain();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it("recovers already-paused/released state, re-claims preserving attemptId, and consumes saved reply once", async () => {
    const fx = await createPauseResumeFixture(root, { initialReleased: true });
    const { runtime } = fx.startRuntime();
    try {
      await runtime.recover();
      expect(fx.loadAgent).not.toHaveBeenCalled();
      expect(fx.pullPosts).toHaveLength(0);

      // Tick 1: lease is released -> re-claims preserving original attemptId, keeps ingress closed.
      await runtime.reconcile();
      const afterClaim = (await fx.state.read(projectId)) as LeanLedger & {
        runtimeClaims?: Record<string, ClaimState>;
      };
      expect(afterClaim.leases[issue]?.released).toBe(false);
      expect(afterClaim.runtimeClaims?.[issue]?.attemptId).toBe(attemptId);
      expect(fx.loadAgent).not.toHaveBeenCalled();
      expect(fx.pullPosts).toHaveLength(0);

      // Tick 2: continuity verified -> loads original Builder, opens ingress, consumes saved reply once.
      await runtime.reconcile();
      expect(fx.loadAgent).toHaveBeenCalledTimes(1);
      expect(fx.pullPosts).toHaveLength(1);
      expect(fx.createAgent).not.toHaveBeenCalled();
      const afterPublish = (await fx.state.read(projectId)) as LeanLedger & {
        builderReplyPublications?: Record<string, { pull: number | null }>;
      };
      expect(afterPublish.builderReplyPublications?.[fx.publicationKey]?.pull).toBe(201);

      // Tick 3: idempotent -> original reply is NOT consumed a second time.
      await runtime.reconcile();
      expect(fx.pullPosts).toHaveLength(1);
      expect(fx.createAgent).not.toHaveBeenCalled();
    } finally {
      runtime.detach();
    }
  });

  it("handles normal pause-all (recoverPausedLean) -> restart -> resume-all and consumes reply once", async () => {
    const fx = await createPauseResumeFixture(root, { initialReleased: false });
    await fx.pauseWithRecoverPausedLean();
    expect(fx.closeAgent).toHaveBeenCalledTimes(1);
    expect((await fx.state.read(projectId)).leases[issue]?.released).toBe(true);
    expect((await fx.state.read(projectId)).runners[agentId]?.closedAt).toBeNull();

    const { runtime } = fx.startRuntime();
    try {
      await runtime.recover();
      expect(fx.loadAgent).not.toHaveBeenCalled();

      await runtime.reconcile();
      expect((await fx.state.read(projectId)).leases[issue]?.released).toBe(false);
      expect(fx.loadAgent).not.toHaveBeenCalled();

      await runtime.reconcile();
      expect(fx.loadAgent).toHaveBeenCalledTimes(1);
      expect(fx.pullPosts).toHaveLength(1);
      expect(fx.createAgent).not.toHaveBeenCalled();

      await runtime.reconcile();
      expect(fx.pullPosts).toHaveLength(1);
    } finally {
      runtime.detach();
    }
  });

  it("survives interrupted and repeated pause/resume recovery without duplicating publication", async () => {
    const fx = await createPauseResumeFixture(root, { initialReleased: true });

    // First boot: re-claims lease, then crashes before Tick 2.
    const first = fx.startRuntime();
    try {
      await first.runtime.recover();
      await first.runtime.reconcile();
      expect((await fx.state.read(projectId)).leases[issue]?.released).toBe(false);
      expect(fx.loadAgent).not.toHaveBeenCalled();
      expect(fx.pullPosts).toHaveLength(0);
    } finally {
      first.runtime.detach();
    }

    // Second pause-all happens before capture!
    fx.advanceTimeMs(5_000);
    await fx.pauseWithRecoverPausedLean();
    expect((await fx.state.read(projectId)).leases[issue]?.released).toBe(true);

    // Second boot: re-claims again, then crashes before Tick 2.
    const second = fx.startRuntime();
    try {
      await second.runtime.recover();
      await second.runtime.reconcile();
      expect((await fx.state.read(projectId)).leases[issue]?.released).toBe(false);
      expect(fx.pullPosts).toHaveLength(0);
    } finally {
      second.runtime.detach();
    }

    // Third boot: starts with live lease already held -> recover verifies continuity + reattaches,
    // reconcile consumes the saved reply exactly once.
    const third = fx.startRuntime();
    try {
      await third.runtime.recover();
      expect(fx.loadAgent).toHaveBeenCalledTimes(1);
      await third.runtime.reconcile();
      expect(fx.pullPosts).toHaveLength(1);
      await third.runtime.reconcile();
      expect(fx.pullPosts).toHaveLength(1);
      expect(fx.createAgent).not.toHaveBeenCalled();
    } finally {
      third.runtime.detach();
    }
  });

  it("keeps ingress closed and preserves #157 untouched when ownership changed (foreign lease)", async () => {
    const fx = await createPauseResumeFixture(root, {
      initialReleased: true,
      foreignLease: true,
    });
    const { runtime } = fx.startRuntime();
    try {
      await runtime.recover();
      await runtime.reconcile();
      await runtime.reconcile();

      expect(fx.loadAgent).not.toHaveBeenCalled();
      expect(fx.pullPosts).toHaveLength(0);
      expect(fx.createAgent).not.toHaveBeenCalled();
      expect(fx.archiveAgent).not.toHaveBeenCalled();
      const ledger = await fx.state.read(projectId);
      expect(ledger.leases[issue]?.released).toBe(true);
      expect(ledger.runners[agentId]?.closedAt).toBeNull();
    } finally {
      runtime.detach();
    }
  });

  it("fails closed, keeps ingress closed, and preserves #157 untouched when branch head changed", async () => {
    const fx = await createPauseResumeFixture(root, {
      initialReleased: true,
      branchHeadSha: movedHead,
    });
    const { runtime } = fx.startRuntime();
    try {
      await runtime.recover();
      await runtime.reconcile();
      await runtime.reconcile();

      expect(fx.loadAgent).not.toHaveBeenCalled();
      expect(fx.pullPosts).toHaveLength(0);
      expect(fx.createAgent).not.toHaveBeenCalled();
      expect(fx.archiveAgent).not.toHaveBeenCalled();
      const ledger = await fx.state.read(projectId);
      expect(ledger.runners[agentId]?.closedAt).toBeNull();
      expect(ledger.escalations.some((e) => e.blocksIssues.includes(issue))).toBe(true);
    } finally {
      runtime.detach();
    }
  });

  it("refuses to transfer an old reply to a new claim attempt and preserves #157 untouched", async () => {
    const fx = await createPauseResumeFixture(root, {
      initialReleased: true,
      overrideClaim: {
        branch,
        status: "held",
        attemptId: "99999999-9999-4999-8999-999999999999",
        baseSha: baseHead,
        startedAt: "2026-12-03T03:24:30.000Z",
        archivesAtClaim: [],
        claimedAt: "2026-12-03T03:24:30.000Z",
      },
    });
    const { runtime } = fx.startRuntime();
    try {
      await runtime.recover();
      await runtime.reconcile();
      await runtime.reconcile();

      expect(fx.loadAgent).not.toHaveBeenCalled();
      expect(fx.pullPosts).toHaveLength(0);
      expect(fx.createAgent).not.toHaveBeenCalled();
      expect(fx.archiveAgent).not.toHaveBeenCalled();
      const ledger = await fx.state.read(projectId);
      expect(ledger.leases[issue]?.released).toBe(true);
      expect(ledger.runners[agentId]?.closedAt).toBeNull();
      expect(ledger.escalations.some((e) => e.blocksIssues.includes(issue))).toBe(true);
    } finally {
      runtime.detach();
    }
  });

  it("re-claims and reads the saved reply from an unpushed base-head paused Builder without starting a duplicate", async () => {
    const fx = await createPauseResumeFixture(root, {
      initialReleased: true,
      preseedPublishedHead: "",
      branchHeadSha: baseHead,
    });
    const { runtime } = fx.startRuntime();
    try {
      await runtime.recover();
      expect(fx.loadAgent).not.toHaveBeenCalled();
      expect(fx.getLastAssistantMessage).not.toHaveBeenCalled();

      // Tick 1: re-claims preserving original attemptId, still keeps ingress closed.
      await runtime.reconcile();
      const afterClaim = (await fx.state.read(projectId)) as LeanLedger & {
        runtimeClaims?: Record<string, ClaimState>;
      };
      expect(afterClaim.leases[issue]?.released).toBe(false);
      expect(afterClaim.runtimeClaims?.[issue]?.attemptId).toBe(attemptId);
      expect(fx.loadAgent).not.toHaveBeenCalled();
      expect(fx.getLastAssistantMessage).not.toHaveBeenCalled();

      // Tick 2: continuity verified on baseHead -> loads Builder, opens ingress, reads saved reply
      // (confined uploader fails cleanly because fixture codexPath is synthetic, no duplicate Builder).
      await runtime.reconcile();
      expect(fx.loadAgent).toHaveBeenCalledTimes(1);
      expect(fx.getLastAssistantMessage).toHaveBeenCalledTimes(1);
      expect(fx.createAgent).not.toHaveBeenCalled();
    } finally {
      runtime.detach();
    }
  });

  it("refuses immediate reattach under a live lease with no saved plan when the claim started after the runner opened", async () => {
    const fx = await createPauseResumeFixture(root, {
      initialReleased: false,
      omitSavedPlan: true,
      spyIngress: true,
      branchHeadSha: baseHead,
      overrideClaim: {
        branch,
        status: "held",
        attemptId: "88888888-8888-4888-8888-888888888888",
        baseSha: baseHead,
        startedAt: "2026-12-03T03:24:30.000Z",
        archivesAtClaim: [],
        claimedAt: "2026-12-03T03:24:30.000Z",
      },
    });
    const { runtime } = fx.startRuntime();
    try {
      await runtime.recover();
      await runtime.reconcile();

      expect(fx.loadAgent).not.toHaveBeenCalled();
      expect(fx.ingressRegister).not.toHaveBeenCalled();
      expect(fx.getLastAssistantMessage).not.toHaveBeenCalled();
      expect(fx.pullPosts).toHaveLength(0);
      expect(fx.createAgent).not.toHaveBeenCalled();
      expect(fx.archiveAgent).not.toHaveBeenCalled();
      const ledger = await fx.state.read(projectId);
      expect(ledger.runners[agentId]?.closedAt).toBeNull();
      expect(ledger.escalations.some((e) => e.blocksIssues.includes(issue))).toBe(true);
    } finally {
      runtime.detach();
    }
  });

  it("fences ingress registration when the claim attempt or branch head changes during deferred agent load", async () => {
    const fx = await createPauseResumeFixture(root, {
      initialReleased: true,
      spyIngress: true,
      onLoadAgent: async ({ state: fxState, setBranchHead }) => {
        await fxState.mutate(
          projectId,
          (ledger: LeanLedger & { runtimeClaims?: Record<string, ClaimState> }) => {
            if (ledger.runtimeClaims?.[issue]) {
              ledger.runtimeClaims[issue] = {
                ...ledger.runtimeClaims[issue],
                attemptId: "77777777-7777-4777-8777-777777777777",
                startedAt: "2026-12-03T03:26:00.000Z",
              };
            }
          },
        );
        setBranchHead(movedHead);
      },
    });
    const { runtime } = fx.startRuntime();
    try {
      await runtime.recover();
      // Tick 1: re-claims preserving original attemptId while ingress remains closed.
      await runtime.reconcile();
      expect(fx.loadAgent).not.toHaveBeenCalled();
      expect(fx.ingressRegister).not.toHaveBeenCalled();

      // Tick 2: starts reattach, loadAgent yields while claim attempt and head drift;
      // verifyBuilderRestore must fence ingress before register and keep the saved reply unread.
      await runtime.reconcile();
      expect(fx.loadAgent).toHaveBeenCalledTimes(1);
      expect(fx.ingressRegister).not.toHaveBeenCalled();
      expect(fx.ingressRevoke).toHaveBeenCalledWith(agentId);
      expect(fx.getLastAssistantMessage).not.toHaveBeenCalled();
      expect(fx.pullPosts).toHaveLength(0);
      expect(fx.createAgent).not.toHaveBeenCalled();
      expect(fx.archiveAgent).not.toHaveBeenCalled();
      const ledger = await fx.state.read(projectId);
      expect(ledger.runners[agentId]?.closedAt).toBeNull();
      expect(ledger.escalations.some((e) => e.blocksIssues.includes(issue))).toBe(true);
    } finally {
      runtime.detach();
    }
  });

  it("recovers local Builder after a transient branch lookup failure on recover followed by a successful reconcile read", async () => {
    const fx = await createPauseResumeFixture(root, {
      initialReleased: false,
      startLoaded: false,
      failBranchReadAt: 2,
    });
    const { runtime } = fx.startRuntime();
    try {
      // Recovery hits transient branch read failure inside privatePlanWait -> unverified wait defers local lead.
      await runtime.recover();
      expect(fx.branchReadCalls()).toBe(2);
      expect(fx.loadAgent).not.toHaveBeenCalled();
      expect(fx.getLastAssistantMessage).not.toHaveBeenCalled();

      // Reconcile sees the branch head cleanly -> verifies continuity, reattaches, and publishes once.
      await runtime.reconcile();
      expect(fx.loadAgent).toHaveBeenCalledTimes(1);
      expect(fx.pullPosts).toHaveLength(1);
      expect(fx.createAgent).not.toHaveBeenCalled();

      // Subsequent reconcile is idempotent.
      await runtime.reconcile();
      expect(fx.pullPosts).toHaveLength(1);
    } finally {
      runtime.detach();
    }
  });

  it("does not strand a host-dispatch Builder in local deferral after a transient branch read failure on recovery", async () => {
    const fx = await createPauseResumeFixture(root, {
      initialReleased: false,
      omitSavedPlan: true,
      branchHeadSha: baseHead,
      hostDispatchMode: true,
      failBranchReadAt: 5,
    });
    const { runtime } = fx.startRuntime();
    try {
      await runtime.recover();
      expect(fx.branchReadCalls()).toBe(5);
      expect(fx.getLastAssistantMessage).not.toHaveBeenCalled();

      // Once branch reads recover, host-dispatch reconcile must process the runner rather than skipping it.
      await runtime.reconcile();
      expect(fx.getLastAssistantMessage).toHaveBeenCalledTimes(1);
      expect(fx.createAgent).not.toHaveBeenCalled();
    } finally {
      runtime.detach();
    }
  });

  it("keeps ingress closed and the saved reply unread when a local branch advanced without a saved plan under an active lease", async () => {
    const fx = await createPauseResumeFixture(root, {
      initialReleased: false,
      startLoaded: false,
      omitSavedPlan: true,
      spyIngress: true,
      branchHeadSha: movedHead,
    });
    const { runtime } = fx.startRuntime();
    try {
      await runtime.recover();
      await runtime.reconcile();

      expect(fx.loadAgent).not.toHaveBeenCalled();
      expect(fx.ingressRegister).not.toHaveBeenCalled();
      expect(fx.getLastAssistantMessage).not.toHaveBeenCalled();
      expect(fx.pullPosts).toHaveLength(0);
      expect(fx.createAgent).not.toHaveBeenCalled();
      expect(fx.archiveAgent).not.toHaveBeenCalled();
      const ledger = await fx.state.read(projectId);
      expect(ledger.runners[agentId]?.closedAt).toBeNull();
      expect(ledger.escalations.some((e) => e.blocksIssues.includes(issue))).toBe(true);
    } finally {
      runtime.detach();
    }
  });

  it("refuses ingress when open() adopts a stale pending lead launch from before the current claim", async () => {
    const fx = await createPauseResumeFixture(root, {
      initialReleased: false,
      startLoaded: false,
      omitSavedPlan: true,
      seedPendingLaunch: true,
      spyIngress: true,
      branchHeadSha: baseHead,
      overrideClaim: {
        branch,
        status: "held",
        attemptId: "66666666-6666-4666-8666-666666666666",
        baseSha: baseHead,
        startedAt: "2026-12-03T03:24:30.000Z",
        archivesAtClaim: [],
        claimedAt: "2026-12-03T03:24:30.000Z",
      },
    });
    const { runtime } = fx.startRuntime();
    try {
      await runtime.reconcile();
      await runtime.reconcile();

      expect(fx.ingressRegister).not.toHaveBeenCalled();
      expect(fx.ingressRevoke).toHaveBeenCalledWith(agentId);
      expect(fx.getLastAssistantMessage).not.toHaveBeenCalled();
      expect(fx.createAgent).not.toHaveBeenCalled();
      expect(fx.pullPosts).toHaveLength(0);
      expect(fx.archiveAgent).not.toHaveBeenCalled();
      const ledger = await fx.state.read(projectId);
      expect(ledger.runners[agentId]?.closedAt).toBeNull();
      expect(ledger.escalations.some((e) => e.blocksIssues.includes(issue))).toBe(true);
    } finally {
      runtime.detach();
    }
  });

  it("verifies continuity and keeps ingress closed when adoption retries after a failed initial recordOpen write in the same runtime", async () => {
    resolveWorkspaceOverride = async () => ({
      workspaceId,
      reviewHead: null,
      authorizedBuilderHead: baseHead,
      title: "Builder #157",
    });
    const fx = await createPauseResumeFixture(root, {
      initialReleased: false,
      startLoaded: false,
      omitSavedPlan: true,
      omitInitialRunner: true,
      failFirstRecordOpenWrite: true,
      spyIngress: true,
      branchHeadSha: baseHead,
    });
    const { runtime } = fx.startRuntime();
    try {
      // First reconcile opens a Builder, registers ingress during onCreated, and fails on recordOpen's ledger write.
      await expect(runtime.reconcile()).rejects.toThrow(
        "Simulated recordOpen ledger write failure.",
      );
      const createdId = fx.trackedAgentId();
      expect(createdId).not.toBe(agentId);
      expect(fx.createAgent).toHaveBeenCalledTimes(1);
      expect(fx.activeIngress.size).toBe(0);
      expect(fx.ingressRevoke).toHaveBeenCalledWith(createdId);

      // Replace the claim in the same runtime with a newer attempt started after the failed launch opened.
      fx.advanceTimeMs(60_000);
      const replacedAt = new Date(baseTime.getTime() + 60_000).toISOString();
      await fx.state.mutate(
        projectId,
        (ledger: LeanLedger & { runtimeClaims?: Record<string, ClaimState> }) => {
          ledger.runtimeClaims = {
            [issue]: {
              branch,
              status: "held",
              attemptId: "55555555-5555-4555-8555-555555555555",
              baseSha: baseHead,
              startedAt: replacedAt,
              archivesAtClaim: [],
              claimedAt: replacedAt,
            },
          };
        },
      );
      fx.ingressRegister.mockClear();
      fx.ingressRevoke.mockClear();

      // Retry in the same runtime: open() adopts the saved pending launch, must verify continuity
      // (no leaked initial-open exemption), keep ingress closed, and leave the saved reply unread.
      await runtime.reconcile();
      await runtime.reconcile();

      expect(fx.ingressRegister).not.toHaveBeenCalled();
      expect(fx.ingressRevoke).toHaveBeenCalledWith(createdId);
      expect(fx.activeIngress.size).toBe(0);
      expect(fx.getLastAssistantMessage).not.toHaveBeenCalled();
      expect(fx.createAgent).toHaveBeenCalledTimes(1);
      expect(fx.pullPosts).toHaveLength(0);
      const ledger = await fx.state.read(projectId);
      expect(ledger.runners[createdId]?.closedAt).toBeNull();
      expect(ledger.escalations.some((e) => e.blocksIssues.includes(issue))).toBe(true);
    } finally {
      runtime.detach();
    }
  });
});
