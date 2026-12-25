import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { promisify } from "node:util";
import pino from "pino";
import { expect, it, vi } from "vitest";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { localAccountPolicy, projectGitHub } from "./bootstrap.js";
import { releasePausedLease } from "./issue-comments.js";
import type { ClaimState } from "../project/state.js";
import { boundPrivatePlan, makePrivatePlan, type PlanLedger } from "./private-plan.js";
import { createLeanStateStore } from "./state.js";
import type { LaunchLedger } from "./runners.js";
import type { PracticeObserver } from "./practice/observer.js";
import type { Sighting } from "./practice/sighting.js";
import { createLeanReconciler } from "./service.js";
import {
  createLeanOperationGroup,
  createLeanRuntime,
  reattachPlanBlockedRunners,
  type LeanRuntimeOptions,
} from "./runtime.js";
import { createMergeGate } from "./merge-gate.js";
import * as mergeGate from "./merge-gate.js";
import { createMergeIntentStore } from "./merge-intent.js";
import { createLeanGitHub } from "./github.js";
import * as githubAdapter from "./github.js";
import { holdsMachineLane, resolveMachineRoles } from "./machines/roles.js";
import {
  authorizePrivatePlanGo,
  readPrivatePlanApproval,
  createPeerPlanStore,
  createPeerSendBackReceiver,
  enqueueBoundPrivatePlan,
  privatePlanMessage,
  privatePlanMessageIssue,
  privatePeerPlanEvent,
  samePrivatePlanBinding,
  servePrivatePlanApproval,
  type PrivatePlanBinding,
  type PrivatePlanSendBack,
} from "./machines/private-plan-handoff.js";
import { createLeanHandlers } from "./handlers.js";
import { createBuilderGit } from "./builder-git.js";
import {
  activeIssueHold,
  matchesIssueJudgment,
  recordIssueJudgment,
  resumeIssueChoice,
  type IssueJudgmentLedger,
} from "./issue-judgment.js";
import { createOperationRuntime, type OperationRuntimeInput } from "./operation-runtime.js";
import { createPrivatePlanPeer } from "./machines/private-plan-peer.js";
import {
  createLeanOwnerIngress,
  createLeanOwnerSessionRegistry,
  forwardLeanOwnerAction,
  leanOwnerSocketPath,
  listenLeanOwnerIngress,
} from "./owner-ingress.js";
import { createInstallationServer } from "../../execution-installation/server.js";
import type { InstallationConfig } from "../../execution-installation/config.js";
import { hashDaemonPassword } from "../../auth.js";
import { requestInstallationOwner } from "../../../../../app/src/execution-installation/client.js";
import {
  loadFactoryOwnerStatus,
  StaleFactoryOwnerAnswer,
  submitFactoryOwnerAnswer,
} from "../../../../../app/src/screens/factory/owner-answer.js";
import { acceptanceEventId, createRouter } from "./router.js";
import type { IssueLedger } from "./issue-state.js";
import type { Acceptance, GitHubFacts, PullRef, RunnerRef, Verdict } from "./types.js";

it("persists scoped overlap and stall effects while leaving other issues alone", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "lean-issue-judgment-"));
  try {
    const project = "fixture";
    const store = createLeanStateStore(home);
    const now = new Date("2026-11-28T00:00:00Z");
    const at = now.toISOString();
    const overlap = { kind: "overlap-stuck", issue: 7, with: [8], since: at } as const;
    const stall = {
      kind: "stall",
      issue: 9,
      stage: "planning",
      waitingSince: at,
      deadline: at,
    } as const;
    const defer = { kind: "defer", issue: 7, behind: 8 } as const;
    const block = { kind: "block", issue: 9, reason: "Waiting for the owner" } as const;
    expect(matchesIssueJudgment(defer, { ...overlap, with: [8] })).toBe(true);
    expect(matchesIssueJudgment({ ...defer, behind: 9 }, { ...overlap, with: [8] })).toBe(false);
    expect(matchesIssueJudgment(block, stall)).toBe(true);
    expect(matchesIssueJudgment({ ...block, issue: 7 }, stall)).toBe(false);
    await store.mutate(project, (ledger: IssueJudgmentLedger) => {
      const plan = { revision: "dependency-plan", postedAt: at, files: ["owned.ts"], heavy: false };
      ledger.runtimeGo = { 8: { plan, at } };
      ledger.runtimePlanApproval = { 8: plan, 10: plan };
      ledger.runtimeClaims = {
        10: {
          branch: "factory/issue-10",
          status: "held",
          baseSha: "a".repeat(40),
          attemptId: "original-claim",
          startedAt: at,
          archivesAtClaim: [],
        },
      };
      ledger.leases[8] = {
        issue: 8,
        branch: "factory/issue-8",
        installation: "host/fixture",
        renewedAt: at,
        expiresAt: new Date(+now + 10 * 60 * 60_000).toISOString(),
        protocol: 1,
      };
      const builder = "issue-nine-builder";
      ledger.leases[9] = { ...ledger.leases[8], issue: 9, branch: "factory/issue-9" };
      ledger.runners[builder] = {
        agentId: builder,
        role: "lead",
        issue: 9,
        serverId: null,
        providerType: "codex",
        account: "fixture-account",
        accountDefinition: null,
        openedAt: at,
        attempt: 1,
        closedAt: null,
        closeReason: null,
      };
      ledger.hostBuilderAssignments = {
        [builder]: {
          issue: 9,
          branch: "factory/issue-9",
          generation: "first-generation",
          workspaceId: "workspace-nine",
          headSha: "a".repeat(40),
          account: "fixture-account",
        },
      };
      expect(
        recordIssueJudgment({
          ledger,
          operationId: "defer",
          decision: defer,
          now,
          claimAttempt: null,
        }),
      ).toBe(true);
      expect(
        recordIssueJudgment({
          ledger,
          operationId: "block",
          decision: block,
          now,
          claimAttempt: null,
        }),
      ).toBe(true);
      expect(
        recordIssueJudgment({
          ledger,
          operationId: "replan",
          decision: { kind: "replan", issue: 10, reason: "Narrow the plan" },
          now,
          claimAttempt: "original-claim",
        }),
      ).toBe(true);
    });
    const restarted = createLeanStateStore(home);
    const saved: IssueJudgmentLedger = await restarted.read(project);
    expect(activeIssueHold(saved, 7, now)).toMatchObject({ kind: "defer", behind: 8 });
    expect(activeIssueHold(saved, 7, new Date(+now + 6 * 60 * 60_000))).toBeNull();
    expect(activeIssueHold(saved, 8, now)).toBeNull();
    expect(activeIssueHold(saved, 9, now)).toMatchObject({ kind: "block" });
    expect(saved.replanRequests?.[10]).toMatchObject({ id: "replan", attemptId: "original-claim" });
    expect(saved.runtimePlanApproval).toMatchObject({ 8: { revision: "dependency-plan" } });
    expect(saved.runtimePlanApproval?.[10]).toBeUndefined();
    const fixture = operationalFixture(home, () => now);
    const operations = fixture.open();
    const handlers = createLeanHandlers(
      () => operations.runtime,
      () => now,
      {
        ownerIngressReady: async () => true,
      },
    );
    const resume = { projectId: project, escalationId: saved.escalations[0].id };
    const reachedRemote = vi.fn(async () => {
      throw new Error("Reached the remote validation fixture");
    });
    let generation = "first-generation";
    const publisher = createBuilderGit({
      projectId: project,
      repository: "fixture/repository",
      installation: "host/fixture",
      state: restarted,
      privateRoot: home,
      now: () => now,
      github: { rest: reachedRemote },
      authorizeGitPush: async () => {
        throw new Error("Unexpected push");
      },
      allowWrites: async () => true,
      readAuthority: async () => ({
        workspaceId: "workspace-nine",
        planId: "b".repeat(64),
        approvedPaths: ["sample.txt"],
        protectedPaths: [],
        baseBranch: "main",
      }),
      machineClaims: {
        async readClaim() {
          return {
            revision: "c".repeat(40),
            record: {
              version: 1,
              installation: "host/fixture",
              generation,
              nonce: "fixture",
              expiresAt: +now / 1000 + 60,
              released: false,
              submission: null,
            },
          };
        },
      },
    });
    const attemptPublish = () =>
      publisher.publish("issue-nine-builder", {
        issue: 9,
        expectedHead: "a".repeat(40),
        changes: [{ kind: "delete", path: "sample.txt" }],
      });
    await expect(attemptPublish()).rejects.toThrow("Factory is holding this issue.");
    expect(reachedRemote).not.toHaveBeenCalled();
    await expect(
      handlers.invokeOwner("factory.lean.answer", { ...resume, decision: "Keep it blocked" }),
    ).resolves.toMatchObject({ refused: expect.any(String) });
    await expect(
      handlers.invokeOwner("factory.lean.answer", {
        ...resume,
        decision: resumeIssueChoice,
        expectedRevision: saved.revision,
      }),
    ).resolves.toEqual({ applied: true });
    generation = "replacement-generation";
    await expect(attemptPublish()).rejects.toThrow("no matching launch");
    expect(reachedRemote).not.toHaveBeenCalled();
    generation = "first-generation";
    await expect(attemptPublish()).rejects.toThrow("Reached the remote validation fixture");
    await restarted.mutate(project, (ledger: IssueJudgmentLedger) => {
      ledger.leases[8].released = true;
      expect(
        recordIssueJudgment({
          ledger,
          operationId: "block",
          decision: block,
          now,
          claimAttempt: null,
        }),
      ).toBe(true);
    });
    const recovered = await restarted.read(project);
    expect(activeIssueHold(recovered, 7, now)).toBeNull();
    expect(activeIssueHold(recovered, 9, now)).toBeNull();
    expect(recovered.escalations).toHaveLength(1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("persists the first watchdog breach before retry and without a push service", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "lean-watchdog-"));
  try {
    let clock = 0;
    const fixture = operationalFixture(home, () => new Date(clock));
    const operations = fixture.open();
    fixture.retryWait.mockImplementationOnce(async () => {
      expect((await operations.runtime.status()).alerts).toEqual(["Issue #7 stalled at checks."]);
    });
    await operations.watchdog.arm("issue:7:checks", new Date(60_000));
    clock = 60_000;
    await operations.tickWatchdog();
    expect(fixture.retryWait).toHaveBeenCalledOnce();
    const restarted = fixture.open();
    expect((await restarted.runtime.status()).alerts).toEqual(["Issue #7 stalled at checks."]);
    expect((await fixture.state.read("fixture")).pendingEvents).toEqual([]);
    clock = 120_000;
    await restarted.tickWatchdog();
    await restarted.tickWatchdog();
    expect(fixture.retryWait).toHaveBeenCalledOnce();
    const ledger = await fixture.state.read("fixture");
    expect(ledger.deadlines["issue:7:checks"].firedAt).toBe(new Date(clock).toISOString());
    expect(ledger.pendingEvents.map(({ routed }) => routed.event.kind)).toEqual(["stall"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("replays a saved owner answer in a new operational Lead session and retries its scoped decision", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "lean-operations-"));
  try {
    const fixture = operationalFixture(home, () => new Date(0));
    const operations = fixture.open();
    const event = await operations.router.route({
      kind: "runner-question",
      issue: 7,
      text: "Which scoped change should I make?",
      commentUrl: "https://example.test/issues/7",
    });
    await operations.reconcile();
    const handlers = createLeanHandlers(
      () => operations.runtime,
      () => new Date(0),
      { ownerIngressReady: async () => true },
    );
    const proposal = await handlers.invokeAgent("session-1", "factory.lean.escalate", {
      projectId: "fixture",
      question: "Which answer should Factory give?",
      why: "The Builder needs a decision.",
      options: ["Approve the scoped change", "Wait"],
      recommended: "Wait",
      blocksIssues: [7],
      eventIds: [event.id],
      expectedRevision: (await fixture.state.read("fixture")).revision,
    });
    const [escalation] = (await fixture.state.read("fixture")).escalations;
    expect(proposal).toEqual({ escalationId: escalation.id });
    fixture.close.mockRejectedValueOnce(new Error("Previous session is still closing"));
    await expect(
      handlers.invokeOwner("factory.lean.answer", {
        projectId: "fixture",
        escalationId: escalation.id,
        decision: "Approve the scoped change",
      }),
    ).rejects.toThrow("Previous session is still closing");
    const restarted = fixture.open();
    await restarted.reconcile();
    await restarted.reconcile();
    expect(fixture.briefs).toHaveLength(2);
    expect(fixture.briefs[1]).toContain('"answer":"Approve the scoped change"');
    expect(fixture.mutateQuestions).toHaveBeenCalledOnce();
    expect(fixture.mutateQuestions).toHaveBeenCalledWith(
      "conversational-lead",
      expect.objectContaining({ operation: "ask" }),
    );
    expect(fixture.prompt).not.toHaveBeenCalled();
    const runner = (await fixture.state.read("fixture")).runners["session-2"];
    const decision = { kind: "answer-lead", issue: 7, text: "Approve the scoped change" } as const;
    fixture.applyDecision.mockRejectedValueOnce(new Error("Builder temporarily unavailable"));
    await expect(
      restarted.runtime.decide({
        decision,
        eventIds: [event.id],
        expectedRevision: (await fixture.state.read("fixture")).revision,
        runner,
      }),
    ).rejects.toThrow("Builder temporarily unavailable");
    const recovered = fixture.open();
    await recovered.reconcile();
    await recovered.reconcile();
    expect(fixture.applyDecision).toHaveBeenCalledTimes(2);
    expect(fixture.applyDecision.mock.calls[1]).toEqual(fixture.applyDecision.mock.calls[0]);
    expect(fixture.briefs).toHaveLength(2);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("refuses public follow-up filing and still supports an ordinary owner escalation", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "lean-private-follow-up-"));
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected forge call"));
  try {
    const fixture = operationalFixture(home, () => new Date(0));
    const lastReply = vi.fn<OperationRuntimeInput["runners"]["lastReply"]>(async () => null);
    fixture.input.runners.lastReply = lastReply;
    const operations = fixture.open();
    const event = await operations.router.route({
      kind: "runner-question",
      issue: 7,
      text: "I noticed work outside the approved scope.",
      commentUrl: "https://example.test/issues/7",
    });
    await operations.reconcile();
    const assigned = await fixture.state.read("fixture");
    const runner = assigned.runners["session-1"];
    lastReply.mockResolvedValueOnce(
      JSON.stringify({
        method: "decide",
        input: {
          decision: {
            kind: "file-issue",
            title: "Fixture follow-up",
            body: "Fixture finding",
            relatesTo: [7],
          },
        },
      }),
    );
    await expect(operations.onRunnerIdle(runner)).rejects.toThrow(
      "Public issue filing is unavailable for Factory.",
    );
    expect(await fixture.state.read("fixture")).toEqual(assigned);
    expect(fixture.applyDecision).not.toHaveBeenCalled();
    expect(fixture.mutateQuestions).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    const question = "Which approach should the Builder implement?";
    const why = "Both approaches satisfy the criteria.";
    lastReply.mockResolvedValueOnce(
      JSON.stringify({
        method: "escalate",
        input: {
          question,
          why,
          options: ["Keep private", "Review the follow-up"],
          recommended: "Keep private",
          blocksIssues: [7],
        },
      }),
    );
    await operations.onRunnerIdle(runner);
    const saved = await fixture.state.read("fixture");
    expect(saved.escalations).toMatchObject([
      { kind: "escalation", question, why, eventIds: [event.id], answeredAt: null },
    ]);
    expect(saved.answeredEvents[event.id]).toBe(new Date(0).toISOString());
    expect((await operations.runtime.status()).escalations).toMatchObject([{ question, why }]);
    expect(fixture.mutateQuestions).toHaveBeenCalledExactlyOnceWith(
      "conversational-lead",
      expect.objectContaining({ operation: "ask", question, why: expect.stringContaining(why) }),
    );
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
    await rm(home, { recursive: true, force: true });
  }
});

it("accepts the assigned reviewed head and delivers its private follow-up once", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "lean-acceptance-follow-up-"));
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected forge call"));
  try {
    const projectId = "fixture";
    const now = () => new Date(0);
    const at = now().toISOString();
    const fixture = operationalFixture(home, now);
    const sha = "a".repeat(40);
    let head = sha;
    fixture.input.candidate = async () => ({
      sha: head,
      labels: [],
      brief: {
        approvedText: "Fix the selected behavior.",
        plan: "Change app.ts.",
        diffSummary: { files: ["app.ts"], outsidePlan: [], additions: 1, deletions: 1 },
        verdict: {
          sha: head,
          approved: true,
          reviewer: {
            agentId: "reviewer",
            role: "reviewer",
            serverId: null,
            account: null,
            accountDefinition: null,
            providerType: null,
            openedAt: at,
            attempt: 1,
          },
          findings: null,
          source: "local-runner",
        },
        evidence: [],
        inFlight: [],
        recentMerges: [],
      },
    });
    const postSendBack = vi.spyOn(fixture.input.actions, "postSendBack");
    const finding = "The timeout in the adjacent setup path also deserves a follow-up.";
    const lastReply = vi.fn(async () =>
      JSON.stringify({ method: "accept", input: {}, privateFollowUp: finding }),
    );
    fixture.input.runners.lastReply = lastReply;
    const send = vi.fn<NonNullable<OperationRuntimeInput["push"]>["send"]>(async () => {});
    send.mockRejectedValueOnce(new Error("No notification recipient"));
    fixture.input.push = { send };
    const operations = fixture.open();
    const event = await operations.router.route({ kind: "reviewed-green", issue: 7, sha });
    await operations.reconcile();
    const assigned = await fixture.state.read(projectId);
    const runner = assigned.runners["session-1"];
    expect(assigned.pendingEvents).toMatchObject([{ routed: { id: event.id }, deliveredAt: at }]);
    await operations.onRunnerIdle({ ...runner, serverId: "another-host" });
    expect(lastReply).not.toHaveBeenCalled();

    head = "b".repeat(40);
    await expect(operations.onRunnerIdle(runner)).rejects.toThrow(/on this head/);
    expect(fixture.briefs[0]).toContain("privateFollowUp");
    expect(await fixture.state.read(projectId)).toEqual(assigned);
    expect(send).not.toHaveBeenCalled();
    head = sha;
    await operations.onRunnerIdle(runner);
    const accepted = await fixture.state.read(projectId);
    expect(accepted.acceptances[7]).toMatchObject([
      { sha, outcome: "accepted", session: runner.agentId },
    ]);
    expect(accepted.answeredEvents[event.id]).toBe(at);
    expect(accepted.escalations).toEqual([]);
    expect(accepted.privateAcceptanceFollowUps).toEqual({
      [event.id]: { id: expect.any(String), issue: 7, sha, text: finding },
    });
    await operations.onRunnerIdle(runner);
    expect(lastReply).toHaveBeenCalledTimes(2);

    const handlers = createLeanHandlers(() => operations.runtime, now, {
      ownerIngressReady: async () => true,
    });
    const agentStatus = await handlers.invokeAgent(runner.agentId, "factory.lean.status", {
      projectId,
    });
    const readerView = await handlers.invokeSocket(
      "factory.lean.view",
      { projectId },
      {
        principalId: "owner",
        credential: "password",
      },
    );
    expect(JSON.stringify(agentStatus)).not.toContain(finding);
    expect(JSON.stringify(readerView)).not.toContain(finding);
    expect(readerView).toMatchObject({ readiness: { ownerPrivateFollowUps: true } });

    const method = "factory.lean.private-follow-ups.list";
    const ownerRead = (runtime: typeof operations.runtime) => {
      const installationId = "3b049ed5-0bd2-4142-a1da-7be6ca9f74ef";
      const serverId = "server-fixture";
      const token = "p".repeat(43);
      const invoke = createLeanOwnerIngress({
        installationId,
        serverId,
        sessions: { expiresAt: (value) => (value === token ? "2027-01-01T00:00:00Z" : null) },
        localOrigins: new Set(),
        handlers: createLeanHandlers(() => runtime, now, { ownerIngressReady: async () => true }),
      });
      return (authorization?: string, before?: string) =>
        invoke(authorization ?? `Bearer ${token}`, {
          installationId,
          serverId,
          action: { method, input: { projectId, before } },
        });
    };
    await expect(handlers.invokeAgent(runner.agentId, method, { projectId })).rejects.toThrow(
      /Unknown/,
    );
    await expect(
      handlers.invokeSocket(
        method,
        { projectId },
        { principalId: "owner", credential: "password" },
      ),
    ).rejects.toThrow(/Unknown/);
    await expect(ownerRead(operations.runtime)("Bearer invalid")).resolves.toMatchObject({
      status: 401,
    });
    const expectedOwnerResponse = {
      status: 200,
      body: {
        output: {
          findings: [{ id: expect.any(String), issue: 7, sha, text: finding }],
          nextBefore: null,
        },
      },
    };
    await expect(ownerRead(operations.runtime)()).resolves.toEqual(expectedOwnerResponse);
    await expect(operations.reconcile()).rejects.toThrow(/needs a retry/);
    const restartedState = createLeanStateStore(home);
    await restartedState.mutate(projectId, (ledger) => {
      ledger.deadlines["test-watchdog"] = { since: at, deadline: at, firedAt: null, breaches: 1 };
    });
    const watcher = vi.fn(async () => {
      throw new Error("Independent watchdog failure");
    });
    // The issue can already be detached after merge when the process restarts.
    const group = createLeanOperationGroup({
      projectId,
      here: "host/fixture",
      paseoHome: home,
      state: restartedState,
      now,
      executionMode: async () => "live",
      laneEpoch: async () => 1,
      fenceLane: async () => true,
      operations: fixture.input,
      operationActions: { ...fixture.input.actions, describeWait: watcher },
      runner: { logger: createTestLogger() },
    });
    await expect(group.tickWatchdog()).rejects.toThrow(/periodic operations need a retry/);
    await expect(group.tickWatchdog()).rejects.toThrow(/periodic operations need a retry/);
    expect(watcher).toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(send.mock.calls)).not.toContain(finding);
    await expect(ownerRead(group.rpc)()).resolves.toEqual(expectedOwnerResponse);
    const older = accepted.privateAcceptanceFollowUps?.[event.id];
    if (!older) throw new Error("The accepted fixture must have a private finding.");
    const newer = Array.from({ length: 25 }, (_, index) => ({
      ...older,
      id: randomUUID(),
      text: `Fixture finding ${index}`,
    }));
    const legacy = { ...older, id: randomUUID() };
    Reflect.deleteProperty(legacy, "sha");
    const invalid = { ...older, id: randomUUID(), sha: "unverified-head" };
    await restartedState.mutate(projectId, (ledger) => {
      const entries = (ledger.privateAcceptanceFollowUps ??= {});
      entries["legacy-missing-sha"] = legacy;
      for (const entry of newer) entries[entry.id] = entry;
      entries["invalid-sha"] = invalid;
    });
    const list = ownerRead(group.rpc);
    await expect(list()).resolves.toEqual({
      status: 200,
      body: { output: { findings: newer.toReversed(), nextBefore: newer[0].id } },
    });
    await expect(list(undefined, newer[0].id)).resolves.toEqual(expectedOwnerResponse);
    expect(fixture.applyDecision).not.toHaveBeenCalled();
    expect(fixture.mutateQuestions).not.toHaveBeenCalled();
    expect(postSendBack).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
    await rm(home, { recursive: true, force: true });
  }
});

