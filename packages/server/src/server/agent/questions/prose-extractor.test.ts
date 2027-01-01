import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentQuestion, QuestionMutation } from "@getpaseo/protocol/agent-questions";
import { z } from "zod";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { AgentManager } from "../agent-manager.js";
import * as responseLoop from "../agent-response-loop.js";
import { ProviderQuotaExhaustedError } from "../quota-error.js";
import { AgentStorage } from "../agent-storage.js";
import type {
  AgentClient,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent-sdk-types.js";
import type { ProjectedTimelineRow } from "../timeline-projection.js";
import {
  AUTO_EXTRACT_ASKED_BY,
  ProseQuestionExtractor,
  buildProseQuestionExtractionPrompt,
  createProseQuestionExtractor,
  evaluateProseQuestionStageA,
  extractCompletedTurnForProseCheck,
  hasNewTurnTriggerAfterSeq,
  normalizeExtractedQuestionToAskMutation,
  stripNonProseForQuestionScan,
  type OpenQuestionSummary,
  type ProseQuestionExtraction,
  type ProseQuestionTurnInput,
} from "./prose-extractor.js";
import { DAEMON_ASKED_BY_PREFIX } from "./model.js";

function makeTurnInput(overrides: Partial<ProseQuestionTurnInput> = {}): ProseQuestionTurnInput {
  return {
    agentId: "agent-1",
    cwd: "/workspace/project",
    turnEpoch: "epoch-1",
    turnKey: "epoch-1:turn-1:5",
    turnEndSeq: 5,
    internal: false,
    isChildWorkerWithoutOwnerMessage: false,
    triggerUserMessage: "Please prepare the release plan.",
    assistantReply: "Ready to ship the unified release. Should I proceed now?",
    calledUpdateQuestionsAskInTurn: false,
    openQuestions: [],
    ...overrides,
  };
}

function makeTimelineRow(seq: number, item: ProjectedTimelineRow["item"]): ProjectedTimelineRow {
  return {
    seq,
    seqStart: seq,
    seqEnd: seq,
    timestamp: "2026-12-15T10:00:00.000Z",
    item,
  };
}

describe("Prose question Stage A deterministic pre-filter", () => {
  it("keeps the notification and final question after large blank runs", () => {
    // A synchronous scan can block Vitest's own timeout. Bound it in another process.
    const extractor = new URL("./prose-extractor.ts", import.meta.url).href;
    execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
          import assert from "node:assert/strict";
          import { buildAgentAttentionNotificationPayload } from "@getpaseo/protocol/agent-attention-notification";
          import { stripNonProseForQuestionScan } from ${JSON.stringify(extractor)};
          const blank = "\\n ".repeat(131072);
          const reply = ("Retry." + blank).repeat(3) + "Continue?";
          const target = { serverId: "server", workspaceId: "workspace", agentId: "agent" };
          const finished = buildAgentAttentionNotificationPayload({ ...target, reason: "finished", assistantMessage: reply });
          assert.equal(finished.body, "Retry. Retry. Retry. Continue?");
          const approval = buildAgentAttentionNotificationPayload({
            ...target, reason: "permission", permissionRequest: { title: "Run" + blank + "command?" }
          });
          assert.equal(approval.body, "Run command?");
          assert.ok(stripNonProseForQuestionScan(reply).endsWith("Continue?"));
          const incomplete = "[reference](" + "a".repeat(4000);
          assert.equal(stripNonProseForQuestionScan(incomplete), incomplete);
        `,
      ],
      { timeout: 15000 },
    );
  }, 20000);

  it("strips fenced code blocks, inline code, markdown link URLs, bare URLs, and blockquotes", () => {
    const cleaned = stripNonProseForQuestionScan(
      [
        "```ts",
        "const query = '?shouldNotMatch';",
        "```",
        "~~~sh",
        "echo 'still?code'",
        "~~~",
        "Inline `foo?bar` stays hidden.",
        "See [docs](https://example.com/docs?tab=overview&ref=1) for details.",
        "Direct link https://example.com/path?x=1&y=2 works too.",
        "> Quoted text: Should this trigger?",
        "Everything is ready.",
      ].join("\n"),
    );
    expect(cleaned).not.toContain("?");
    expect(cleaned).toContain("See docs for details.");
    expect(cleaned).toContain("Everything is ready.");
  });

  it("scans only the tail (~1,200 chars) so mid-body rhetorical ? headings never trigger", () => {
    const midBodyHeading = "## Why did this happen?\n\nWe traced the issue to stale state.\n\n";
    const filler = "All verification checks passed cleanly across every package. ".repeat(30);
    expect(filler.length).toBeGreaterThan(1200);
    const result = evaluateProseQuestionStageA(
      makeTurnInput({
        assistantReply: `${midBodyHeading}${filler}`,
      }),
    );
    expect(result).toEqual({ shouldExtract: false, reason: "no_tail_signal" });

    const tailHit = evaluateProseQuestionStageA(
      makeTurnInput({
        assistantReply: `${filler}Should I merge this branch now?`,
      }),
    );
    expect(tailHit).toMatchObject({ shouldExtract: true, trigger: "question_mark" });
  });

  it("triggers on implicit go-ahead and choice phrases without a question mark", () => {
    const phrases = [
      "Everything is wired up. Say 'ship it' and I'll build it.",
      "Say go when you want me to kick off the deploy.",
      "Say the word and I will run the migration.",
      "Tell me if you prefer option A or option B.",
      "I'll use the amber badge unless you'd prefer a different one.",
      "Waiting for your go-ahead before opening the PR.",
      "Let's confirm the rollout order before touching main.",
      "Want me to archive the old worktree.",
      "Should I delete the stale snapshot.",
      "Would you like the compact or expanded layout.",
      "Confirm whether we keep the fallback path.",
    ];
    for (const reply of phrases) {
      expect(
        evaluateProseQuestionStageA(makeTurnInput({ assistantReply: reply })),
        reply,
      ).toMatchObject({ shouldExtract: true, trigger: "decision_phrase" });
    }
  });

  it("skips explicit reminders pointing to an already-open card only when open questions exist", () => {
    const openQuestions: OpenQuestionSummary[] = [
      { id: "q-1", question: "Ship together?", recommendedDefault: "Yes" },
    ];
    const reminders = [
      "Click Question 6 in Open questions when ready.",
      "I posted it in Open questions — ready whenever you are?",
      "Please answer in the Open questions card when you have a moment.",
    ];
    for (const reply of reminders) {
      expect(
        evaluateProseQuestionStageA(makeTurnInput({ assistantReply: reply, openQuestions })),
        reply,
      ).toEqual({ shouldExtract: false, reason: "open_card_reminder" });
    }
    expect(
      evaluateProseQuestionStageA(
        makeTurnInput({
          assistantReply: "I posted it in Open questions — ready whenever you are?",
          openQuestions: [],
        }),
      ),
    ).toMatchObject({ shouldExtract: true, trigger: "question_mark" });
  });

  it("skips internal agents, pure child workers, non-owner envelopes, and turns that already asked", () => {
    expect(evaluateProseQuestionStageA(makeTurnInput({ internal: true }))).toEqual({
      shouldExtract: false,
      reason: "internal_agent",
    });
    expect(
      evaluateProseQuestionStageA(makeTurnInput({ isChildWorkerWithoutOwnerMessage: true })),
    ).toEqual({
      shouldExtract: false,
      reason: "child_worker",
    });
    expect(
      evaluateProseQuestionStageA(makeTurnInput({ calledUpdateQuestionsAskInTurn: true })),
    ).toEqual({
      shouldExtract: false,
      reason: "already_asked_in_turn",
    });
    expect(
      evaluateProseQuestionStageA(
        makeTurnInput({
          triggerUserMessage: '<paseo-system version="1">Continue lane 2</paseo-system>',
        }),
      ),
    ).toEqual({
      shouldExtract: false,
      reason: "non_owner_envelope",
    });
    expect(
      evaluateProseQuestionStageA(
        makeTurnInput({
          triggerUserMessage: "<task-notification>Worker finished</task-notification>",
        }),
      ),
    ).toEqual({
      shouldExtract: false,
      reason: "non_owner_envelope",
    });
    expect(evaluateProseQuestionStageA(makeTurnInput({ triggerUserOrigin: "agent" }))).toEqual({
      shouldExtract: false,
      reason: "non_owner_envelope",
    });
  });

  it("extracts the latest turn slice and detects update_questions ask vs withdraw", () => {
    const withAsk = extractCompletedTurnForProseCheck([
      makeTimelineRow(1, { type: "user_message", text: "First prompt" }),
      makeTimelineRow(2, { type: "assistant_message", text: "Done." }),
      makeTimelineRow(3, { type: "user_message", text: "Second prompt" }),
      makeTimelineRow(4, {
        type: "tool_call",
        callId: "c-1",
        name: "paseo.update_questions",
        status: "completed",
        error: null,
        detail: {
          type: "unknown",
          input: { mutation: { operation: "ask", question: "Proceed?" } },
          output: null,
        },
      }),
      makeTimelineRow(5, { type: "assistant_message", text: "Posted question. Ready?" }),
    ]);
    expect(withAsk.triggerUserMessage).toBe("Second prompt");
    expect(withAsk.calledUpdateQuestionsAskInTurn).toBe(true);
    expect(withAsk.turnEndSeq).toBe(5);

    const withWithdrawOnly = extractCompletedTurnForProseCheck([
      makeTimelineRow(1, { type: "user_message", text: "Update plan" }),
      makeTimelineRow(2, {
        type: "tool_call",
        callId: "c-2",
        name: "paseo.update_questions",
        status: "completed",
        error: null,
        detail: {
          type: "unknown",
          input: {
            mutation: { operation: "withdraw", id: "11111111-1111-4111-8111-111111111111" },
          },
          output: null,
        },
      }),
      makeTimelineRow(3, { type: "assistant_message", text: "Should we use approach B instead?" }),
    ]);
    expect(withWithdrawOnly.calledUpdateQuestionsAskInTurn).toBe(false);
  });

  it("treats projected agent_message, heartbeat, and synthetic task_notification triggers as non-owner turn boundaries", () => {
    const projectedTriggers: Array<{ name: string; item: ProjectedTimelineRow["item"] }> = [
      {
        name: "agent_message",
        item: {
          type: "tool_call",
          callId: "paseo-system:msg-1",
          name: "agent_message",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
          agentMessage: {
            sourceAgentId: "worker-1",
            sourceAgentTitle: "Worker 1",
            body: "Done with review.",
          },
        },
      },
      {
        name: "heartbeat",
        item: {
          type: "tool_call",
          callId: "paseo-system:hb-1",
          name: "heartbeat",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
      },
      {
        name: "synthetic task_notification",
        item: {
          type: "tool_call",
          callId: "claude-task-notification:tn-1",
          name: "task_notification",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
          metadata: { synthetic: true, source: "claude_task_notification" },
        },
      },
    ];

    for (const { name, item } of projectedTriggers) {
      // Following an earlier owner user_message, the projected trigger starts a fresh non-owner turn.
      const mixedRows = [
        makeTimelineRow(1, { type: "user_message", text: "Owner turn 1" }),
        makeTimelineRow(2, { type: "assistant_message", text: "Earlier reply?" }),
        makeTimelineRow(3, item),
        makeTimelineRow(4, {
          type: "assistant_message",
          text: "Worker follow-up. Should I proceed?",
        }),
      ];
      const mixedTurn = extractCompletedTurnForProseCheck(mixedRows, [], "epoch-1");
      expect(mixedTurn.triggerUserOrigin, name).toBe("agent");
      expect(mixedTurn.assistantReply, name).toBe("Worker follow-up. Should I proceed?");
      expect(mixedTurn.turnStartSeq, name).toBe(3);
      expect(
        evaluateProseQuestionStageA(
          makeTurnInput({
            triggerUserMessage: mixedTurn.triggerUserMessage,
            triggerUserOrigin: mixedTurn.triggerUserOrigin,
            assistantReply: mixedTurn.assistantReply,
          }),
        ),
        name,
      ).toEqual({ shouldExtract: false, reason: "non_owner_envelope" });

      // Standalone (e.g. scheduled/heartbeat top-level thread with no user_message).
      const standaloneRows = [
        makeTimelineRow(1, item),
        makeTimelineRow(2, { type: "assistant_message", text: "Heartbeat status. Need anything?" }),
      ];
      const standaloneTurn = extractCompletedTurnForProseCheck(standaloneRows, [], "epoch-1");
      expect(standaloneTurn.triggerUserOrigin, name).toBe("agent");
      expect(
        evaluateProseQuestionStageA(
          makeTurnInput({
            triggerUserMessage: standaloneTurn.triggerUserMessage,
            triggerUserOrigin: standaloneTurn.triggerUserOrigin,
            assistantReply: standaloneTurn.assistantReply,
          }),
        ),
        name,
      ).toEqual({ shouldExtract: false, reason: "non_owner_envelope" });

      // Superseding stale-turn check detects any projected trigger after turnEndSeq.
      expect(hasNewTurnTriggerAfterSeq([makeTimelineRow(6, item)], 5), name).toBe(true);
    }
  });

  it("isolates persisted askedSeq checks to the current timeline epoch", () => {
    const rows = [
      makeTimelineRow(3, { type: "user_message", text: "New epoch prompt" }),
      makeTimelineRow(4, { type: "assistant_message", text: "Should I continue?" }),
    ];
    const priorEpochQuestion = {
      status: "open" as const,
      askedEpoch: "epoch-0",
      askedSeq: 120,
    };
    const currentEpochQuestion = {
      status: "open" as const,
      askedEpoch: "epoch-1",
      askedSeq: 4,
    };

    expect(
      extractCompletedTurnForProseCheck(rows, [priorEpochQuestion], "epoch-1")
        .calledUpdateQuestionsAskInTurn,
    ).toBe(false);
    expect(
      extractCompletedTurnForProseCheck(rows, [currentEpochQuestion], "epoch-1")
        .calledUpdateQuestionsAskInTurn,
    ).toBe(true);
  });
});