function operationalFixture(paseoHome: string, now: () => Date) {
  const projectId = "fixture";
  const state = createLeanStateStore(paseoHome);
  const briefs: string[] = [];
  const retryWait = vi.fn(async () => {});
  const applyDecision = vi.fn<OperationRuntimeInput["actions"]["applyDecision"]>(async () => {});
  const mutateQuestions = vi.fn(async () => []);
  const prompt = vi.fn<OperationRuntimeInput["runners"]["prompt"]>(async () => "sent");
  const close = vi.fn<OperationRuntimeInput["runners"]["close"]>(async (runner) => {
    await state.mutate(projectId, (ledger) => {
      ledger.runners[runner.agentId].closedAt = now().toISOString();
    });
    return { closed: true };
  });
  const input: OperationRuntimeInput = {
    paseoHome,
    projectId,
    state,
    now,
    status: async () => ({
      projectId,
      mode: "lean",
      installation: "host/fixture",
      revision: 0,
      lanes: [],
      issues: [],
      escalations: [],
      alerts: [],
    }),
    holdsIntake: async () => true,
    ownerThread: async () => "conversational-lead",
    candidate: async () => null,
    questions: { readQuestions: async () => [], mutateQuestions },
    actions: {
      applyDecision,
      describeWait: async () => ({ issue: 7, stage: "checks" }),
      retryWait,
      postSendBack: async () => {},
      sendBackToBuilder: async () => {},
    },
    runners: {
      async open({ issue, role, brief, privateAcceptance }) {
        briefs.push(brief);
        const runner = {
          agentId: `session-${briefs.length}`,
          role,
          ...(privateAcceptance && { privateAcceptance }),
          issue,
          serverId: null,
          account: null,
          accountDefinition: null,
          providerType: null,
          openedAt: now().toISOString(),
          attempt: 1,
          closedAt: null,
          closeReason: null,
        };
        await state.mutate(projectId, (ledger) => {
          ledger.runners[runner.agentId] = runner;
        });
        return runner;
      },
      close,
      prompt,
      reattach: async () => ({ attached: [], gone: [] }),
      lastReply: async () => null,
      onStatus: () => () => {},
    },
  };
  const open = () => createOperationRuntime(input);
  return { open, input, state, briefs, retryWait, applyDecision, mutateQuestions, prompt, close };
}