describe("Prose question Stage B extraction and filing", () => {
  it("passes reply and currently open questions to Stage B, files non-duplicate cards tagged auto-extract, and skips duplicates", async () => {
    const openQuestions: OpenQuestionSummary[] = [
      { id: "q-existing", question: "Keep existing sidebar layout?", recommendedDefault: "Yes" },
    ];
    const prompts: string[] = [];
    const filed: Array<{
      agentId: string;
      mutation: Extract<QuestionMutation, { operation: "ask" }>;
      askedBy: string;
    }> = [];

    const extractor = new ProseQuestionExtractor({
      resolveProviders: async () => [{ provider: "claude", model: "claude-haiku-4-5" }],
      runStructuredExtraction: async ({ prompt }): Promise<ProseQuestionExtraction> => {
        prompts.push(prompt);
        return {
          asksOwnerDecision: true,
          questions: [
            {
              question: "Keep existing sidebar layout?",
              why: "Duplicate of an already-open card.",
              recommendedDefault: "Yes",
              input: { kind: "confirm" },
              recommendedOptionIds: ["yes"],
            },
            {
              question: "Deploy all three fixes in one unified release?",
              why: "All lanes are ready for unified rollout.",
              recommendedDefault: "Yes, ship together",
              input: { kind: "confirm", yesLabel: "Ship together", noLabel: "Hold" },
              recommendedOptionIds: ["yes"],
            },
          ],
        };
      },
      readOpenQuestions: async () => openQuestions,
      fileQuestion: async (agentId, mutation, askedBy) => {
        filed.push({ agentId, mutation, askedBy });
      },
    });

    const outcome = await extractor.inspectTurn(
      makeTurnInput({
        assistantReply: "All three lanes passed review. Should I deploy them together now?",
        openQuestions,
      }),
    );

    expect(outcome).toEqual({ status: "filed", filedCount: 1 });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Keep existing sidebar layout?");
    expect(prompts[0]).toContain("Should I deploy them together now?");
    expect(filed).toHaveLength(1);
    expect(filed[0]!.askedBy).toBe(AUTO_EXTRACT_ASKED_BY);
    expect(filed[0]!.askedBy.startsWith(DAEMON_ASKED_BY_PREFIX)).toBe(false);
    expect(filed[0]!.mutation).toEqual({
      operation: "ask",
      question: "Deploy all three fixes in one unified release?",
      why: "All lanes are ready for unified rollout.",
      recommendedDefault: "Yes, ship together",
      input: { kind: "confirm", yesLabel: "Ship together", noLabel: "Hold" },
      recommendedOptionIds: ["yes"],
    });
  });

  it("fails open on timeout, provider failure, or unavailable fast model", async () => {
    const warnings: unknown[] = [];
    const logger = {
      info: () => {},
      warn: (obj: object) => warnings.push(obj),
    };

    const timedOut = new ProseQuestionExtractor({
      resolveProviders: async () => [{ provider: "claude", model: "claude-haiku-4-5" }],
      runStructuredExtraction: () =>
        new Promise<ProseQuestionExtraction>(() => {
          // Intentionally unresolved to exercise timeout fail-open.
        }),
      readOpenQuestions: async () => [],
      fileQuestion: async () => {
        throw new Error("should not file on timeout");
      },
      timeoutMs: 20,
      logger,
    });
    expect(await timedOut.inspectTurn(makeTurnInput())).toEqual({
      status: "failed_open",
      filedCount: 0,
    });
    expect(warnings).toHaveLength(1);

    const noProvider = new ProseQuestionExtractor({
      resolveProviders: async () => [],
      runStructuredExtraction: async () => {
        throw new Error("should not call provider when none available");
      },
      readOpenQuestions: async () => [],
      fileQuestion: async () => {},
    });
    expect(await noProvider.inspectTurn(makeTurnInput())).toEqual({
      status: "skipped_no_provider",
      filedCount: 0,
    });
  });

  it("skips filing stale cards when the owner already sent a follow-up message", async () => {
    let filed = 0;
    const extractor = new ProseQuestionExtractor({
      resolveProviders: async () => [{ provider: "claude", model: "claude-haiku-4-5" }],
      runStructuredExtraction: async () => ({
        asksOwnerDecision: true,
        questions: [
          {
            question: "Should I proceed?",
            why: "Needs approval.",
            recommendedDefault: "Yes",
            input: { kind: "confirm" },
            recommendedOptionIds: ["yes"],
          },
        ],
      }),
      readOpenQuestions: async () => [],
      fileQuestion: async () => {
        filed += 1;
      },
      isTurnStillLatest: () => false,
    });
    expect(await extractor.inspectTurn(makeTurnInput())).toEqual({
      status: "skipped_stale_turn",
      filedCount: 0,
    });
    expect(filed).toBe(0);
  });

  it("normalizes choice and multi options cleanly and strips needsNote from multi", () => {
    const choice = normalizeExtractedQuestionToAskMutation({
      question: "Pick a color?",
      why: "Determines badge accent.",
      recommendedDefault: "Amber",
      input: {
        kind: "choice",
        options: [
          { id: "amber", label: "Amber" },
          { id: "slate", label: "Slate" },
        ],
      },
    });
    expect(choice).toMatchObject({
      operation: "ask",
      recommendedOptionIds: ["amber"],
    });

    const multi = normalizeExtractedQuestionToAskMutation({
      question: "Which lanes to run?",
      why: "Select targets.",
      recommendedDefault: "Lane 1",
      input: {
        kind: "multi",
        options: [
          { id: "l1", label: "Lane 1", needsNote: true },
          { id: "l2", label: "Lane 2" },
        ],
      },
    });
    expect(multi).toMatchObject({
      operation: "ask",
      recommendedOptionIds: ["l1"],
      input: {
        kind: "multi",
        options: [
          { id: "l1", label: "Lane 1" },
          { id: "l2", label: "Lane 2" },
        ],
      },
    });
  });

  it("prompt explicitly instructs Stage B to reject casual check-ins and duplicates", () => {
    const prompt = buildProseQuestionExtractionPrompt("Does that clarify?", []);
    expect(prompt).toContain("Does that clarify?");
    expect(prompt).toContain("Let me know if that opens cleanly");
    expect(prompt).toContain("currently open questions");
  });

  it("wires into AgentManager turn_completed without waking the main agent and lets the agent update/withdraw auto-extracted cards", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prose-extract-manager-"));
    const logger = createTestLogger();
    const storage = new AgentStorage(join(dir, "agents"), logger);
    await storage.initialize();

    let sendCount = 0;
    let subscriber: ((event: AgentStreamEvent) => void) | null = null;
    let resolveDone!: () => void;
    const extractionDone = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const fakeSession: AgentSession = {
      provider: "claude",
      cwd: dir,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: false,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: false,
      },
      async run() {
        sendCount += 1;
        return { sessionId: "s-1", finalText: "", timeline: [] };
      },
      stream() {
        sendCount += 1;
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ done: true as const, value: undefined }),
          }),
        };
      },
      subscribe(listener) {
        subscriber = listener;
        return () => {
          subscriber = null;
        };
      },
      streamHistory() {
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ done: true as const, value: undefined }),
          }),
        };
      },
      async getRuntimeInfo() {
        return { provider: "claude", sessionId: "s-1", model: "claude-opus" };
      },
      async getAvailableModes() {
        return [];
      },
      async getCurrentMode() {
        return null;
      },
      async setMode() {},
      getPendingPermissions() {
        return [];
      },
      async respondToPermission() {},
      async interrupt() {},
      async close() {},
      describePersistence() {
        return null;
      },
    };

    const fakeClient: AgentClient = {
      provider: "claude",
      capabilities: fakeSession.capabilities,
      async isAvailable() {
        return true;
      },
      async createSession(_config: AgentSessionConfig) {
        return fakeSession;
      },
      async resumeSession() {
        return fakeSession;
      },
      async listModels() {
        return [];
      },
      async fetchCatalog() {
        return {
          provider: "claude",
          models: [],
          modes: [],
          commands: [],
          fetchedAt: new Date().toISOString(),
        };
      },
    };

    let manager!: AgentManager;
    const extractor = new ProseQuestionExtractor({
      resolveProviders: async () => [{ provider: "claude", model: "claude-haiku-4-5" }],
      runStructuredExtraction: async () => ({
        asksOwnerDecision: true,
        questions: [
          {
            question: "Should I ship the unified release?",
            why: "Both lanes passed validation.",
            recommendedDefault: "Yes",
            input: { kind: "confirm" },
            recommendedOptionIds: ["yes"],
          },
        ],
      }),
      readOpenQuestions: async (agentId) =>
        (await manager.readQuestions(agentId))
          .filter((question) => question.status === "open")
          .map(({ id, question, recommendedDefault }) => ({ id, question, recommendedDefault })),
      fileQuestion: async (agentId, mutation, askedBy) => {
        await manager.mutateQuestions(agentId, mutation, { askedBy });
        resolveDone();
      },
    });

    manager = new AgentManager({
      clients: { claude: fakeClient },
      providerDefinitions: { claude: { enabled: true } },
      registry: storage,
      proseQuestionExtractor: extractor,
      logger,
    });

    try {
      const agent = await manager.createAgent({ provider: "claude", cwd: dir }, undefined, {
        workspaceId: undefined,
      });
      await manager.appendTimelineItem(agent.id, {
        type: "user_message",
        text: "Check if everything is ready.",
      });
      await manager.appendTimelineItem(agent.id, {
        type: "assistant_message",
        text: "Both lanes passed validation. Should I ship the unified release?",
      });
      expect(subscriber).not.toBeNull();
      subscriber!({ type: "turn_completed", provider: "claude", turnId: "t-1" });
      await extractionDone;

      const questions: AgentQuestion[] = await manager.readQuestions(agent.id);
      expect(questions).toHaveLength(1);
      expect(questions[0]).toMatchObject({
        question: "Should I ship the unified release?",
        askedBy: "auto-extract",
        status: "open",
        recommendedOptionIds: ["yes"],
      });
      // Main agent was never woken or sent a message.
      expect(sendCount).toBe(0);

      // Because askedBy is "auto-extract" (not "daemon:"), the agent can still update and withdraw it.
      const updated = await manager.mutateQuestions(agent.id, {
        operation: "update",
        id: questions[0]!.id,
        why: "Updated context after checks.",
      });
      expect(updated[0]?.why).toBe("Updated context after checks.");

      const withdrawn = await manager.mutateQuestions(agent.id, {
        operation: "withdraw",
        id: questions[0]!.id,
      });
      expect(withdrawn[0]?.status).toBe("withdrawn");

      // Epoch and liveness checks fail closed when closed, superseded, or asked in the same epoch.
      const timeline = manager.fetchTimeline(agent.id);
      const currentEpoch = timeline.epoch;
      const latestSeq = timeline.endSeq ?? 0;
      expect(manager.isProseTurnStillLatest(agent.id, currentEpoch, latestSeq)).toBe(true);
      expect(manager.isProseTurnStillLatest(agent.id, "different-epoch", latestSeq)).toBe(false);

      await manager.mutateQuestions(agent.id, {
        operation: "ask",
        question: "Manual card filed after turn?",
        why: "Owner decision.",
        recommendedDefault: "Yes",
      });
      // A newer non-withdrawn question in the same epoch invalidates an earlier turnEndSeq.
      expect(manager.isProseTurnStillLatest(agent.id, currentEpoch, latestSeq - 1)).toBe(false);

      await manager.closeAgent(agent.id);
      expect(manager.isProseTurnStillLatest(agent.id, currentEpoch, latestSeq)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-checks turn freshness after awaiting readOpenQuestions and keeps cross-epoch turnKeys distinct", async () => {
    let stillLatest = true;
    let filed = 0;
    const extractor = new ProseQuestionExtractor({
      resolveProviders: async () => [{ provider: "claude", model: "claude-haiku-4-5" }],
      runStructuredExtraction: async () => ({
        asksOwnerDecision: true,
        questions: [
          {
            question: "Proceed with rollout?",
            why: "Needs sign-off.",
            recommendedDefault: "Yes",
            input: { kind: "confirm" },
            recommendedOptionIds: ["yes"],
          },
        ],
      }),
      readOpenQuestions: async () => {
        stillLatest = false;
        return [];
      },
      fileQuestion: async () => {
        filed += 1;
      },
      isTurnStillLatest: () => stillLatest,
    });

    expect(
      await extractor.inspectTurn(
        makeTurnInput({ turnEpoch: "epoch-1", turnKey: "epoch-1:turn:5" }),
      ),
    ).toEqual({
      status: "skipped_stale_turn",
      filedCount: 0,
    });
    expect(filed).toBe(0);

    // A new epoch ending at the same sequence number must not collide in processedTurns.
    stillLatest = true;
    const secondExtractor = new ProseQuestionExtractor({
      resolveProviders: async () => [{ provider: "claude", model: "claude-haiku-4-5" }],
      runStructuredExtraction: async () => ({
        asksOwnerDecision: true,
        questions: [
          {
            question: "Proceed in epoch 2?",
            why: "Needs sign-off.",
            recommendedDefault: "Yes",
            input: { kind: "confirm" },
            recommendedOptionIds: ["yes"],
          },
        ],
      }),
      readOpenQuestions: async () => [],
      fileQuestion: async () => {
        filed += 1;
      },
      isTurnStillLatest: () => true,
    });
    expect(
      await secondExtractor.inspectTurn(
        makeTurnInput({ turnEpoch: "epoch-1", turnKey: "epoch-1:turn:5", turnEndSeq: 5 }),
      ),
    ).toEqual({ status: "filed", filedCount: 1 });
    expect(
      await secondExtractor.inspectTurn(
        makeTurnInput({ turnEpoch: "epoch-2", turnKey: "epoch-2:turn:5", turnEndSeq: 5 }),
      ),
    ).toEqual({ status: "filed", filedCount: 1 });
    expect(filed).toBe(2);
  });

  it("aborts Stage B timeout signal and halts subsequent fallback providers", async () => {
    const controller = new AbortController();
    const attemptedProviders: string[] = [];
    const managerStub = {
      isProviderEnabled: () => true,
      getProviderAvailability: async () => ({ available: true }),
    } as unknown as AgentManager;

    await expect(
      responseLoop.generateStructuredAgentResponseWithFallback({
        manager: managerStub,
        providers: [
          { provider: "claude", model: "claude-haiku-4-5" },
          { provider: "codex", model: "gpt-5-mini" },
        ],
        prompt: "Extract",
        schema: z.object({ ok: z.boolean() }),
        schemaName: "Test",
        signal: controller.signal,
        runner: async (options) => {
          attemptedProviders.push(options.agentConfig.provider);
          controller.abort();
          throw new Error("timed out");
        },
      }),
    ).rejects.toThrow();

    expect(attemptedProviders).toEqual(["claude"]);

    let capturedSignal: AbortSignal | undefined;
    const extractor = new ProseQuestionExtractor({
      resolveProviders: async () => [{ provider: "claude", model: "claude-haiku-4-5" }],
      runStructuredExtraction: ({ signal }) => {
        capturedSignal = signal;
        return new Promise<ProseQuestionExtraction>(() => {
          // Intentionally unresolved to verify timeout aborts signal.
        });
      },
      readOpenQuestions: async () => [],
      fileQuestion: async () => {},
      timeoutMs: 20,
    });
    expect(await extractor.inspectTurn(makeTurnInput())).toEqual({
      status: "failed_open",
      filedCount: 0,
    });
    expect(capturedSignal?.aborted).toBe(true);
  });
});