it("detects a stalled first primary poll and clears its alert on a healthy heartbeat", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "lean-primary-loop-"));
  try {
    let clock = 0;
    const now = () => new Date(clock);
    const fixture = operationalFixture(home, now);
    const group = createLeanOperationGroup({
      projectId: "fixture",
      here: "host/fixture",
      paseoHome: home,
      state: fixture.state,
      now,
      executionMode: async () => "live",
      laneEpoch: async () => 1,
      fenceLane: async () => true,
      operations: fixture.input,
      operationActions: fixture.input.actions,
      runner: { logger: createTestLogger() },
    });
    const key = "watchdog:loop";
    const reason = "Factory reconciliation stopped reporting progress.";
    const loopMs = 10 * 60_000;
    clock = loopMs;
    await group.tickWatchdog();
    expect((await group.rpc.status()).alerts).toContain(reason);
    expect((await fixture.state.read("fixture")).deadlines[key]).toMatchObject({
      since: new Date(0).toISOString(),
      deadline: now().toISOString(),
      firedAt: now().toISOString(),
    });

    clock += 1_000;
    await group.noteIdlePoll();
    await group.tickWatchdog();
    expect((await group.rpc.status()).alerts).not.toContain(reason);
    expect((await fixture.state.read("fixture")).deadlines[key]).toMatchObject({
      since: now().toISOString(),
      deadline: new Date(clock + loopMs).toISOString(),
      firedAt: null,
    });
    clock += loopMs;
    await group.tickWatchdog();
    expect((await group.rpc.status()).alerts).toContain(reason);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("keeps a capacity alert until the bound issue finishes recovery", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "lean-capacity-wait-"));
  try {
    let clock = 0;
    let mode: "live" | "dry-run" | "fenced" = "live";
    const now = () => new Date(clock);
    const fixture = operationalFixture(home, now);
    const group = createLeanOperationGroup({
      projectId: "fixture",
      here: "host/fixture",
      paseoHome: home,
      state: fixture.state,
      now,
      executionMode: async () => mode,
      laneEpoch: async () => 1,
      fenceLane: async () => true,
      operations: fixture.input,
      operationActions: fixture.input.actions,
      runner: { logger: createTestLogger() },
    });
    group.bind(7, fixture.input);
    await group.markRecovered(7);
    await group.syncCapacityWaits([7, 8]);
    const first = Object.entries((await fixture.state.read("fixture")).deadlines);
    expect(first).toHaveLength(1);
    expect(first[0][0]).toMatch(/^runtime-wait:8:queued:/);
    clock = 15 * 60_000;
    mode = "dry-run";
    await group.tickWatchdog();
    await group.syncCapacityWaits([7, 9]);
    expect((await group.rpc.status()).alerts).toEqual([]);
    expect(Object.entries((await fixture.state.read("fixture")).deadlines)).toEqual(first);
    mode = "live";
    await fixture.state.mutate("fixture", (ledger) => {
      ledger.loopBeat = now().toISOString();
    });
    group.bind(8, fixture.input);
    await group.syncCapacityWaits([7, 8]);
    await group.tickWatchdog();
    expect((await group.rpc.status()).alerts).toEqual(["Issue #8 stalled at queued."]);
    expect((await fixture.state.read("fixture")).pendingEvents).toEqual([]);
    expect(fixture.retryWait).not.toHaveBeenCalled();
    await group.markRecovered(8);
    expect((await group.rpc.status()).alerts).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.each(["claim", "forge"])("fences secondary alerts across %s failures", async (failure) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "lean-secondary-wait-"));
  try {
    const now = () => new Date(45 * 60_000);
    let generation: string | null = "current";
    let mode: "live" | "fenced" = "fenced";
    let forgeUnavailable = false;
    const fixture = operationalFixture(home, now);
    const foreignEffect = vi.fn(async () => {
      throw new Error("A secondary deadline must not send a primary effect.");
    });
    const open = () =>
      createLeanOperationGroup({
        projectId: "fixture",
        here: "secondary/fixture",
        paseoHome: home,
        state: fixture.state,
        now,
        executionMode: async () => mode,
        laneEpoch: async () => null,
        fenceLane: async () => false,
        hostDispatch: {
          isPrimary: () => false,
          refs: { read: foreignEffect, compareAndSwap: foreignEffect },
          verifyWorkBase: foreignEffect,
        },
        operations: { ...fixture.input, push: { send: foreignEffect } },
        operationActions: fixture.input.actions,
        runner: { logger: createTestLogger() },
      });
    const group = open();
    group.bind(
      7,
      {
        ...fixture.input,
        async status() {
          if (forgeUnavailable) throw new Error("Forge unavailable");
          return fixture.input.status();
        },
      },
      async () => (generation ? { kind: "owned", generation } : null),
    );
    if (failure === "claim") {
      group.bind(8, fixture.input, async () => {
        throw new Error("Claim read failed");
      });
    }
    const hash = "a".repeat(64);
    const current = `runtime-wait:7:building:${hash}:claim:current`;
    const unverified = `runtime-wait:8:planning:${hash}:claim:current`;
    await fixture.state.mutate("fixture", (ledger) => {
      const wait = {
        since: new Date(0).toISOString(),
        deadline: now().toISOString(),
        firedAt: null,
        breaches: 1,
      };
      ledger.deadlines[unverified] = wait;
      ledger.deadlines[current] = wait;
      ledger.deadlines[`runtime-wait:7:approved:${hash}`] = wait;
    });
    await group.tickWatchdog();
    expect((await group.rpc.status()).alerts).toEqual([]);
    mode = "live";
    generation = null;
    await group.tickWatchdog();
    expect((await group.rpc.status()).alerts).toEqual([]);
    generation = "current";
    const before = await fixture.state.read("fixture");
    await group.tickWatchdog();
    expect((await group.rpc.status()).alerts).toEqual(["Issue #7 stalled at building."]);
    const restarted = open();
    expect((await restarted.rpc.status()).alerts).toEqual(["Issue #7 stalled at building."]);
    expect(await fixture.state.read("fixture")).toEqual(before);
    if (failure === "forge") {
      generation = "replacement";
      forgeUnavailable = true;
      await group.tickWatchdog();
      expect((await group.rpc.status()).alerts).toEqual([
        "Live Factory issue status is unavailable.",
      ]);
      const after = await fixture.state.read("fixture");
      expect(after.deadlines[current]).toBeUndefined();
      expect(after.deadlines[unverified]).toEqual(before.deadlines[unverified]);
    }
    expect(foreignEffect).not.toHaveBeenCalled();
    expect(fixture.mutateQuestions).not.toHaveBeenCalled();
    expect(fixture.retryWait).not.toHaveBeenCalled();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.each(["takeover", "release", "expiry"])(
  "settles a verified claim %s during a forge failure",
  async (loss) => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lean-claim-loss-"));
    const now = () => new Date(45 * 60_000);
    const fixture = operationalFixture(home, now);
    const issue = 7;
    const here = "secondary/fixture";
    const primary = "primary/fixture";
    const repository = "terran-labs/widget";
    const base = "a".repeat(40);
    const generation = randomUUID();
    const activeClaim = {
      version: 1,
      installation: here,
      generation,
      nonce: randomUUID(),
      expiresAt: +now() / 1000 + 60,
      released: false,
      submission: null,
    };
    const ref = (record: typeof activeClaim) => ({
      revision: base,
      body: JSON.stringify({ kind: "unsigned-host", repository, issue, record }),
    });
    let evidence: ReturnType<typeof ref> | null = ref(activeClaim);
    const readClaim = async () => evidence;
    const effect = vi.fn(async () => {
      throw new Error("The secondary test must not perform an external effect.");
    });
    const options: LeanRuntimeOptions = {
      projectId: "fixture",
      issue,
      repository,
      here,
      now,
      state: fixture.state,
      paseoHome: home,
      leaseTtlMs: 60_000,
      executionMode: async () => "live",
      laneEpoch: async () => null,
      fenceLane: async () => false,
      canClaim: async () => true,
      releaseRecipeFiles: async () => [],
      machineRunnerPlacement: async () => ({ placement: "host", configCommit: base }),
      async context() {
        return {
          capacity: {
            runners: { open: 0, max: 1 },
            heavy: { running: false, waiting: 0, queueLimit: 0 },
            memory: { ok: true, reason: null },
          },
          config: {
            schema: "vorteo-factory",
            version: 1,
            mode: "lean",
            order: [primary],
            runners: { placement: "host" },
            machines: { [primary]: {}, [here]: {} },
          },
        };
      },
      privatePlanPeer: {
        installation: here,
        hasPeer: (peer) => peer === primary,
        exchange: effect,
        listen: effect,
      },
      hostDispatch: {
        isPrimary: () => false,
        refs: { read: readClaim, compareAndSwap: effect },
        verifyWorkBase: effect,
      },
      github: {
        async rest(method, route) {
          if (
            method === "GET" &&
            route === `repos/${repository}/git/ref/heads/factory/issue-${issue}`
          )
            return { status: 404, body: {} };
          throw new Error("Forge issue facts unavailable");
        },
      },
      runner: {
        logger: createTestLogger(),
        agentManager: { getAgent: () => undefined },
      } as LeanRuntimeOptions["runner"],
      workspace: {} as LeanRuntimeOptions["workspace"],
      operations: { ...fixture.input, push: { send: effect } },
      operationActions: fixture.input.actions,
      enqueue: effect,
    };
    const group = createLeanOperationGroup(options);
    const runtime = createLeanRuntime(options, group);
    try {
      const hash = "a".repeat(64);
      const old = `runtime-wait:${issue}:building:${hash}:claim:${generation}`;
      const other = `runtime-wait:8:building:${hash}:claim:${randomUUID()}`;
      const reason = "Issue #7 stalled at building.";
      const wait = {
        since: new Date(0).toISOString(),
        deadline: now().toISOString(),
        firedAt: null,
        breaches: 1,
      };
      await fixture.state.mutate("fixture", (ledger) => {
        ledger.deadlines[old] = wait;
        ledger.deadlines[other] = wait;
      });
      await group.tickWatchdog();
      expect((await group.rpc.status()).alerts).toContain(reason);
      evidence = null;
      await group.tickWatchdog();
      expect((await fixture.state.read("fixture")).deadlines[old]).toEqual(wait);
      evidence = { ...ref(activeClaim), body: "invalid claim evidence" };
      await group.tickWatchdog();
      expect((await fixture.state.read("fixture")).deadlines[old]).toEqual(wait);
      expect((await group.rpc.status()).alerts).toContain(reason);
      evidence = ref({
        ...activeClaim,
        ...(loss === "takeover" ? { installation: primary, generation: randomUUID() } : {}),
        ...(loss === "release" ? { released: true } : {}),
        ...(loss === "expiry" ? { expiresAt: +now() / 1000 } : {}),
      });
      await expect(runtime.reconcile()).rejects.toThrow("Forge issue facts unavailable");
      expect((await fixture.state.read("fixture")).deadlines[old]).toEqual(wait);
      await group.tickWatchdog();
      const { deadlines } = await fixture.state.read("fixture");
      expect(deadlines[old]).toBeUndefined();
      expect(deadlines[other]).toEqual(wait);
      expect((await group.rpc.status()).alerts).not.toContain(reason);
      expect(effect).not.toHaveBeenCalled();
    } finally {
      runtime.detach();
      await rm(home, { recursive: true, force: true });
    }
  },
);

it("binds new owner answers to one ledger revision and permits an identical replay", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "lean-answer-revision-"));
  try {
    const now = () => new Date(0);
    const fixture = operationalFixture(home, now);
    const operations = fixture.open();
    const projectId = "fixture";
    const escalationId = "question";
    await fixture.state.mutate(projectId, (ledger) => {
      ledger.escalations.push({
        id: escalationId,
        kind: "escalation",
        question: "Which option should Factory use?",
        why: "The Builder needs a decision.",
        options: ["First option", "Second option"],
        recommended: "Second option",
        blocksIssues: [7],
        eventIds: [],
        openedAt: now().toISOString(),
        answeredAt: null,
        answer: null,
      });
    });
    const handlers = createLeanHandlers(() => operations.runtime, now, {
      ownerIngressReady: async () => true,
    });
    const installationId = "3b049ed5-0bd2-4142-a1da-7be6ca9f74ef";
    const serverId = "server-fixture";
    const invoke = createLeanOwnerIngress({
      installationId,
      serverId,
      sessions: { expiresAt: () => "2027-01-01T00:00:00Z" },
      localOrigins: new Set(),
      handlers,
    });
    const authorize = `Bearer ${"x".repeat(43)}`;
    const send = (decision: string, expectedRevision?: number) =>
      invoke(authorize, {
        installationId,
        serverId,
        action: {
          method: "factory.lean.answer",
          input: { projectId, escalationId, decision, expectedRevision },
        },
      });
    const status = await operations.runtime.status();
    expect(status.escalations[0].options).toEqual(["First option", "Second option"]);
    await expect(
      handlers.invokeSocket(
        "factory.lean.view",
        { projectId },
        {
          principalId: "owner",
          credential: "password",
        },
      ),
    ).resolves.toMatchObject({ readiness: { ownerActions: true, ownerAnswerRevision: true } });
    await expect(send("First option", status.revision - 1)).resolves.toMatchObject({
      status: 200,
      body: { output: { code: "stale_revision", revision: status.revision } },
    });
    await expect(send("first option", status.revision)).resolves.toMatchObject({
      status: 200,
      body: { output: { refused: expect.any(String) } },
    });
    expect((await fixture.state.read(projectId)).revision).toBe(status.revision);
    const results = await Promise.all([
      send("First option", status.revision),
      send("Second option", status.revision),
    ]);
    expect(results).toEqual(
      expect.arrayContaining([
        { status: 200, body: { output: { applied: true } } },
        expect.objectContaining({
          body: { output: expect.objectContaining({ code: "stale_revision" }) },
        }),
      ]),
    );
    const saved = await fixture.state.read(projectId);
    const answer = saved.escalations[0].answer;
    expect(answer).not.toBeNull();
    await expect(send(answer ?? "", status.revision)).resolves.toEqual({
      status: 200,
      body: { output: { applied: true } },
    });
    expect(await fixture.state.read(projectId)).toEqual(saved);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

async function readOwnerFixtureResponse(incoming: IncomingMessage) {
  incoming.setEncoding("utf8");
  let body = "";
  for await (const chunk of incoming) body += chunk;
  const headers = new Headers();
  for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
    headers.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1]);
  }
  return new Response(body, { status: incoming.statusCode ?? 500, headers });
}

// The native owner listener requires POSIX socket inodes and owner-only file modes.
const itPosix = it.skipIf(process.platform === "win32");

itPosix("recovers the owner socket after abrupt exit with no active Factory project", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "lean-sock-")));
  const socketPath = leanOwnerSocketPath(home);
  const scope = { installationId: randomUUID(), serverId: "fixture-host" };
  const invokeOwner = vi.fn();
  const invoke = createLeanOwnerIngress({
    ...scope,
    sessions: { expiresAt: () => null },
    localOrigins: new Set(),
    handlers: { invokeOwner },
  });
  let listener: Awaited<ReturnType<typeof listenLeanOwnerIngress>> | undefined;
  let rival: typeof listener;
  try {
    await mkdir(path.dirname(socketPath), { mode: 0o700 });
    // Exit with the listener open, leaving the actual socket inode in place.
    execFileSync(
      process.execPath,
      [
        "-e",
        "require('node:net').createServer().listen(process.argv[1], () => process.exit(0));",
        socketPath,
      ],
      { timeout: 5_000 },
    );
    const stale = await lstat(socketPath);
    expect(stale.isSocket()).toBe(true);

    listener = await listenLeanOwnerIngress(socketPath, invoke);
    const live = await lstat(socketPath);
    expect(live.mode & 0o777).toBe(0o600);
    await expect(
      listenLeanOwnerIngress(socketPath, invoke).then((bound) => {
        rival = bound;
        return bound;
      }),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect((await lstat(socketPath)).ino).toBe(live.ino);
    // With no active runtime or unlocked owner, the restarted bridge still serves authentication.
    await expect(
      forwardLeanOwnerAction({
        ...scope,
        socketPath,
        ownerSession: "a".repeat(43),
        action: { method: "factory.lean.rules.list", input: { projectId: "fixture" } },
      }),
    ).resolves.toMatchObject({ status: 401 });
    expect(invokeOwner).not.toHaveBeenCalled();
  } finally {
    if (rival) await promisify(rival.close.bind(rival))();
    if (listener) await promisify(listener.close.bind(listener))();
    await rm(home, { recursive: true, force: true });
  }
});