describe("Prose question safety limits", () => {
  it("never guesses a recommended option from ambiguous text and files a text card instead", () => {
    const base = { question: "Ship it?", why: "Release waits.", recommendedDefault: "Not yet" };
    for (const item of [
      { ...base, input: { kind: "confirm" as const } },
      { ...base, recommendedDefault: "لا", input: { kind: "confirm" as const } },
      {
        ...base,
        recommendedDefault: "Go later because the tests are red",
        input: {
          kind: "choice" as const,
          options: [
            { id: "go", label: "Go" },
            { id: "go-later", label: "Go later" },
          ],
        },
      },
    ]) {
      const mutation = normalizeExtractedQuestionToAskMutation(item);
      expect(mutation?.input).toBeUndefined();
      expect(mutation?.recommendedOptionIds).toBeUndefined();
      expect(mutation?.recommendedDefault).toBe(item.recommendedDefault);
    }
    // Explicit, valid ids are kept.
    expect(
      normalizeExtractedQuestionToAskMutation({
        ...base,
        input: { kind: "confirm" },
        recommendedOptionIds: ["no"],
      })?.recommendedOptionIds,
    ).toEqual(["no"]);
  });

  it("treats full-width and Arabic question marks as questions", () => {
    for (const reply of ["保存しますか？", "هل أحفظ؟"]) {
      expect(
        evaluateProseQuestionStageA(makeTurnInput({ assistantReply: reply })).shouldExtract,
      ).toBe(true);
    }
  });
});