itPosix("preserves a non-socket at the private owner path", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "lean-sock-")));
  const socketPath = leanOwnerSocketPath(home);
  try {
    await mkdir(path.dirname(socketPath), { mode: 0o700 });
    await writeFile(socketPath, "preserve this file", { mode: 0o600 });
    const invoke = vi.fn();
    await expect(listenLeanOwnerIngress(socketPath, invoke)).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
    await expect(readFile(socketPath, "utf8")).resolves.toBe("preserve this file");
    expect(invoke).not.toHaveBeenCalled();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

itPosix("binds the owner answer through cookie, coordinator, and private Host socket", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "lean-ui-answer-")));
  const now = () => new Date(0);
  const fixture = operationalFixture(home, now);
  const operations = fixture.open();
  const projectId = "fixture";
  const escalationId = "exact-escalation";
  const installationId = randomUUID();
  const serverId = "fixture-host";
  const origin = "https://owner.example.test";
  const password = "owner-fixture-password";
  const socketPath = leanOwnerSocketPath(home);
  const config: InstallationConfig = {
    public: {
      version: 1,
      installationId,
      origin,
      environments: [{ kind: "host", serverId, endpoint: "host.example.test", useTls: true }],
    },
    listenPort: 0,
    redirectOrigins: [],
    webDistDir: home,
    stateDir: home,
    ownerPasswordHash: hashDaemonPassword(password),
    host: {
      endpoint: "127.0.0.1:6771",
      password: "host-fixture-password",
      startupValidation: { home, node: process.execPath, entrypoint: path.join(home, "worker.js") },
    },
  };
  const handlers = createLeanHandlers(() => operations.runtime, now, {
    ownerIngressReady: async () => true,
  });
  const invoke = createLeanOwnerIngress({
    installationId,
    serverId,
    sessions: createLeanOwnerSessionRegistry(path.join(home, "owner-sessions.json")),
    localOrigins: new Set(),
    handlers,
  });
  const closeListeners: Array<() => Promise<void>> = [];
  try {
    await fixture.state.mutate(projectId, (ledger) => {
      ledger.escalations.push({
        id: escalationId,
        kind: "escalation",
        question: "What should Factory do?",
        why: "The Builder needs a decision.",
        options: ["First option", "Second option"],
        recommended: "Second option",
        blocksIssues: [7],
        eventIds: [],
        openedAt: now().toISOString(),
        answeredAt: null,
        answer: null,
      });
    });
    const host = await listenLeanOwnerIngress(socketPath, invoke);
    closeListeners.push(promisify(host.close.bind(host)));
    const app = createInstallationServer(
      config,
      {
        restart: async () => {
          throw new Error("Unexpected fixture restart");
        },
      },
      pino({ level: "silent" }),
    );
    const coordinator = app.listen(0, "127.0.0.1");
    closeListeners.push(promisify(coordinator.close.bind(coordinator)));
    await new Promise<void>((resolve, reject) => {
      coordinator.once("listening", resolve);
      coordinator.once("error", reject);
    });
    const address = coordinator.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture listener.");
    config.listenPort = address.port;
    let cookie = "";
    const browser = vi.fn(async (route: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      headers.set("Host", new URL(origin).host);
      headers.set("Origin", origin);
      if (cookie) headers.set("Cookie", cookie);
      const body = typeof init.body === "string" ? init.body : undefined;
      return new Promise<Response>((resolve, reject) => {
        const request = httpRequest(
          `http://127.0.0.1:${address.port}${route}`,
          { method: init.method, headers: Object.fromEntries(headers) },
          (incoming) => void readOwnerFixtureResponse(incoming).then(resolve, reject),
        );
        request.on("error", reject);
        request.end(body);
      });
    });
    vi.stubGlobal("fetch", browser);
    const read = () =>
      loadFactoryOwnerStatus(
        (method, input) =>
          handlers.invokeSocket(method, input, {
            principalId: "owner",
            credential: "password",
          }),
        projectId,
      );
    const shown = await read();
    expect(shown).toMatchObject({
      projectId,
      revisionBound: true,
      escalations: [{ id: escalationId, answerBinding: expect.stringMatching(/^[0-9a-f]{64}$/) }],
    });
    const submit = (snapshot: typeof shown, decision: string) =>
      submitFactoryOwnerAnswer(
        snapshot,
        {
          projectId,
          escalationId,
          expectedRevision: snapshot.revision,
          expectedAnswerBinding: snapshot.escalations[0].answerBinding,
          decision,
        },
        requestInstallationOwner,
      );
    await expect(submit(shown, "First option")).rejects.toThrow("Unlock");
    const unlock = await browser("/api/installation/owner/unlock", {
      method: "POST",
      headers: { Authorization: `Bearer ${password}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(unlock.status).toBe(200);
    cookie = unlock.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).toBeTruthy();
    await unlock.arrayBuffer();
    const legacySession = await browser("/api/installation/owner/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(await legacySession.json()).toEqual({
      authenticated: true,
      expiresAt: expect.any(String),
    });

    await fixture.state.mutate(projectId, (ledger) => {
      ledger.escalations[0].why = "The issue changed.";
    });
    await expect(submit(shown, "First option")).rejects.toBeInstanceOf(StaleFactoryOwnerAnswer);
    const refreshed = await read();
    expect(refreshed.revision).toBeGreaterThan(shown.revision);
    expect(refreshed.escalations[0].why).toBe("The issue changed.");
    expect(refreshed.escalations[0].answerBinding).not.toBe(shown.escalations[0].answerBinding);

    await fixture.state.mutate(projectId, (ledger) => {
      ledger.loopBeat = new Date(1000).toISOString();
    });
    expect((await fixture.state.read(projectId)).revision).toBeGreaterThan(refreshed.revision);

    const choices = ["First option", "Second option"];
    const results = await Promise.allSettled(
      choices.map((decision) => submit(refreshed, decision)),
    );
    const acceptedIndex = results.findIndex((result) => result.status === "fulfilled");
    expect(acceptedIndex).toBeGreaterThanOrEqual(0);
    expect(results[1 - acceptedIndex]).toMatchObject({
      status: "rejected",
      reason: expect.any(StaleFactoryOwnerAnswer),
    });
    const saved = await fixture.state.read(projectId);
    expect(saved.escalations[0].answer).toBe(choices[acceptedIndex]);
    await expect(submit(refreshed, choices[acceptedIndex])).resolves.toBeUndefined();
    expect(await fixture.state.read(projectId)).toEqual(saved);

    // An old identical decision cannot replay effects for a replaced event binding.
    await fixture.state.mutate(projectId, (ledger) => {
      ledger.escalations[0].eventIds = ["replacement-event"];
    });
    const replaced = await fixture.state.read(projectId);
    await expect(submit(refreshed, choices[acceptedIndex])).rejects.toBeInstanceOf(
      StaleFactoryOwnerAnswer,
    );
    expect(await fixture.state.read(projectId)).toEqual(replaced);
    expect(
      browser.mock.calls.filter(([route]) => route === "/api/installation/owner/factory/lean"),
    ).toHaveLength(5);
  } finally {
    vi.unstubAllGlobals();
    for (const close of closeListeners.toReversed()) await close();
    await rm(home, { recursive: true, force: true });
  }
});

it("creates only the assigned issue's pending rehearsal ref at its recorded base", async () => {
  const repository = "fixture/scratch";
  const route = `repos/${repository}/git/refs`;
  const baseSha = "a".repeat(40);
  const branch = "factory/issue-7";
  const body = { ref: `refs/heads/${branch}`, sha: baseSha };
  const calls: unknown[] = [];
  const backend = {
    async rest(method: string, target: string, payload?: unknown) {
      calls.push([method, target, payload]);
      return { status: 201, body: null };
    },
  };
  const intent: ClaimState = {
    branch,
    baseSha,
    status: "pending",
    attemptId: "attempt",
    startedAt: new Date(0).toISOString(),
    archivesAtClaim: [],
  };
  let saved: ClaimState | undefined;
  const rehearsal = async () => "review-rehearsal" as const;
  const client = projectGitHub(backend, repository, rehearsal, {
    issue: 7,
    readClaim: async () => saved,
  });
  const post = (request: typeof body) => client.rest("POST", route, request);
  await expect(post(body)).rejects.toThrow(/pending claim/);
  saved = intent;
  await post(body);
  for (const request of [
    { ...body, ref: "refs/heads/factory/issue-8" },
    { ...body, ref: "refs/tags/release" },
    { ...body, sha: "b".repeat(40) },
  ])
    await expect(post(request)).rejects.toThrow(/pending claim/);
  saved = { ...intent, status: "held" };
  await expect(post(body)).rejects.toThrow(/pending claim/);
  await expect(
    projectGitHub(backend, repository, rehearsal).rest("POST", route, body),
  ).rejects.toThrow(/pending claim/);
  expect(calls).toEqual([["POST", route, body]]);
  await projectGitHub(backend, repository, async () => "live").rest("POST", route, body);
  expect(calls).toHaveLength(2);
});

it.each([false, true])(
  "fences reserved GitHub branch writes and primary effects, shared transport %s",
  async (sharedTransport) => {
    const repository = "fixture/scratch";
    const primary = "primary/project";
    const secondary = "secondary/project";
    const issue = 7;
    const config = {
      version: 1,
      mode: "lean",
      order: [primary],
      runners: { placement: "host" },
      machines: { [primary]: {}, [secondary]: {} },
    };
    const { roles } = resolveMachineRoles(config, secondary);
    const root = `repos/${repository}`;
    const refRoute = `${root}/git/refs`;
    const base = "a".repeat(40);
    let claimIsCurrent = true;
    let enrolled = true;
    let charges = 0;
    let afterCharge = () => {};
    const calls: string[] = [];
    function reserve() {
      charges++;
      afterCharge();
    }
    function createRef(route: string) {
      calls.push(route);
      return { status: 201, body: null };
    }
    const github = projectGitHub(
      {
        async rest(_method, route) {
          if (sharedTransport) throw new Error("Use the reserved transport");
          return createRef(route);
        },
        postReservedRef: sharedTransport
          ? async (route, _body, finalFence) => {
              reserve();
              await finalFence();
              return createRef(route);
            }
          : undefined,
      },
      repository,
      async () => (holdsMachineLane(roles, "intake") ? "live" : "fenced"),
      {
        issue,
        readClaim: async () => undefined,
        verifyMachineWorkBase: async (sha) => enrolled && roles?.canClaim === true && sha === base,
      },
      async () => {
        if (sharedTransport) throw new Error("The shared transport reserves its own write");
        reserve();
      },
    );
    const request = { issue, baseSha: base, claimIsCurrent: async () => claimIsCurrent };
    await expect(github.createMachineWorkRef?.(request)).resolves.toBeUndefined();
    await expect(
      github.rest("POST", refRoute, { ref: "refs/heads/factory/issue-8", sha: base }),
    ).rejects.toThrow(/branch reservation/);
    await expect(
      github.createMachineWorkRef?.({
        issue,
        baseSha: "b".repeat(40),
        claimIsCurrent: async () => true,
      }),
    ).rejects.toThrow(/base changed/);
    await expect(github.rest("PUT", `${root}/pulls/9/merge`, { sha: base })).rejects.toThrow();
    await expect(github.rest("POST", `${root}/releases`, { tag_name: "beta" })).rejects.toThrow();
    await expect(
      github.rest("POST", `${root}/issues/7/comments`, { body: "accepted" }),
    ).rejects.toThrow();
    afterCharge = () => {
      claimIsCurrent = false;
    };
    await expect(github.createMachineWorkRef?.(request)).rejects.toThrow(
      /claim or branch base changed/,
    );
    enrolled = false;
    await expect(
      github.createMachineWorkRef?.({ issue, baseSha: base, claimIsCurrent: async () => true }),
    ).rejects.toThrow(/claim or branch base changed/);
    expect(calls).toEqual([refRoute]);
    expect(charges).toBe(2);
  },
);

it("accepts a private plan only from the primary for this claim and fresh request", async () => {
  const binding: PrivatePlanBinding = {
    repository: "fixture/repository",
    primary: "primary/project-a",
    claimant: "secondary/project-b",
    issue: 7,
    generation: "72faabf5-f529-4127-847c-01801862edac",
    head: "a".repeat(40),
    base: "b".repeat(40),
    config: "c".repeat(40),
    planRevision: "d".repeat(64),
  };
  const approved = { files: ["src/private.ts"], heavy: false };
  let current: PrivatePlanBinding | null = binding;
  let retained: unknown;
  const approver = {
    async readApproved() {
      return approved;
    },
  };
  const read = (options: { peer?: string; replay?: boolean; stale?: boolean } = {}) =>
    readPrivatePlanApproval({
      async readCurrent() {
        return current;
      },
      async requestApproval(request) {
        const payload = await servePrivatePlanApproval(approver, binding.claimant, request);
        if (options.stale) current = { ...binding, config: "e".repeat(40) };
        if (options.replay) return { authenticatedPeer: binding.primary, payload: retained };
        retained = payload;
        return { authenticatedPeer: options.peer ?? binding.primary, payload };
      },
    });
  await expect(read()).resolves.toEqual(approved);
  await expect(read({ replay: true })).resolves.toBeNull();
  await expect(read({ peer: "forged/project" })).resolves.toBeNull();
  await expect(read({ stale: true })).resolves.toBeNull();
  await expect(
    servePrivatePlanApproval(approver, "foreign/project", {
      ...binding,
      challenge: "ecc00481-01f8-4c54-a942-f5d97acf220c",
    }),
  ).resolves.toBeNull();
});

const secondaryEffects = [
  "go",
  "receive",
  "disclose",
  "direct",
  "needs-review",
  "sensitive",
  "review-plan",
  "deliver-plan",
] as const;
it.each(secondaryEffects)(
  "enforces the secondary Builder's dispatch and private handoff authority for %s",
  async (effect) => {
    const home = await mkdtemp(path.join(os.tmpdir(), "factory-peer-hold-"));
    const direct = effect === "direct" || effect === "needs-review" || effect === "sensitive";
    const building = direct || effect === "go";
    const issue = 7;
    const projectId = "project";
    const repository = "fixture/repository";
    const primary = "primary/project";
    const claimant = "secondary/project";
    const here = effect === "disclose" || effect === "review-plan" ? primary : claimant;
    const branch = "factory/issue-7";
    const base = "a".repeat(40);
    const head = building ? base : "b".repeat(40);
    const generation = "72faabf5-f529-4127-847c-01801862edac";
    const now = () => new Date(0);
    const at = now().toISOString();
    const state = createLeanStateStore(home);
    const enqueue = vi.fn(async () => true);
    const attempt = createHash("sha256")
      .update(JSON.stringify(["machine-private-plan", generation, base]))
      .digest("hex");
    const plan = makePrivatePlan(
      { issue, projectId, repository, installation: claimant, branch },
      "builder",
      attempt,
      base,
      {
        issue,
        approach: "edit",
        tests: "unit",
        risks: "none",
        outOfScope: "other",
        files: ["src/one.ts"],
        heavy: false,
      },
      at,
    );
    const binding = {
      repository,
      issue,
      primary,
      claimant,
      generation,
      head: base,
      base,
      config: base,
      planRevision: plan.record.revision,
    };
    const proposal = { binding, postedAt: at, files: plan.record.files, heavy: false };
    const decision = {
      binding,
      reviewedHead: head,
      pullNumber: 9,
      improvements: ["Fix the assertion."],
    };
    const expiresAt = new Date(60_000).toISOString();
    const lease = {
      issue,
      branch,
      installation: claimant,
      renewedAt: at,
      expiresAt,
      seenUnchangedSince: at,
      protocol: 1,
      released: false,
    };
    const facts: ReturnType<typeof createLeanGitHub>["readFacts"] = async () => ({
      defaultBranchSha: base,
      readAt: at,
      leases: [lease],
      issues: [
        {
          number: issue,
          title: "Issue",
          labels:
            effect === "needs-review"
              ? ["factory:ready", "factory:needs-plan-review"]
              : ["factory:ready"],
          trust: { trusted: true, reason: "fixture" },
          heavy: false,
          priority: false,
          createdAt: at,
          plan: plan.record,
          go: null,
          questions: [],
          sendBacks: [],
        },
      ],
      pulls: building
        ? []
        : [
            {
              number: 9,
              head,
              branch,
              sameRepo: true,
              files: plan.record.files,
              checks: "passing",
              mergeable: true,
              trustedThreadsOpen: 0,
              labels: [],
            },
          ],
      verdicts: [],
      acceptances: [],
      merged: [],
    });
    const hold = vi.fn(async () => {
      await state.mutate(projectId, (data: IssueJudgmentLedger) => {
        if (effect === "go") {
          expect(Object.keys(data.deadlines)).toEqual(
            expect.arrayContaining([
              expect.stringMatching(
                new RegExp(`^runtime-wait:7:plan-ready:[a-f0-9]{64}:claim:${generation}$`),
              ),
            ]),
          );
        }
        (data.issueHolds ??= {})[issue] = {
          kind: "block",
          reason: "Owner hold",
          escalationId: "owner",
        };
      });
    });
    let workRefReads = 0;
    let approved = false;
    const exchange = vi.fn<NonNullable<LeanRuntimeOptions["privatePlanPeer"]>["exchange"]>(
      async (_peer, payload) => {
        const message = privatePlanMessage.parse(payload);
        if (message.kind === "approval") {
          approved = true;
          return {
            authenticatedPeer: primary,
            payload: await servePrivatePlanApproval(
              { readApproved: async () => ({ files: proposal.files, heavy: false }) },
              claimant,
              message.request,
            ),
          };
        }
        return { authenticatedPeer: claimant, payload: true };
      },
    );
    const createAdapter = githubAdapter.createLeanGitHub;
    const adapter = vi.spyOn(githubAdapter, "createLeanGitHub").mockImplementation((input) => {
      const port = createAdapter(input);
      if (!port.machineLease) throw new Error("Host lease is required by this test");
      return {
        ...port,
        readFacts: facts,
        machineLease: {
          ...port.machineLease,
          readClaim: async () => ({
            revision: base,
            record: {
              version: 1,
              installation: claimant,
              generation,
              nonce: generation,
              expiresAt: 60,
              released: false,
              submission: null,
              workBase: base,
              publishedHead: head,
            },
          }),
        },
        async verifyHostSubmission() {
          if (effect === "disclose") await hold();
          return {
            repository,
            issue,
            pullNumber: 9,
            head,
            baseSha: base,
            configCommit: base,
            planRevision: plan.record.revision,
            installation: claimant,
            generation,
          };
        },
      };
    });
    let runtime: ReturnType<typeof createLeanRuntime> | undefined;
    try {
      type FixtureLedger = IssueJudgmentLedger &
        LaunchLedger & {
          runtimeGo?: Record<
            string,
            {
              direct?: boolean;
              plan: typeof plan.record;
              at: string;
              builderAgentId: string;
              claimGeneration: string;
            }
          >;
        };
      await state.mutate(projectId, (data: FixtureLedger) => {
        data.leases[issue] = lease;
        if (effect === "disclose") {
          data.acceptances[issue] = [
            {
              sha: head,
              planRevision: plan.record.revision,
              outcome: "sent-back",
              improvements: decision.improvements,
              session: "foreman",
              source: "local-session",
              at,
            },
          ];
          return;
        }
        data.runners.builder = {
          agentId: "builder",
          issue,
          role: "lead",
          installation: claimant,
          serverId: null,
          account: null,
          accountDefinition: null,
          providerType: "codex",
          openedAt: at,
          attempt: 1,
          closedAt: null,
          closeReason: null,
          workspaceId: "workspace",
        };
        data.privatePlans = { [issue]: plan };
        if (effect === "receive" || effect === "deliver-plan") {
          data.runtimeGo = {
            [issue]: {
              plan: plan.record,
              at,
              direct: effect === "deliver-plan",
              builderAgentId: "builder",
              claimGeneration: generation,
            },
          };
          data.builderPublications = {
            published: {
              issue,
              branch,
              planId: plan.record.revision,
              builderAgentId: "builder",
              workspaceId: "workspace",
              previousHead: base,
              head,
              paths: proposal.files,
              preparedAt: at,
              pushedAt: at,
              claimGeneration: generation,
            },
          };
        }
      });
      if (effect === "disclose") {
        const store = createPeerPlanStore(state, projectId, issue);
        await store.record(proposal);
        const router = createRouter({ state, projectId, planAcceptanceEnabled: () => true });
        const routed = await router.route(privatePeerPlanEvent(proposal));
        expect(await store.approveDecision(proposal, [routed.id])).toBe(true);
      }
      const options: LeanRuntimeOptions = {
        projectId,
        issue,
        repository,
        here,
        now,
        state,
        paseoHome: home,
        leaseTtlMs: 60_000,
        executionMode: async () => "live",
        laneEpoch: async () => null,
        fenceLane: async () => false,
        canClaim: async () => true,
        releaseRecipeFiles: async () => [],
        async context() {
          return {
            capacity: {
              runners: { open: 0, max: 1 },
              heavy: { running: false, waiting: 0, queueLimit: 0 },
              memory: { ok: true, reason: null },
            },
            config: {
              schema: "vorteo-factory",
              version: 1,
              mode: "lean",
              order: [primary],
              runners: {
                placement: "host",
                ...(direct || effect === "review-plan" || effect === "deliver-plan"
                  ? { secondaryDispatch: "direct" }
                  : {}),
              },
              sensitivePaths: effect === "sensitive" ? ["src/**"] : [],
              machines: { [primary]: {}, [claimant]: {} },
            },
          };
        },
        github: {
          async rest(method, route) {
            expect([method, route]).toEqual(["GET", `repos/${repository}/git/ref/heads/${branch}`]);
            if (effect === "receive" || (effect === "go" && approved)) {
              // Set the hold during the final ref check, after the earlier dispatch hold checks.
              if (++workRefReads === (effect === "go" ? 6 : 3)) await hold();
            }
            return { status: 200, body: { ref: "refs/heads/" + branch, object: { sha: head } } };
          },
        },
        privatePlanPeer: direct
          ? undefined
          : {
              installation: here,
              exchange,
              hasPeer: () => true,
              listen: async () => async () => {},
            },
        hostDispatch: {
          isPrimary: () => here === primary,
          refs: {
            read: async () => null,
            compareAndSwap: async () => false,
            compareAndSwapWork: async () => false,
          },
          verifyWorkBase: async () => true,
        },
        machineRunnerPlacement: async () => ({ placement: "host", configCommit: base }),
        machineReviewPolicy: async () => ({ configCommit: base, providerType: "claude" }),
        builderPublication: { socketRoot: home, privateRoot: home, codexPath: "/test/codex" },
        runner: {
          logger: createTestLogger(),
          agentManager: { getAgent: () => undefined },
        } as LeanRuntimeOptions["runner"],
        workspace: {} as LeanRuntimeOptions["workspace"],
        operations: {
          ownerThread: async () => "owner",
          questions: { readQuestions: async () => [], mutateQuestions: async () => [] },
        },
        operationActions: {
          applyAnswer: async () => {},
          describeWait: async () => null,
          retryWait: async () => {},
        },
        enqueue,
      };
      const group = createLeanOperationGroup(options);
      const bind = group.bind.bind(group);
      const bindIssue = vi.spyOn(group, "bind").mockImplementation(bind);
      runtime = createLeanRuntime(options, group);
      if (effect === "deliver-plan") {
        exchange.mockRejectedValueOnce(new Error("Primary offline"));
        exchange.mockResolvedValue({ authenticatedPeer: primary, payload: true });
        await runtime.reconcile();
        await runtime.reconcile();
        await runtime.reconcile();
        expect(exchange.mock.calls).toEqual(
          Array(2).fill([primary, { kind: "review-plan", proposal, head, pullNumber: 9 }]),
        );
        return;
      }
      if (effect === "review-plan") {
        const message = { kind: "review-plan" as const, proposal, head, pullNumber: 9 };
        const store = createPeerPlanStore(state, projectId, issue);
        expect(await runtime.receivePrivatePlan(claimant, { ...message, head: base })).toBe(false);
        expect(await store.read()).toBeUndefined();
        expect(await runtime.receivePrivatePlan(claimant, message)).toBe(true);
        expect(await runtime.receivePrivatePlan(claimant, message)).toBe(true);
        expect(await store.read()).toEqual({ proposal, approved: true, direct: true });
        expect(enqueue).not.toHaveBeenCalled();
        return;
      }
      if (building) await runtime.reconcile();
      if (direct) {
        expect(exchange).not.toHaveBeenCalled();
        expect(enqueue).toHaveBeenCalledTimes(effect === "direct" ? 1 : 0);
        return;
      }
      if (effect === "receive") {
        await expect(
          runtime.receivePrivatePlan(primary, { kind: "send-back", decision }),
        ).resolves.toBe(false);
      }
      if (effect === "disclose") {
        const input = bindIssue.mock.calls[0][1];
        const eventId = acceptanceEventId(issue, head);
        await expect(input.actions.sendBackToBuilder({ issue, eventId, text: "" })).rejects.toThrow(
          /waiting to deliver/,
        );
        expect(exchange).not.toHaveBeenCalled();
      }
      expect(hold).toHaveBeenCalledOnce();
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      runtime?.detach();
      adapter.mockRestore();
      await rm(home, { recursive: true, force: true });
    }
  },
);

it("exchanges scoped private approvals over mutually authenticated TLS across isolated Host state", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "factory-peer-"));
  async function certificate(name: string) {
    const keyFile = path.join(home, name + ".key");
    const certFile = path.join(home, name + ".crt");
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
        `/CN=factory-fixture-${name}`,
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ],
      { stdio: "ignore" },
    );
    const [key, cert] = await Promise.all([readFile(keyFile, "utf8"), readFile(certFile, "utf8")]);
    return { key, cert, fingerprint: new X509Certificate(cert).fingerprint256 };
  }
  async function availablePort(): Promise<number> {
    const server = createServer();
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close((error) => {
          if (error || !address || typeof address === "string")
            reject(error ?? new Error("No test port"));
          else resolve(address.port);
        });
      });
    });
  }
  const close: Array<() => Promise<void>> = [];
  try {
    const [primaryCert, secondaryCert, otherCert] = await Promise.all([
      certificate("primary"),
      certificate("secondary"),
      certificate("other"),
    ]);
    const ca = [primaryCert.cert, secondaryCert.cert, otherCert.cert].join("\n");
    const primaryPort = await availablePort();
    const secondaryPort = await availablePort();
    const primaryId = "primary/project";
    const secondaryId = "secondary/project";
    const trustedOrigin = `https://127.0.0.1:${primaryPort}`;
    const primary = createPrivatePlanPeer(
      {
        installation: primaryId,
        host: "127.0.0.1",
        port: primaryPort,
        ca,
        key: primaryCert.key,
        cert: primaryCert.cert,
        peers: {
          [secondaryId]: {
            origin: `https://127.0.0.1:${secondaryPort}`,
            fingerprint: secondaryCert.fingerprint,
          },
        },
      },
      "primary",
    );
    const secondaryConfig = {
      installation: secondaryId,
      host: "127.0.0.1",
      port: secondaryPort,
      ca,
      key: secondaryCert.key,
      cert: secondaryCert.cert,
      peers: { [primaryId]: { origin: trustedOrigin, fingerprint: primaryCert.fingerprint } },
    };
    const secondary = createPrivatePlanPeer(secondaryConfig, "secondary");
    const wrong = createPrivatePlanPeer(
      { ...secondaryConfig, key: otherCert.key, cert: otherCert.cert },
      "secondary",
    );
    const wrongServer = createPrivatePlanPeer(
      {
        ...secondaryConfig,
        peers: { [primaryId]: { origin: trustedOrigin, fingerprint: otherCert.fingerprint } },
      },
      "secondary",
    );
    const ledgerHome = path.join(home, "primary");
    let store = createPeerPlanStore(createLeanStateStore(ledgerHome), "project", 7);
    const router = createRouter({
      state: createLeanStateStore(ledgerHome),
      projectId: "project",
      planAcceptanceEnabled: () => true,
    });
    const binding: PrivatePlanBinding = {
      repository: "fixture/repository",
      primary: primaryId,
      claimant: secondaryId,
      issue: 7,
      generation: "72faabf5-f529-4127-847c-01801862edac",
      head: "a".repeat(40),
      base: "a".repeat(40),
      config: "a".repeat(40),
      planRevision: "b".repeat(64),
    };
    const proposal = {
      binding,
      files: ["src/private.ts"],
      heavy: false,
      postedAt: new Date(0).toISOString(),
    };
    close.push(
      await primary.listen(async (peer, payload) => {
        const message = privatePlanMessage.parse(payload);
        if (privatePlanMessageIssue(message, primaryId, peer) !== 7) return null;
        if (message.kind === "ready") {
          return peer === secondaryId && message.binding.generation === binding.generation;
        }
        if (message.kind === "propose") {
          if (peer !== message.proposal.binding.claimant) return null;
          return store.record(message.proposal);
        }
        if (message.kind !== "approval") return null;
        return servePrivatePlanApproval(
          {
            async readApproved(request) {
              const saved = await store.read();
              if (!saved?.approved || !samePrivatePlanBinding(saved.proposal.binding, request))
                return null;
              return { files: saved.proposal.files, heavy: saved.proposal.heavy };
            },
          },
          peer,
          message.request,
        );
      }),
    );
    const read = (current = binding) =>
      readPrivatePlanApproval({
        async readCurrent() {
          return current;
        },
        requestApproval: (request) => secondary.exchange(primaryId, { kind: "approval", request }),
      });
    await expect(
      wrong.exchange(primaryId, { kind: "propose", proposal }).catch(() => null),
    ).resolves.toBeNull();
    await expect(wrongServer.exchange(primaryId, { kind: "propose", proposal })).rejects.toThrow(
      /peer certificate did not match/,
    );
    const { planRevision: _, ...scope } = binding;
    await expect(
      secondary.exchange(primaryId, { kind: "ready", binding: scope }),
    ).resolves.toMatchObject({ payload: true });
    await expect(
      secondary.exchange(primaryId, { kind: "propose", proposal }),
    ).resolves.toMatchObject({ payload: true });
    await expect(read()).resolves.toBeNull();
    await expect(store.approveDecision(proposal, ["unrelated"])).resolves.toBe(false);
    const event = await router.route(privatePeerPlanEvent(proposal));
    await expect(store.approveDecision(proposal, [event.id])).resolves.toBe(true);
    store = createPeerPlanStore(createLeanStateStore(ledgerHome), "project", 7);
    await expect(read()).resolves.toEqual({ files: proposal.files, heavy: false });
    await expect(read({ ...binding, config: "f".repeat(40) })).resolves.toBeNull();
    const enqueueGo = vi.fn(async () => true);
    await expect(
      enqueueBoundPrivatePlan(
        binding,
        async () => ({ ...binding, config: "f".repeat(40) }),
        enqueueGo,
      ),
    ).resolves.toBe(false);
    expect(enqueueGo).not.toHaveBeenCalled();
    await expect(enqueueBoundPrivatePlan(binding, async () => binding, enqueueGo)).resolves.toBe(
      true,
    );
    expect(enqueueGo).toHaveBeenCalledOnce();
    await expect(
      secondary.exchange(primaryId, { kind: "propose", proposal }),
    ).resolves.toMatchObject({ payload: false });

    const reviewedHead = "c".repeat(40);
    let currentHead = reviewedHead;
    let currentGeneration = binding.generation;
    let busy = true;
    const attempts: string[] = [];
    const secondaryHome = path.join(home, "secondary");
    function openReceiver() {
      const receive = createPeerSendBackReceiver({
        state: createLeanStateStore(secondaryHome),
        projectId: "project",
        async authorize(decision) {
          return (
            decision.reviewedHead === currentHead &&
            samePrivatePlanBinding(decision.binding, { ...binding, generation: currentGeneration })
          );
        },
        async deliver(_decision, messageId) {
          attempts.push(messageId);
          return !busy;
        },
      });
      return secondary.listen(async (peer, payload) => {
        const message = privatePlanMessage.parse(payload);
        if (
          message.kind !== "send-back" ||
          privatePlanMessageIssue(message, secondaryId, peer) !== 7
        )
          return null;
        return receive(message.decision);
      });
    }
    const decision: PrivatePlanSendBack = {
      binding,
      reviewedHead,
      pullNumber: 9,
      improvements: ["Fix the private assertion."],
    };
    const sendBack = (value = decision) =>
      primary.exchange(secondaryId, { kind: "send-back", decision: value });
    const firstReceiver = await openReceiver();
    close.push(firstReceiver);
    await expect(
      secondary.exchange(primaryId, {
        kind: "send-back",
        decision: { ...decision, binding: { ...binding, primary: secondaryId } },
      }),
    ).resolves.toMatchObject({ payload: null });
    await expect(sendBack()).resolves.toMatchObject({ payload: false });
    expect(attempts).toHaveLength(1);
    await firstReceiver();
    close.push(await openReceiver());
    busy = false;
    await expect(
      sendBack({ ...decision, improvements: ["Changed findings."] }),
    ).resolves.toMatchObject({
      payload: false,
    });
    const retries = await Promise.all([sendBack(), sendBack()]);
    expect(retries.map((answer) => answer?.payload)).toEqual([true, true]);
    expect(attempts).toEqual([attempts[0], attempts[0]]);
    currentHead = "d".repeat(40);
    await expect(sendBack()).resolves.toMatchObject({ payload: false });
    currentHead = reviewedHead;
    currentGeneration = "c3106680-d43c-47f3-8ce3-5fdaf9198f4a";
    await expect(sendBack()).resolves.toMatchObject({ payload: false });
    expect(attempts).toHaveLength(2);

    const newBase = "f".repeat(40);
    const replacement = {
      ...proposal,
      binding: {
        ...binding,
        generation: currentGeneration,
        config: newBase,
        base: newBase,
        head: newBase,
      },
    };
    await expect(
      secondary.exchange(primaryId, { kind: "propose", proposal: replacement }),
    ).resolves.toMatchObject({ payload: true });
    const replacementEvent = await router.route(privatePeerPlanEvent(replacement));
    expect(replacementEvent.id).not.toBe(event.id);
    await expect(store.approveDecision(replacement, [event.id])).resolves.toBe(false);
    await expect(store.approveDecision(proposal, [event.id])).resolves.toBe(false);
    const enqueueReplacementGo = vi.fn(async () => true);
    async function tryReplacementGo() {
      const approved = await authorizePrivatePlanGo(replacement, {
        async readCurrent() {
          return replacement.binding;
        },
        requestApproval: (request) => secondary.exchange(primaryId, { kind: "approval", request }),
      });
      return approved
        ? enqueueBoundPrivatePlan(approved, async () => replacement.binding, enqueueReplacementGo)
        : false;
    }
    await expect(tryReplacementGo()).resolves.toBe(false);
    expect(enqueueReplacementGo).not.toHaveBeenCalled();
    await expect(store.approveDecision(replacement, [replacementEvent.id])).resolves.toBe(true);
    await expect(tryReplacementGo()).resolves.toBe(true);
    expect(enqueueReplacementGo).toHaveBeenCalledOnce();
  } finally {
    await Promise.all(close.map((stop) => stop()));
    await rm(home, { recursive: true, force: true });
  }
});

it("refuses a Host pull head without an atomic publication for the current claim", async () => {
  const repository = "fixture/repository";
  const issue = 7;
  const ref = "refs/heads/factory/issue-7";
  const candidate = "c".repeat(40);
  async function unexpectedEffect(): Promise<never> {
    throw new Error("An unbound head must not reach approval or further GitHub reads");
  }
  const github = createLeanGitHub({
    repository,
    projectId: "project-a",
    here: "primary/project-a",
    scopeIssue: issue,
    now: () => new Date(0),
    leaseTtlMs: 60_000,
    github: {
      async rest(method, route) {
        if (method !== "GET" || route !== `repos/${repository}/git/ref/heads/factory/issue-7`)
          return unexpectedEffect();
        return { status: 200, body: { ref, object: { sha: candidate } } };
      },
    },
    hostDispatch: {
      isPrimary: () => true,
      verifyWorkBase: unexpectedEffect,
      refs: {
        async read() {
          return {
            revision: "d".repeat(40),
            body: JSON.stringify({
              kind: "unsigned-host",
              repository,
              issue,
              record: {
                version: 1,
                installation: "secondary/project-b",
                generation: "72faabf5-f529-4127-847c-01801862edac",
                nonce: "ecc00481-01f8-4c54-a942-f5d97acf220c",
                expiresAt: 60,
                released: false,
                submission: null,
                workBase: "a".repeat(40),
                publishedHead: "b".repeat(40),
              },
            }),
          };
        },
        compareAndSwap: unexpectedEffect,
      },
    },
    hostSourceForHead: unexpectedEffect,
    readApprovedForeignPlan: unexpectedEffect,
    currentMergeEpoch: unexpectedEffect,
    fenceMerge: unexpectedEffect,
    readIntent: unexpectedEffect,
    recordIntent: unexpectedEffect,
    releaseRecipeFiles: unexpectedEffect,
    reportProtectedChange: unexpectedEffect,
    readClaim: unexpectedEffect,
    writeClaim: unexpectedEffect,
    readApproval: unexpectedEffect,
    readPlan: unexpectedEffect,
    readGo: unexpectedEffect,
    recordMerge: unexpectedEffect,
  });
  await expect(
    github.verifyHostSubmission({ issue, pullNumber: 9, head: candidate }),
  ).resolves.toBeNull();
});

it("refuses intake decisions and acceptance in the secondary operation group", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "factory-secondary-operations-"));
  try {
    const projectId = "scratch";
    const state = createLeanStateStore(home);
    async function unexpectedEffect(): Promise<never> {
      throw new Error("The secondary must not execute a primary operation");
    }
    const { rpc } = createLeanOperationGroup({
      projectId,
      here: "secondary/scratch",
      paseoHome: home,
      now: () => new Date(0),
      state,
      executionMode: async () => "live",
      laneEpoch: async () => null,
      fenceLane: async () => false,
      hostDispatch: {
        refs: { read: unexpectedEffect, compareAndSwap: unexpectedEffect },
        isPrimary: () => false,
        verifyWorkBase: unexpectedEffect,
      },
      operations: {
        ownerThread: unexpectedEffect,
        questions: { readQuestions: unexpectedEffect, mutateQuestions: unexpectedEffect },
      },
      runner: { logger: createTestLogger() },
      operationActions: {
        applyDecision: unexpectedEffect,
        applyAnswer: unexpectedEffect,
        describeWait: unexpectedEffect,
        retryWait: unexpectedEffect,
      },
    });
    const runner: RunnerRef = {
      agentId: "secondary-foreman",
      role: "foreman-op",
      serverId: null,
      account: null,
      accountDefinition: null,
      providerType: null,
      openedAt: new Date(0).toISOString(),
      attempt: 1,
    };
    const before = await state.read(projectId);
    await expect(
      rpc.decide({
        runner,
        eventIds: [],
        expectedRevision: before.revision,
        decision: { kind: "approve-widened-plan", issue: 7, files: ["app.ts"] },
      }),
    ).resolves.toMatchObject({ refused: expect.stringContaining("intake lane holder") });
    await expect(rpc.acceptance.accept(7, "a".repeat(40), runner)).resolves.toMatchObject({
      refused: expect.stringContaining("intake lane holder"),
    });
    const handlers = createLeanHandlers(
      () => rpc,
      () => new Date(0),
      {
        ownerIngressReady: async () => true,
      },
    );
    await expect(
      handlers.invokeOwner("factory.lean.answer", {
        projectId,
        escalationId: "primary-hold",
        decision: resumeIssueChoice,
        expectedRevision: before.revision,
      }),
    ).rejects.toThrow(/intake lane holder/i);
    expect(await state.read(projectId)).toEqual(before);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.each([
  { role: "lead", provider: "claude", remaining: 35, buffer: 10, starts: false },
  { role: "lead", provider: "claude", remaining: 36, buffer: 10, starts: true },
  { role: "lead", provider: "codex", remaining: 26, buffer: 0, starts: true },
  { role: "reviewer", provider: "claude", remaining: 26, buffer: 0, starts: true },
  { role: "foreman-op", provider: "claude", remaining: 26, buffer: 0, starts: true },
  { role: "reviewer", provider: "claude", remaining: 25, buffer: 0, starts: false },
] as const)(
  "applies a $buffer point buffer for $role on $provider at $remaining percent",
  async ({ role, provider, remaining, buffer, starts }) => {
    const at = new Date("2026-11-27T18:00:00Z");
    const policy = localAccountPolicy(
      {
        serverId: "host",
        settings: () =>
          MutableDaemonConfigSchema.parse({
            mcp: { injectIntoAgents: false },
            agentProfiles: [{ id: "runner", name: "Runner", provider, model: "claude-sonnet-5" }],
          }),
        readAuthority: async () => null,
        providerSnapshot: async () => [{ provider, enabled: true, status: "ready" }],
        runner: { agentManager: { usageLimitsByProvider: async () => new Map() } },
        factoryAccounts: { profileAccount: () => null },
      },
      "project",
      null,
      async () => ({
        fetchedAt: at.toISOString(),
        providers: [
          {
            providerId: provider,
            displayName: provider,
            planLabel: null,
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: remaining },
              ...(provider === "claude"
                ? [
                    {
                      id: "weekly_model_fable",
                      label: "Fable",
                      remainingPct: 0,
                      claudeModelFamily: "fable" as const,
                    },
                  ]
                : []),
            ],
          },
        ],
      }),
    );
    const result = await policy({
      projectId: "project",
      serverId: null,
      role,
      providerType: provider,
      profileId: "runner",
      candidates: [
        { local: provider, placed: provider, definition: null, reason: null, until: NaN },
      ],
      builder: null,
      runners: {},
      now: () => at,
    });
    const decision = "parked" in result ? result.parked.accountPolicy : result.accountPolicy;
    expect(decision?.candidates[0]).toMatchObject({ floorPct: 25, reservedHeadroomPct: buffer });
    expect(decision?.provider).toBe(starts ? provider : null);
    if (starts && provider === "claude")
      expect(result).toHaveProperty("expectedQuotaModel", "claude-sonnet-5");
  },
);

async function claimToMerge(observer?: PracticeObserver) {
  const home = await mkdtemp(path.join(os.tmpdir(), "lean-service-"));
  try {
    const state = createLeanStateStore(home);
    const projectId = "scratch";
    const here = "host/scratch";
    const at = new Date(0).toISOString();
    const facts: GitHubFacts = {
      issues: [
        {
          number: 1,
          title: "One change",
          labels: ["factory:ready"],
          trust: { trusted: true },
          heavy: false,
          priority: false,
          createdAt: at,
          plan: null,
          go: null,
          questions: [],
          sendBacks: [],
        },
      ],
      pulls: [],
      leases: [],
      verdicts: [],
      acceptances: [],
      defaultBranchSha: "base",
      readAt: at,
    };
    const checked: PullRef = { number: 2, headSha: "reviewed", checks: "passing" };
    let verdict: Verdict | undefined;
    let acceptance: Acceptance | undefined;
    const merged: string[] = [];
    const actions: string[] = [];
    const service = createLeanReconciler({
      projectId,
      state,
      now: () => new Date(at),
      facts: async () => facts,
      context: async () => ({
        here,
        now: new Date(at),
        lanesHeld: new Set(["merge", "intake"]),
        config: null,
        capacity: {
          runners: { open: 0, max: 3 },
          heavy: { running: false, waiting: 0, queueLimit: 1 },
          memory: { ok: true, reason: null },
        },
      }),
      async execute(action) {
        actions.push(action.kind === "open-runner" ? action.role : action.kind);
        if (action.kind === "claim") {
          facts.leases.push({
            issue: 1,
            branch: "factory/issue-1",
            installation: here,
            renewedAt: at,
            expiresAt: "2099-01-01",
            seenUnchangedSince: at,
            protocol: 1,
            released: false,
          });
        } else if (action.kind === "open-runner") {
          const role = action.role;
          const runner: RunnerRef = {
            role,
            agentId: role,
            serverId: null,
            account: role,
            accountDefinition: role,
            providerType: "fake",
            openedAt: at,
            attempt: 1,
          };
          await state.mutate(projectId, (ledger: IssueLedger) => {
            ledger.runners[role] = { ...runner, issue: 1, closedAt: null, closeReason: null };
            if (role === "lead")
              facts.issues[0].plan = { files: ["a"], commentId: 1, heavy: false, postedAt: at };
            if (role === "reviewer") {
              verdict = {
                sha: checked.headSha,
                approved: true,
                reviewer: runner,
                findings: null,
                source: "local-runner",
              };
              ledger.localVerdicts = { 1: verdict };
            }
            if (role === "foreman-op") {
              acceptance = {
                sha: checked.headSha,
                outcome: "accepted",
                improvements: [],
                session: role,
                source: "local-session",
                at,
              };
              ledger.acceptances[1] = [acceptance];
            }
          });
        } else if (action.kind === "send-go") {
          facts.issues[0].go = { files: action.files, at };
          facts.pulls.push({
            number: checked.number,
            head: checked.headSha,
            branch: facts.leases[0].branch,
            sameRepo: true,
            files: ["a"],
            checks: "pending",
            reviewEligible: true,
            mergeable: true,
            trustedThreadsOpen: 0,
            labels: [],
          });
        } else throw new Error("Unexpected action " + action.kind);
      },
      mergeGate: createMergeGate({
        here,
        currentMergeEpoch: async () => 1,
        fenceMerge: async (epoch) => epoch === 1,
        ...createMergeIntentStore(state, projectId, async (epoch) => epoch === 1),
        async read() {
          const pull = {
            ...checked,
            branch: facts.leases[0].branch,
            sameRepo: true,
            targetsDefaultBranch: true,
          };
          if (merged.length) return { kind: "merged", pull, mergeSha: "merged" };
          const { runners } = await state.read(projectId);
          return {
            kind: "open",
            pull,
            trust: facts.issues[0].trust,
            blocked: false,
            lease: facts.leases[0],
            ownerOnly: { checkedHeadSha: checked.headSha, touched: [] },
            checksHeadSha: checked.headSha,
            trustedThreadsOpen: 0,
            mergeable: true,
            lead: runners.lead,
            reviewer: runners.reviewer,
            verdict: verdict ?? null,
            acceptance: acceptance ?? null,
            acceptanceSession: runners["foreman-op"],
          };
        },
        async submit(target) {
          expect(target.headSha).toBe(facts.pulls[0].head);
          merged.push(target.headSha);
          return { kind: "submitted" };
        },
        async complete() {
          return { done: true };
        },
      }),
      async recordMerge() {
        facts.issues = [];
      },
      practice: observer && { issue: 1, observer },
    });
    for (let cycle = 0; cycle < 5; cycle++) await service.reconcile();
    expect(actions).toEqual(["claim", "lead", "send-go", "reviewer"]);
    expect(merged).toEqual([]);
    facts.pulls[0].checks = "passing";
    for (let cycle = 0; cycle < 3; cycle++) await service.reconcile();
    expect(actions).toEqual(["claim", "lead", "send-go", "reviewer", "foreman-op"]);
    expect(merged).toEqual(["reviewed"]);
    return { actions, merged, ledger: await state.read(projectId) };
  } finally {
    await rm(home, { force: true, recursive: true });
  }
}