describe("Prose question provider selection", () => {
  it.each([
    { first: "out", expected: ["second"] },
    { first: "held", expected: ["second"] },
    { first: "at floor", expected: ["second"] },
    { first: "refused", expected: ["first", "second"] },
    { first: "both refused", expected: ["first", "second"] },
    { first: "malformed", expected: ["first"] },
    { first: "healthy", expected: ["first"] },
  ])("bounds model calls when the first account is $first", async ({ first, expected }) => {
    const logger = createTestLogger();
    const agentManager = new AgentManager({ clients: {}, logger });
    vi.spyOn(agentManager, "supportsToolLessLaunch").mockReturnValue(true);
    vi.spyOn(agentManager, "getProviderAvailability").mockImplementation(async (provider) => ({
      provider,
      available: true,
      error: null,
    }));
    vi.spyOn(agentManager, "isAccountQuotaAllowed").mockImplementation(async (provider) => {
      if (provider === "first" && first === "out")
        return { allowed: false, source: "usage_telemetry" };
      if (provider === "first" && first === "held") return { allowed: false, source: "usage_hold" };
      return { allowed: true };
    });
    const run = vi
      .spyOn(responseLoop, "generateStructuredAgentResponse")
      .mockResolvedValue({ asksOwnerDecision: false, questions: [] });
    if (first === "refused")
      run.mockRejectedValueOnce(new ProviderQuotaExhaustedError("Weekly limit"));
    if (first === "both refused") run.mockRejectedValue(new Error("Provider unavailable"));
    if (first === "malformed")
      run.mockRejectedValue(
        new responseLoop.StructuredAgentResponseError("Invalid response", {
          lastResponse: "invalid",
          validationErrors: [],
        }),
      );
    try {
      const extractor = createProseQuestionExtractor({
        agentManager,
        providerSnapshotManager: {
          listProviders: async () =>
            ["first", "second", "third"].map((provider) => ({
              provider,
              enabled: true,
              status: "ready" as const,
              models: [
                { provider, id: "gpt-5.6-luna", label: "Luna" },
                { provider, id: "gpt-5.4-mini", label: "Mini" },
              ],
            })),
        },
        readDaemonConfig: () => ({
          questionExtraction: { enabled: true },
          accountOrderMoves: { enabled: true, afterLast: "wait" },
          providers: { first: { moveOnAtPct: 10 } },
        }),
        readUsage: () => ({
          fetchedAt: new Date().toISOString(),
          providers: [
            {
              providerId: "first",
              displayName: "First",
              status: "available",
              planLabel: null,
              fetchedAt: new Date().toISOString(),
              windows: [
                { id: "weekly", label: "Week", remainingPct: first === "at floor" ? 10 : 80 },
              ],
            },
          ],
        }),
        logger,
      });
      const failed = first === "both refused" || first === "malformed";
      expect((await extractor.inspectTurn(makeTurnInput())).status).toBe(
        failed ? "failed_open" : "skipped_no_decision",
      );
      expect(run.mock.calls.map(([options]) => options.agentConfig.provider)).toEqual(expected);
    } finally {
      run.mockRestore();
    }
  });
});

describe("Prose question switch", () => {
  it("checks replies only while switched on, and not on a daemon with no setting", async () => {
    let questionExtraction: { enabled: boolean } | undefined = { enabled: true };
    let providerReads = 0;
    const logger = createTestLogger();
    const extractor = createProseQuestionExtractor({
      agentManager: new AgentManager({ clients: {}, logger }),
      providerSnapshotManager: {
        listProviders: async () => {
          providerReads += 1;
          return [];
        },
      },
      readDaemonConfig: () => ({ questionExtraction, providers: {} }),
      readUsage: () => null,
      logger,
    });
    const input = makeTurnInput({ assistantReply: "Should I ship the release tonight?" });
    expect((await extractor.inspectTurn(input)).status).toBe("skipped_no_provider");
    expect(providerReads).toBe(1);
    for (const off of [{ enabled: false }, undefined]) {
      questionExtraction = off;
      expect(
        (await extractor.inspectTurn({ ...input, turnKey: `off-${off?.enabled}` })).status,
      ).toBe("skipped_disabled");
    }
    expect(providerReads).toBe(1);
  });

  it("makes no model call and files nothing while switched off", async () => {
    let enabled = false;
    let calls = 0;
    const extractor = new ProseQuestionExtractor({
      isEnabled: () => enabled,
      resolveProviders: async () => [{ provider: "claude", model: "claude-haiku-4-5" }],
      runStructuredExtraction: async () => {
        calls += 1;
        return { asksOwnerDecision: false, questions: [] };
      },
      readOpenQuestions: async () => [],
      fileQuestion: async () => {},
    });
    const input = makeTurnInput({ assistantReply: "Should I ship the release tonight?" });
    expect(await extractor.inspectTurn(input)).toEqual({
      status: "skipped_disabled",
      filedCount: 0,
    });
    expect(calls).toBe(0);
    // Read at every turn end: switching on takes effect without a restart.
    enabled = true;
    await extractor.inspectTurn({ ...input, turnKey: "next-turn" });
    expect(calls).toBe(1);
  });
});