/** Writes over everything it can reach, at any depth. */
function scribble(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const [key, inner] of Object.entries(value)) {
    scribble(inner);
    Reflect.set(value, key, "scribbled");
  }
  if (Array.isArray(value)) value.push("scribbled");
}

/** Three ways in which practice mode can go wrong while it looks on. */
function scribblingPractice(take: (at: string) => Sighting): void {
  scribble(take(new Date(0).toISOString()));
}
function brokenPractice(): never {
  throw new Error("Practice mode is broken.");
}
function stuckPractice(): Promise<never> {
  return new Promise(() => {});
}

it("claims a labeled issue and requests a pinned merge after local review and acceptance", async () => {
  const alone = await claimToMerge();
  for (const look of [vi.fn(brokenPractice), vi.fn(stuckPractice), vi.fn(scribblingPractice)]) {
    expect(await claimToMerge({ look })).toEqual(alone);
    expect(look.mock.calls.length).toBeGreaterThan(alone.actions.length);
  }
});

it("records a merge found on GitHub whether practice mode works, fails or is stuck", async () => {
  const issue = 7;
  const head = "a".repeat(40);
  const mergeSha = "b".repeat(40);
  const at = new Date(0).toISOString();

  async function recordMerge(practice?: LeanRuntimeOptions["practice"]) {
    const home = await mkdtemp(path.join(os.tmpdir(), "lean-merge-practice-"));
    const now = () => new Date(at);
    const { state, input } = operationalFixture(home, now);
    const effect = vi.fn(async () => {
      throw new Error("Recording a merge must not reach outside.");
    });
    const createAdapter = githubAdapter.createLeanGitHub;
    const adapter = vi.spyOn(githubAdapter, "createLeanGitHub").mockImplementation((options) => ({
      ...createAdapter(options),
      readFacts: async () => ({
        issues: [],
        pulls: [],
        leases: [],
        verdicts: [],
        acceptances: [],
        defaultBranchSha: mergeSha,
        readAt: at,
        merged: [{ issue, pr: { number: 9, headSha: head, checks: "passing" }, mergeSha }],
      }),
    }));
    const gate = vi.spyOn(mergeGate, "createMergeGate").mockReturnValue({
      evaluate: effect,
      merge: effect,
      recoverMerged: async () => ({ mergeSha }),
    });
    const options: LeanRuntimeOptions = {
      projectId: input.projectId,
      issue,
      repository: "example/synthetic",
      here: "host/fixture",
      now,
      state,
      paseoHome: home,
      leaseTtlMs: 60_000,
      executionMode: async () => "live",
      laneEpoch: async () => 1,
      fenceLane: async () => true,
      canClaim: async () => true,
      releaseRecipeFiles: async () => [],
      context: effect,
      practice,
      github: { rest: effect },
      runner: {
        logger: createTestLogger(),
        agentManager: { getAgent: () => undefined },
      } as LeanRuntimeOptions["runner"],
      workspace: {} as LeanRuntimeOptions["workspace"],
      operations: { ...input, push: { send: effect } },
      operationActions: input.actions,
      enqueue: effect,
    };
    const runtime = createLeanRuntime(options, createLeanOperationGroup(options));
    try {
      await runtime.reconcile();
      await runtime.reconcile();
      expect(effect).not.toHaveBeenCalled();
      return await state.read(input.projectId);
    } finally {
      runtime.detach();
      adapter.mockRestore();
      gate.mockRestore();
      await rm(home, { recursive: true, force: true });
    }
  }

  const alone = await recordMerge();
  expect(alone).toMatchObject({ runtimeMerges: { [issue]: { head, mergeSha, settled: true } } });
  const seen: Sighting[] = [];
  const watchingPractice = (take: (at: string) => Sighting) => void seen.push(take(at));
  for (const look of [watchingPractice, brokenPractice, stuckPractice, scribblingPractice]) {
    expect(await recordMerge({ look })).toEqual(alone);
  }
  const merges = seen.filter(({ kind }) => kind === "merge");
  expect(merges).toEqual([{ kind: "merge", at, issue, head, carriedOver: false }]);
});

it("only recovers the private plan for its assigned Builder, claim attempt and head", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "private-plan-"));
  try {
    const scope = {
      projectId: "project",
      repository: "owner/repo",
      installation: "host",
      issue: 1,
      branch: "factory/issue-1",
    };
    const at = "2026-11-28T12:00:00.000Z";
    const head = "a".repeat(40);
    const proposal = {
      issue: 1,
      approach: "private findings",
      tests: "unit",
      risks: "none",
      outOfScope: "other",
      files: ["src/one"],
      heavy: false,
    };
    const saved = makePrivatePlan(scope, "builder", "attempt", head, proposal, at);
    await createLeanStateStore(home).mutate(scope.projectId, (data: PlanLedger) => {
      data.runtimeClaims = {
        1: {
          branch: scope.branch,
          status: "held",
          attemptId: saved.attemptId,
          baseSha: head,
          startedAt: at,
          archivesAtClaim: [],
        },
      };
      data.runners.builder = {
        issue: 1,
        agentId: "builder",
        role: "lead",
        account: "builder",
        accountDefinition: "builder",
        providerType: "codex",
        openedAt: at,
        serverId: null,
        attempt: 1,
        closedAt: null,
        closeReason: null,
      };
      data.privatePlans = { 1: saved };
    });
    const recovered: PlanLedger = await createLeanStateStore(home).read(scope.projectId);
    expect(boundPrivatePlan(recovered, scope, head)).toEqual(saved);
    expect(boundPrivatePlan(recovered, scope, "b".repeat(40))).toBeNull();
    expect(boundPrivatePlan({ ...recovered, runners: {} }, scope, head)).toBeNull();
    recovered.runtimeClaims![1].attemptId = "replacement";
    expect(boundPrivatePlan(recovered, scope, head)).toBeNull();
    const machineClaim = { attemptId: saved.attemptId, head };
    expect(boundPrivatePlan(recovered, scope, head, machineClaim)).toEqual(saved);
    expect(
      boundPrivatePlan(recovered, scope, head, { ...machineClaim, attemptId: "new-generation" }),
    ).toBeNull();
    recovered.runtimeClaims![1].attemptId = saved.attemptId;
    expect(boundPrivatePlan(recovered, scope, head, null)).toBeNull();

    // A restart can recover the same runner after an older, public-only plan advanced the
    // branch, while the private-plan authority checks still refuse that historical work.
    const store = createLeanStateStore(home);
    await store.mutate(scope.projectId, (data: PlanLedger) => {
      delete data.privatePlans;
    });
    const before: PlanLedger = await store.read(scope.projectId);
    const runner = before.runners.builder;
    const attached: RunnerRef[] = [];
    const port = {
      async reattach(records: RunnerRef[]) {
        attached.push(...records);
        return { attached: records, gone: [] };
      },
    };
    expect(await reattachPlanBlockedRunners(port, [runner], async () => false)).toMatch(
      /original issue claim is unverified/,
    );
    expect(attached).toEqual([]);
    expect(await reattachPlanBlockedRunners(port, [runner], async () => true)).toMatch(
      /reattached.*Go and publication require a private Builder plan/,
    );
    expect(attached).toEqual([runner]);
    expect(
      await reattachPlanBlockedRunners(
        {
          async reattach(records) {
            return { attached: [], gone: records };
          },
        },
        [runner],
        async () => true,
      ),
    ).toMatch(/original worktree/);
    const after: PlanLedger = await store.read(scope.projectId);
    expect(after).toEqual(before);
    expect(boundPrivatePlan(after, scope, "b".repeat(40))).toBeNull();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("binds rehearsal comments to their issue, purpose and confirmed lease comment across restart", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "lease-comment-"));
  try {
    const repository = "fixture/scratch",
      projectId = "project",
      issue = 7;
    const at = new Date("2026-11-28T12:00:00Z");
    const state = createLeanStateStore(home);
    const held: ClaimState = {
      status: "held",
      branch: "factory/issue-7",
      attemptId: "attempt",
      baseSha: "a".repeat(40),
      startedAt: at.toISOString(),
      archivesAtClaim: [],
    };
    await state.mutate(projectId, (data: PlanLedger) => {
      data.runtimeClaims = { 7: held };
    });
    const calls: string[] = [];
    let allowSameAccount = false;
    let issueUrl = "https://api.github.com/repos/fixture/scratch/issues/7";
    let remoteBody = "";
    const comment = () => ({
      body: remoteBody,
      id: 23,
      node_id: "lease-node",
      issue_url: issueUrl,
      user: { id: 19 },
    });
    const backend = {
      async rest(method: "GET" | "POST" | "DELETE", route: string, payload?: unknown) {
        calls.push(method + " " + route);
        if (method === "GET") return { status: 200, body: comment() };
        if (route === "graphql")
          return {
            status: 200,
            body: { data: { updateIssueComment: { issueComment: { id: "lease-node" } } } },
          };
        return { status: 201, body: { ...comment(), ...(payload as { body: string }) } };
      },
    };
    const start = () =>
      projectGitHub(backend, repository, async () => "review-rehearsal", {
        issue,
        readClaim: async () => held,
        comments: {
          here: "host/project",
          projectId,
          state: createLeanStateStore(home),
          now: () => at,
          leaseTtlMs: 60_000,
          sameAccountAllowed: () => allowSameAccount,
        },
      });
    const lease = { kind: "lease" as const, issue, previous: null, release: false };
    const client = start();
    await expect(client.writeIssueComment!({ ...lease, issue: 8 })).rejects.toThrow(
      /assigned issue/,
    );
    const post = await client.writeIssueComment!(lease);
    expect(post.body).toContain("Factory holds the issue lease.");
    remoteBody = post.body;
    const restored = start();
    const renew = { ...lease, previous: "lease-node" };
    await expect(restored.writeIssueComment!({ ...renew, issue: 8 })).rejects.toThrow(
      /assigned issue/,
    );
    await expect(restored.writeIssueComment!({ ...renew, previous: "unrecorded" })).rejects.toThrow(
      /recorded/,
    );
    await expect(
      restored.rest("POST", "repos/fixture/scratch/issues/7/comments", { body: post.body }),
    ).rejects.toThrow();
    await expect(
      restored.rest("POST", "graphql", {
        query:
          "mutation($id:ID!,$body:String!) { updateIssueComment(input:{id:$id,body:$body}) { issueComment { id } } }",
        variables: { id: "lease-node", body: "other" },
      }),
    ).rejects.toThrow();
    await expect(
      restored.writeIssueComment!({
        kind: "same-account",
        issue,
        reviewer: "unassigned",
        head: "b".repeat(40),
      }),
    ).rejects.toThrow(/review/);
    expect(calls).toEqual(["POST repos/fixture/scratch/issues/7/comments"]);
    await restored.writeIssueComment!(renew);
    issueUrl = "https://api.github.com/repos/fixture/scratch/issues/8";
    await expect(restored.writeIssueComment!(renew)).rejects.toThrow(/original issue/);
    expect(calls).toEqual([
      "POST repos/fixture/scratch/issues/7/comments",
      "GET repos/fixture/scratch/issues/comments/23",
      "POST graphql",
      "GET repos/fixture/scratch/issues/comments/23",
    ]);
    issueUrl = "https://api.github.com/repos/fixture/scratch/issues/7";
    remoteBody = "Edited by the owner";
    await expect(restored.writeIssueComment!(renew)).rejects.toThrow(/original issue/);
    expect(calls.filter((route) => route === "POST graphql")).toHaveLength(1);
    allowSameAccount = true;
    const head = "b".repeat(40),
      reviewer = "assigned";
    await state.mutate(projectId, (data: LaunchLedger) => {
      data.runners[reviewer] = {
        issue,
        role: "reviewer",
        agentId: reviewer,
        providerType: "claude",
        account: "same",
        accountDefinition: "same",
        serverId: null,
        openedAt: at.toISOString(),
        closedAt: null,
        closeReason: null,
        attempt: 1,
        reviewAccountSelection: {
          mode: "same-account",
          issue,
          headSha: head,
          reviewerAgentId: reviewer,
          builderAgentId: "builder",
          builderAccount: "same",
          builderAccountDefinition: "same",
          reviewerAccount: "same",
          reviewerAccountDefinition: "same",
          candidates: [],
          at: at.toISOString(),
          daemonCreated: true,
          clean: true,
          nonChild: true,
          freshSession: true,
        },
      };
    });
    const disclosure = { kind: "same-account" as const, issue, reviewer, head };
    await expect(
      restored.writeIssueComment!({ ...disclosure, head: "c".repeat(40) }),
    ).rejects.toThrow(/review/);
    expect((await restored.writeIssueComment!(disclosure)).body).toMatch(
      /Reviewer used the Builder's account.*\n\n<!-- factory-runtime v1 receipt=[a-f0-9]{64} -->$/s,
    );
    expect(calls.at(-1)).toEqual("POST repos/fixture/scratch/issues/7/comments");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("live lease comments record identity and paused cleanup resolves pre-existing held live leases strictly", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "lean-live-lease-pause-"));
  try {
    const repository = "fixture/mira";
    const projectId = "prj_mira";
    const here = "srv_host/prj_mira";
    const issue = 157;
    const at = new Date("2026-12-02T22:39:42.000Z");
    const expiresAt = "2026-12-02T22:40:42.000Z";
    const issueUrl = `https://api.github.com/repos/${repository}/issues/${issue}`;
    const state = createLeanStateStore(home);
    const receipt = JSON.stringify([repository, here, issue]);
    const held: ClaimState = {
      branch: `factory/issue-${issue}`,
      status: "held",
      baseSha: "a".repeat(40),
      attemptId: "attempt-live-157",
      startedAt: at.toISOString(),
      archivesAtClaim: [],
    };
    const activeBody = [
      "(AI Generated)",
      "",
      `<!-- factory-lease v1 installation=${here} protocol=1 expires=${expiresAt} -->`,
      "Factory holds the issue lease.",
    ].join("\n");

    let actor = { id: 42, login: "aubrey" };
    let listedComments: Array<Record<string, unknown>> = [];
    let commentBody = activeBody;
    let listedCalls = 0;
    const updatedBodies: string[] = [];

    const backend = {
      async rest(method: string, route: string, body?: unknown) {
        if (method === "GET" && route === "user") return { status: 200, body: actor };
        if (method === "GET" && route === `repos/${repository}`)
          return { status: 200, body: { owner: { login: "aubrey", type: "User" } } };
        if (
          method === "GET" &&
          route === `repos/${repository}/contents/.github/delivery-approvers.json`
        )
          return { status: 404, body: {} };
        if (method === "POST" && route === `repos/${repository}/issues/${issue}/comments`) {
          commentBody = (body as { body: string }).body;
          return {
            status: 201,
            body: {
              id: 7001,
              node_id: "IC_live_7001",
              issue_url: issueUrl,
              user: actor,
              body: commentBody,
            },
          };
        }
        if (
          method === "GET" &&
          route === `repos/${repository}/issues/${issue}/comments?per_page=100&page=1`
        ) {
          listedCalls += 1;
          return { status: 200, body: listedComments };
        }
        if (method === "GET" && route === `repos/${repository}/issues/comments/7001`) {
          return {
            status: 200,
            body: {
              id: 7001,
              node_id: "IC_live_7001",
              issue_url: issueUrl,
              user: actor,
              body: commentBody,
            },
          };
        }
        if (method === "POST" && route === "graphql") {
          const vars = (body as { variables: { id: string; body: string } }).variables;
          commentBody = vars.body;
          updatedBodies.push(vars.body);
          return {
            status: 200,
            body: { data: { updateIssueComment: { issueComment: { id: vars.id } } } },
          };
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    };

    const seedHeldLease = async (
      rehearsalLeaseComments?: Record<
        string,
        { id: number; nodeId: string; issueUrl: string; authorId: number } | null
      >,
    ) => {
      await state.mutate(
        projectId,
        (
          ledger: LaunchLedger & {
            runtimeClaims?: Record<string, ClaimState>;
            rehearsalLeaseComments?: Record<
              string,
              { id: number; nodeId: string; issueUrl: string; authorId: number } | null
            >;
          },
        ) => {
          ledger.runtimeClaims = { [issue]: held };
          ledger.leases[issue] = {
            issue,
            branch: held.branch,
            installation: here,
            protocol: 1,
            expiresAt,
            renewedAt: at.toISOString(),
            seenUnchangedSince: at.toISOString(),
            released: false,
          };
          if (rehearsalLeaseComments === undefined) delete ledger.rehearsalLeaseComments;
          else ledger.rehearsalLeaseComments = rehearsalLeaseComments;
        },
      );
    };

    // 1. New live lease creation records its comment identity immediately so pause releases without listing.
    await seedHeldLease();
    const liveClient = projectGitHub(backend, repository, async () => "live", {
      issue,
      readClaim: async () => held,
      comments: {
        here,
        projectId,
        state,
        now: () => at,
        leaseTtlMs: 60_000,
        sameAccountAllowed: () => false,
      },
    });
    const created = await liveClient.writeIssueComment!({
      kind: "lease",
      issue,
      previous: null,
      release: false,
    });
    expect(created.body).toBe(activeBody);
    await releasePausedLease(backend, {
      issue,
      projectId,
      repository,
      here,
      state,
      now: new Date("2026-12-02T23:59:07.000Z"),
      operatorRetry: false,
      requirePaused: async () => {},
    });
    expect(listedCalls).toBe(0);
    expect((await state.read(projectId)).leases[issue].released).toBe(true);
    expect(updatedBodies.at(-1)).toContain("Factory released the issue lease.");

    // 2. Rehearsal sentinel null stays fail-closed and is never overwritten by fallback lookup.
    commentBody = activeBody;
    listedComments = [
      { id: 7001, node_id: "IC_live_7001", issue_url: issueUrl, user: actor, body: activeBody },
    ];
    await seedHeldLease({ [receipt]: null });
    await expect(
      releasePausedLease(backend, {
        issue,
        projectId,
        repository,
        here,
        state,
        now: new Date("2026-12-02T23:59:08.000Z"),
        operatorRetry: false,
        requirePaused: async () => {},
      }),
    ).rejects.toThrow(/recorded claim and exact lease comment/);

    // 3. Pre-existing held live lease (no local mapping): refuse untrusted author, wrong issue_url, wrong body, and ambiguity.
    await seedHeldLease(undefined);
    actor = { id: 99, login: "stranger" };
    await expect(
      releasePausedLease(backend, {
        issue,
        projectId,
        repository,
        here,
        state,
        now: new Date("2026-12-02T23:59:08.000Z"),
        operatorRetry: false,
        requirePaused: async () => {},
      }),
    ).rejects.toThrow(/authenticated lease author/);
    actor = { id: 42, login: "aubrey" };

    // Wrong issue_url fails closed.
    listedComments = [
      {
        id: 7001,
        node_id: "IC_live_7001",
        issue_url: `https://api.github.com/repos/${repository}/issues/999`,
        user: actor,
        body: activeBody,
      },
    ];
    await expect(
      releasePausedLease(backend, {
        issue,
        projectId,
        repository,
        here,
        state,
        now: new Date("2026-12-02T23:59:08.000Z"),
        operatorRetry: false,
        requirePaused: async () => {},
      }),
    ).rejects.toThrow(/uniquely identify/);

    // Ambiguity (two lease comments for this installation by the actor) fails closed.
    listedComments = [
      { id: 7001, node_id: "IC_live_7001", issue_url: issueUrl, user: actor, body: activeBody },
      {
        id: 7002,
        node_id: "IC_live_7002",
        issue_url: issueUrl,
        user: actor,
        body: [
          "(AI Generated)",
          "",
          `<!-- factory-lease v1 installation=${here} protocol=1 expires=2026-12-02T21:00:00.000Z released=2026-12-02T21:00:00.000Z -->`,
          "Factory released the issue lease.",
        ].join("\n"),
      },
    ];
    await expect(
      releasePausedLease(backend, {
        issue,
        projectId,
        repository,
        here,
        state,
        now: new Date("2026-12-02T23:59:08.000Z"),
        operatorRetry: false,
        requirePaused: async () => {},
      }),
    ).rejects.toThrow(/uniquely identify/);

    // Unique exact match by trusted actor resolves, persists mapping, updates GitHub, and releases lease.
    listedComments = [
      { id: 7001, node_id: "IC_live_7001", issue_url: issueUrl, user: actor, body: activeBody },
    ];
    await releasePausedLease(backend, {
      issue,
      projectId,
      repository,
      here,
      state,
      now: new Date("2026-12-02T23:59:09.000Z"),
      operatorRetry: false,
      requirePaused: async () => {},
    });
    const after = (await state.read(projectId)) as LaunchLedger & {
      rehearsalLeaseComments?: Record<string, { id: number; nodeId: string } | null>;
    };
    expect(after.leases[issue].released).toBe(true);
    expect(after.rehearsalLeaseComments?.[receipt]).toMatchObject({
      id: 7001,
      nodeId: "IC_live_7001",
    });
    expect(commentBody).toContain("released=2026-12-02T23:59:09.000Z");

    // 4. Delayed live POST response from an older claim attempt must not overwrite a newer attempt's receipt.
    await seedHeldLease(undefined);
    let markPostDispatched!: () => void;
    const postDispatched = new Promise<void>((resolve) => {
      markPostDispatched = resolve;
    });
    let releaseDeferredPost!: () => void;
    const deferredPost = new Promise<void>((resolve) => {
      releaseDeferredPost = resolve;
    });
    const delayedBackend = {
      async rest(method: string, route: string, body?: unknown) {
        if (method === "POST" && route === `repos/${repository}/issues/${issue}/comments`) {
          markPostDispatched();
          await deferredPost;
          return {
            status: 201,
            body: {
              id: 7001,
              node_id: "IC_stale_7001",
              issue_url: issueUrl,
              user: actor,
              body: (body as { body: string }).body,
            },
          };
        }
        return backend.rest(method, route, body);
      },
    };
    const delayedClient = projectGitHub(delayedBackend, repository, async () => "live", {
      issue,
      readClaim: async () => held,
      comments: {
        here,
        projectId,
        state,
        now: () => at,
        leaseTtlMs: 60_000,
        sameAccountAllowed: () => false,
      },
    });
    const pendingCreate = delayedClient.writeIssueComment!({
      kind: "lease",
      issue,
      previous: null,
      release: false,
    });
    await postDispatched;
    await state.mutate(
      projectId,
      (
        ledger: LaunchLedger & {
          runtimeClaims?: Record<string, ClaimState>;
          rehearsalLeaseComments?: Record<
            string,
            { id: number; nodeId: string; issueUrl: string; authorId: number } | null
          >;
        },
      ) => {
        ledger.runtimeClaims = {
          [issue]: { ...held, attemptId: "attempt-live-157-newer" },
        };
        ledger.rehearsalLeaseComments = {
          [receipt]: {
            id: 7099,
            nodeId: "IC_newer_7099",
            issueUrl,
            authorId: actor.id,
          },
        };
      },
    );
    releaseDeferredPost();
    await pendingCreate;
    const preserved = (await state.read(projectId)) as LaunchLedger & {
      rehearsalLeaseComments?: Record<string, { id: number; nodeId: string } | null>;
    };
    expect(preserved.rehearsalLeaseComments?.[receipt]).toMatchObject({
      id: 7099,
      nodeId: "IC_newer_7099",
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("only lets the verified Host owner change this project's runner capacity", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "lean-owner-capacity-"));
  try {
    const fixture = operationalFixture(home, () => new Date());
    const runtime = fixture.open().runtime;
    const handlers = createLeanHandlers(
      (id) => (id === "fixture" ? runtime : null),
      () => new Date(),
      {
        ownerIngressReady: async () => true,
      },
    );
    const method = "factory.lean.local.set";
    const input = { projectId: "fixture", runners: 2 };
    await expect(
      handlers.invokeSocket(method, input, {
        principalId: "owner",
        credential: "password",
      }),
    ).rejects.toThrow();
    await expect(handlers.invokeOwner(method, input, async () => false)).rejects.toThrow();
    await expect(
      handlers.invokeOwner(method, { ...input, projectId: "elsewhere" }, async () => true),
    ).rejects.toThrow();
    expect((await fixture.state.read("fixture")).local.runners).toBe(1);
    await expect(handlers.invokeOwner(method, input, async () => true)).resolves.toMatchObject({
      runners: 2,
    });
    expect((await createLeanStateStore(home).read("fixture")).local).toEqual({
      runners: 2,
      heavyQueueLimit: 0,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
