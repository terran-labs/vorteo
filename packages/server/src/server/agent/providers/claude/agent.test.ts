import { isPrivateAcceptanceNativeSession } from "../../private-acceptance-workspace.js";
import { ImportHoldError } from "../../import-hold.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import nodeOs from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { PermissionResult, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import * as executableUtils from "../../../../executable-resolution/executable-resolution.js";
import { buildAgentAttentionNotificationPayload } from "@getpaseo/protocol/agent-attention-notification";
import {
  ClaudeAgentClient,
  CLAUDE_DANGEROUS_REMOVAL_DESCRIPTION,
  describeClaudePermissionReason,
  flattenPromptText,
  readClaudeCompactionSummaries,
  convertClaudeHistoryEntry,
  normalizeClaudeAskUserQuestionRequestInput,
  normalizeClaudeAskUserQuestionUpdatedInput,
  resolveClaudeBinary,
  resolveClaudeCodeVersion,
  toClaudeSdkMcpConfig,
} from "./agent.js";
import { readPackage } from "../../../orchestration-skills/internal/inventory.js";
import {
  AUTO_ANSWER_TURN_LIMIT,
  AUTO_ANSWER_WINDOW_LIMIT,
  type AutoAnswerSetting,
} from "./auto-answer.js";
import {
  indexDiscoveredClaudeModels,
  recordObservedClaudeContextWindow,
  resetClaudeDiscoveryCache,
} from "./discovery-cache.js";
import type { HookAskReader } from "./hook-ask-reader.js";
import { createImportDescriptorScheduler } from "./import-descriptor-scheduler.js";
import { claudeMemoryPoolDirectory } from "./memory-pool.js";
import { projectTimelineRows } from "../../timeline-projection.js";
import { claudeProjectDirSync } from "./project-dir.js";

// The Chrome toggle depends on a native host manifest in the owner's home directory. Keep tests
// independent of the machine running them.
const chromeBridge = vi.hoisted(() => ({ installed: false }));
vi.mock("./chrome-integration.js", () => ({
  isClaudeChromeBridgeInstalled: () => chromeBridge.installed,
}));
import { streamSession } from "../test-utils/session-stream-adapter.js";
import type {
  ImportableProviderSession,
  AgentPromptInput,
  AgentSession,
  AgentSessionConfig,
  AgentTimelineItem,
  AgentStreamEvent,
} from "../../agent-sdk-types.js";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { buildAgentPrompt, renderPromptAttachmentAsText } from "../../prompt-attachments.js";
import { ProviderOptionsValidationError } from "../../provider-options.js";

interface TestClaudeSession {
  translateMessageToEvents(message: SDKMessage): Promise<AgentStreamEvent[]>;
  close(): Promise<void>;
}

function isLoadingCompactionEvent(event: AgentStreamEvent): boolean {
  return (
    event.type === "timeline" && event.item.type === "compaction" && event.item.status === "loading"
  );
}

function isPermissionResolvedEvent(
  event: AgentStreamEvent,
): event is Extract<AgentStreamEvent, { type: "permission_resolved" }> {
  return event.type === "permission_resolved";
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("convertClaudeHistoryEntry", () => {
  test("maps user tool results to timeline items", async () => {
    const toolUseId = "toolu_test";
    const entry = {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: toolUseId,
            content: [{ type: "text", text: "file contents" }],
          },
        ],
      },
    };

    const stubTimeline: AgentTimelineItem[] = [
      {
        type: "tool_call",
        server: "editor",
        tool: "read_file",
        status: "completed",
      },
    ];

    const mapBlocks = vi.fn().mockReturnValue(stubTimeline);
    const result = await convertClaudeHistoryEntry(entry, mapBlocks);

    expect(result).toEqual(stubTimeline);
    expect(mapBlocks).toHaveBeenCalledTimes(1);
    expect(Array.isArray(mapBlocks.mock.calls[0][0])).toBe(true);
  });

  test("replays persisted Claude tool results as completed tool calls", async () => {
    const entry = {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_persisted",
            content: "done",
          },
        ],
      },
      toolUseResult: {
        stdout: "done",
        stderr: "",
        interrupted: false,
      },
    };

    const completedToolCall: AgentTimelineItem[] = [
      {
        type: "tool_call",
        callId: "toolu_persisted",
        name: "Bash",
        status: "completed",
        detail: {
          type: "shell",
          command: "echo done",
          output: "done",
          exitCode: 0,
        },
        error: null,
      },
    ];

    const mapPersistedToolResultBlocks = (): AgentTimelineItem[] => completedToolCall;

    expect(await convertClaudeHistoryEntry(entry, mapPersistedToolResultBlocks)).toEqual(
      completedToolCall,
    );
  });

  test.each([
    { label: "with a transcript UUID", uuid: "limit-reply-1" },
    { label: "without a transcript UUID", uuid: undefined },
  ])("rebuilds a usage-limit stop from Claude's stored limit reply $label", async ({ uuid }) => {
    const text =
      "You've hit your Fable limit · resets Dec 10 at 6am (America/Los_Angeles). Switch to another model, or manage usage credits at https://claude.ai/settings/usage to continue.";
    // The stored shape of a real stop in Claude Code's transcript.
    const entry = {
      type: "assistant",
      uuid,
      isApiErrorMessage: true,
      error: "rate_limit",
      message: {
        id: "msg-limit-1",
        role: "assistant",
        model: "<synthetic>",
        content: [{ type: "text", text }],
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    };
    const mapBlocks = vi.fn().mockReturnValue([{ type: "assistant_message", text }]);

    const items = await convertClaudeHistoryEntry(entry, mapBlocks);
    expect(items).toEqual([
      {
        type: "assistant_message",
        text: `[System Error] ${text}\n\ncode: quota_exhausted`,
        ...(uuid ? { messageId: uuid } : {}),
      },
    ]);

    const history: AgentTimelineItem[] = [
      { type: "assistant_message", text: "The build is running.", messageId: "reply" },
      ...items,
      { type: "assistant_message", text: "The build finished." },
    ];
    const rows = history.map((item, index) => ({
      seq: index + 1,
      timestamp: new Date(1000 + index).toISOString(),
      item,
    }));
    expect(projectTimelineRows({ rows, mode: "projected" }).map((row) => row.item)).toEqual(
      history,
    );
  });

  test("keeps a reply that only quotes a limit message as an ordinary reply", async () => {
    const text = "Claude told the other thread: You've hit your Fable limit · resets 6am";
    const entry = {
      type: "assistant",
      uuid: "reply-quoting-limit",
      message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text }] },
    };
    const mapBlocks = vi.fn().mockReturnValue([{ type: "assistant_message", text }]);

    const [row] = await convertClaudeHistoryEntry(entry, mapBlocks);
    expect(row).toMatchObject({ type: "assistant_message", text });
  });

  test("returns user messages when no tool blocks exist", async () => {
    const entry = {
      type: "user",
      message: {
        role: "user",
        content: "Run npm test",
      },
    };

    expect(await convertClaudeHistoryEntry(entry, () => [])).toEqual([
      {
        type: "user_message",
        text: "Run npm test",
      },
    ]);
  });

  test("converts compact boundary metadata variants", async () => {
    const fixtures = [
      {
        entry: {
          type: "system",
          subtype: "compact_boundary",
          compactMetadata: { trigger: "manual", preTokens: 12 },
        },
        expected: { trigger: "manual", preTokens: 12 },
      },
      {
        entry: {
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 34 },
        },
        expected: { trigger: "manual", preTokens: 34 },
      },
      {
        entry: {
          type: "system",
          subtype: "compact_boundary",
          compactionMetadata: { trigger: "auto", preTokens: 56 },
        },
        expected: { trigger: "auto", preTokens: 56 },
      },
    ] as const;

    for (const fixture of fixtures) {
      expect(await convertClaudeHistoryEntry(fixture.entry, () => [])).toEqual([
        {
          type: "compaction",
          status: "completed",
          trigger: fixture.expected.trigger,
          preTokens: fixture.expected.preTokens,
        },
      ]);
    }
  });

  test("skips synthetic user entries", async () => {
    const entry = {
      type: "user",
      isSynthetic: true,
      message: {
        role: "user",
        content: [{ type: "text", text: "Base directory for this skill: /tmp/skill" }],
      },
    };

    const mapBlocks = vi.fn().mockReturnValue([]);
    const result = await convertClaudeHistoryEntry(entry, mapBlocks);

    expect(result).toEqual([]);
    expect(mapBlocks).not.toHaveBeenCalled();
  });

  test("skips meta user entries from Claude skill loading", async () => {
    const entry = {
      type: "user",
      isMeta: true,
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: "Base directory for this skill: /tmp/skill\n\n# Orchestrate\n\nYou are an end-to-end implementation orchestrator.",
          },
        ],
      },
    };

    const mapBlocks = vi.fn().mockReturnValue([]);
    const result = await convertClaudeHistoryEntry(entry, mapBlocks);

    expect(result).toEqual([]);
    expect(mapBlocks).not.toHaveBeenCalled();
  });

  test("skips interrupt placeholder transcript noise", async () => {
    const interruptEntry = {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: "[Request interrupted by user]" }],
      },
    };

    const assistantNoiseEntry = {
      type: "assistant",
      message: {
        role: "assistant",
        content: "No response requested.",
      },
    };

    const mapBlocks = vi
      .fn()
      .mockReturnValue([{ type: "assistant_message", text: "No response requested." }]);

    expect(await convertClaudeHistoryEntry(interruptEntry, mapBlocks)).toEqual([]);
    expect(await convertClaudeHistoryEntry(assistantNoiseEntry, mapBlocks)).toEqual([]);
  });

  test("skips <local-command-stdout> messages (model switch, /context, etc.)", async () => {
    // Real entries from Claude Code JSONL history files
    const modelSwitch = {
      type: "user",
      message: {
        role: "user",
        content: "<local-command-stdout>Set model to claude-opus-4-6</local-command-stdout>",
      },
      userType: "external",
    };

    const modelSwitchWithAnsi = {
      type: "user",
      message: {
        role: "user",
        content:
          "<local-command-stdout>Set model to \u001b[1mopus (claude-opus-4-6)\u001b[22m</local-command-stdout>",
      },
    };

    const contextDump = {
      type: "user",
      message: {
        role: "user",
        content:
          "<local-command-stdout>## Context Usage\n\n**Model:** claude-opus-4-6\n**Tokens:** 19k</local-command-stdout>",
      },
    };

    const planMode = {
      type: "user",
      message: {
        role: "user",
        content: "<local-command-stdout>Enabled plan mode</local-command-stdout>",
      },
    };

    const goodbye = {
      type: "user",
      message: {
        role: "user",
        content: "<local-command-stdout>Bye!</local-command-stdout>",
      },
    };

    const empty = {
      type: "user",
      message: {
        role: "user",
        content: "<local-command-stdout></local-command-stdout>",
      },
    };

    const mapBlocks = vi.fn().mockReturnValue([]);

    expect(await convertClaudeHistoryEntry(modelSwitch, mapBlocks)).toEqual([]);
    expect(await convertClaudeHistoryEntry(modelSwitchWithAnsi, mapBlocks)).toEqual([]);
    expect(await convertClaudeHistoryEntry(contextDump, mapBlocks)).toEqual([]);
    expect(await convertClaudeHistoryEntry(planMode, mapBlocks)).toEqual([]);
    expect(await convertClaudeHistoryEntry(goodbye, mapBlocks)).toEqual([]);
    expect(await convertClaudeHistoryEntry(empty, mapBlocks)).toEqual([]);

    // Real user messages must NOT be filtered
    const realMessage = {
      type: "user",
      message: { role: "user", content: "fix the bug in auth.ts" },
    };
    expect(await convertClaudeHistoryEntry(realMessage, mapBlocks)).toEqual([
      { type: "user_message", text: "fix the bug in auth.ts" },
    ]);
  });

  test("maps task notifications to synthetic tool calls", async () => {
    const entry = {
      type: "system",
      subtype: "task_notification",
      uuid: "task-note-system-1",
      task_id: "bg-fail-1",
      status: "failed",
      summary: "Background task failed",
      output_file: "/tmp/bg-fail-1.txt",
    };

    expect(await convertClaudeHistoryEntry(entry, () => [])).toEqual([
      {
        type: "tool_call",
        callId: "task_notification_task-note-system-1",
        name: "task_notification",
        status: "failed",
        error: { message: "Background task failed" },
        detail: {
          type: "plain_text",
          label: "Background task failed",
          icon: "wrench",
          text: "Background task failed",
        },
        metadata: {
          synthetic: true,
          source: "claude_task_notification",
          taskId: "bg-fail-1",
          status: "failed",
          outputFile: "/tmp/bg-fail-1.txt",
        },
      },
    ]);
  });

  test("maps queue-operation task notifications to synthetic tool calls", async () => {
    const entry = {
      type: "queue-operation",
      operation: "enqueue",
      uuid: "task-note-queue-1",
      content: [
        "<task-notification>",
        "<task-id>bg-queue-1</task-id>",
        "<status>completed</status>",
        "<summary>Background task completed</summary>",
        "<output-file>/tmp/bg-queue-1.txt</output-file>",
        "</task-notification>",
      ].join("\n"),
    };

    expect(await convertClaudeHistoryEntry(entry, () => [])).toEqual([
      {
        type: "tool_call",
        callId: "task_notification_task-note-queue-1",
        name: "task_notification",
        status: "completed",
        error: null,
        detail: {
          type: "plain_text",
          label: "Background task completed",
          icon: "wrench",
          text: entry.content,
        },
        metadata: {
          synthetic: true,
          source: "claude_task_notification",
          taskId: "bg-queue-1",
          status: "completed",
          outputFile: "/tmp/bg-queue-1.txt",
        },
      },
    ]);
  });

  test("passes assistant content blocks through to the mapper", async () => {
    const entry = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Let me reason about this..." },
          { type: "text", text: "Here is my answer." },
        ],
      },
    };

    const mappedTimeline = [
      { type: "reasoning", text: "Let me reason about this..." },
      { type: "assistant_message", text: "Here is my answer." },
    ];
    const mapBlocks = vi.fn().mockReturnValue(mappedTimeline);

    expect(await convertClaudeHistoryEntry(entry, mapBlocks)).toEqual(mappedTimeline);
    expect(mapBlocks).toHaveBeenCalledWith(entry.message.content);
  });
});

// NOTE: Turn handoff integration tests are covered by the daemon E2E test:
// "interrupting message should produce coherent text without garbling from race condition"
// in daemon.e2e.test.ts which exercises the full flow through the WebSocket API.

describe("ClaudeAgentClient.fetchCatalog", () => {
  const logger = createTestLogger();

  test("returns live-discovered claude models with default and compatibility aliases", async () => {
    const emptyConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-models-empty-"));
    try {
      const client = new ClaudeAgentClient({
        logger,
        discoverModels: async () => [
          {
            value: "default",
            resolvedModel: "claude-opus-5-6",
            displayName: "Default (recommended)",
            description: "Opus 5.6",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsFastMode: true,
            supportsThinkingOff: false,
          },
          {
            value: "opus",
            resolvedModel: "claude-opus-5-6",
            displayName: "Opus 5.6",
            description: "Most capable",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsFastMode: true,
            supportsThinkingOff: false,
          },
          {
            value: "mythos",
            resolvedModel: "claude-mythos-5-1",
            displayName: "Mythos 5.1",
            description: "",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
          {
            value: "claude-fable-5",
            resolvedModel: "claude-fable-5",
            displayName: "Fable 5",
            description: "Previous release",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
        ],
        resolveBinary: async () => "/test/claude/bin",
        resolveVersion: async () => "2.1.356",
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: emptyConfigDir } },
      });
      const { models } = await client.fetchCatalog({
        scope: "workspace",
        cwd: "/tmp/claude-models",
        force: false,
      });

      expect(models.map((m) => m.id)).toEqual([
        "claude-opus-5-6",
        "claude-mythos-5-1",
        "claude-fable-5",
        "claude-fable-5[1m]",
      ]);
      expect(models.find((model) => model.id === "claude-fable-5[1m]")?.isSelectable).toBe(false);

      for (const model of models) {
        expect(model.provider).toBe("claude");
        expect(model.label.length).toBeGreaterThan(0);
      }

      const defaultModel = models.find((m) => m.isDefault);
      expect(defaultModel?.id).toBe("claude-opus-5-6");
    } finally {
      await fs.rm(emptyConfigDir, { recursive: true, force: true });
    }
  });

  test("preserves the catalog when Claude Code version detection fails", async () => {
    const emptyConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-models-empty-"));
    try {
      const client = new ClaudeAgentClient({
        logger,
        discoverModels: async () => [
          {
            value: "default",
            resolvedModel: "claude-opus-5-5",
            displayName: "Default",
            description: "Opus 5.5",
          },
          {
            value: "opus",
            resolvedModel: "claude-opus-5-5",
            displayName: "Opus 5.5",
            description: "Latest release",
          },
          {
            value: "claude-fable-5",
            resolvedModel: "claude-fable-5",
            displayName: "Fable 5",
            description: "Previous release",
          },
        ],
        resolveVersion: async () => {
          throw new Error("unrecognized version output");
        },
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: emptyConfigDir } },
      });
      const { models } = await client.fetchCatalog({
        scope: "workspace",
        cwd: "/tmp/claude-models",
        force: false,
      });

      expect(models.find((model) => model.isDefault)?.id).toBe("claude-opus-5-5");
      expect(models.map((model) => model.id)).toContain("claude-fable-5");
    } finally {
      await fs.rm(emptyConfigDir, { recursive: true, force: true });
    }
  });

  test("exposes Ultra Code on xhigh-capable Claude models", async () => {
    const emptyConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-models-empty-"));
    try {
      const client = new ClaudeAgentClient({
        logger,
        discoverModels: async () => [
          {
            value: "claude-opus-5",
            resolvedModel: "claude-opus-5",
            displayName: "Opus 5",
            description: "",
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: true,
          },
          {
            value: "mythos",
            resolvedModel: "claude-mythos-5-1",
            displayName: "Mythos 5.1",
            description: "",
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
          {
            value: "claude-sonnet-4-6",
            resolvedModel: "claude-sonnet-4-6",
            displayName: "Sonnet 4.6",
            description: "",
            supportedEffortLevels: ["low", "medium", "high", "max"],
            supportsThinkingOff: true,
          },
        ],
        resolveBinary: async () => "/test/claude/bin",
        resolveVersion: async () => "2.1.356",
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: emptyConfigDir } },
      });
      const { models } = await client.fetchCatalog({
        scope: "workspace",
        cwd: "/tmp/claude-models",
        force: false,
      });
      const getThinkingIds = (modelId: string) => {
        return models.find((model) => model.id === modelId)?.thinkingOptions?.map(({ id }) => id);
      };

      expect(getThinkingIds("claude-opus-5")).toEqual([
        "off",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
        "ultracode",
      ]);
      expect(getThinkingIds("claude-mythos-5-1")).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
        "ultracode",
      ]);
      expect(getThinkingIds("claude-sonnet-4-6")).not.toContain("ultracode");
    } finally {
      await fs.rm(emptyConfigDir, { recursive: true, force: true });
    }
  });
});

describe("ClaudeAgentClient binary resolution", () => {
  const logger = createTestLogger();

  test("resolves the installed Claude Code version", async () => {
    await expect(resolveClaudeCodeVersion()).resolves.toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("rejects a wrapper command's own version output instead of reading it as Claude Code's", async () => {
    const wrapperDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-version-"));
    const wrapperPath = path.join(wrapperDir, "wrapper");
    await fs.writeFile(wrapperPath, 'console.log("cux 0.4.1");\n');
    try {
      await expect(
        resolveClaudeCodeVersion({
          command: { mode: "replace", argv: [process.execPath, wrapperPath] },
        }),
      ).rejects.toThrow("Unable to parse Claude Code version from --version output");
    } finally {
      await fs.rm(wrapperDir, { recursive: true, force: true });
    }
  });

  test("resolves the version when the command forwards the Claude Code banner", async () => {
    const wrapperDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-version-"));
    const wrapperPath = path.join(wrapperDir, "wrapper");
    await fs.writeFile(wrapperPath, 'console.log("2.1.302 (Claude Code)");\n');
    try {
      await expect(
        resolveClaudeCodeVersion({
          command: { mode: "replace", argv: [process.execPath, wrapperPath] },
        }),
      ).resolves.toBe("2.1.302");
    } finally {
      await fs.rm(wrapperDir, { recursive: true, force: true });
    }
  });

  test("loads user, project, and local Claude settings", async () => {
    const queryReturn = vi.fn();
    queryReturn.mockResolvedValue(undefined);
    const queryFactory = vi.fn(() => ({
      close: vi.fn(),
      return: queryReturn,
    }));

    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    await expect(
      (
        session as unknown as {
          ensureQuery(): Promise<unknown>;
        }
      ).ensureQuery(),
    ).resolves.toBeDefined();

    expect(queryFactory.mock.calls[0]?.[0].options.settingSources).toEqual([
      "user",
      "project",
      "local",
    ]);

    await session.close();
  });

  test("uses the replace-command override binary when claude is not on PATH", async () => {
    const customClaudePath = "/path/to/custom-claude";
    vi.spyOn(executableUtils, "findExecutable").mockImplementation(async (name: string) => {
      if (name === "claude") {
        return null;
      }
      if (name === customClaudePath) {
        return customClaudePath;
      }
      return null;
    });

    const queryReturn = vi.fn();
    queryReturn.mockResolvedValue(undefined);
    const queryFactory = vi.fn(() => ({
      close: vi.fn(),
      return: queryReturn,
    }));

    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      runtimeSettings: {
        command: {
          mode: "replace",
          argv: [customClaudePath],
        },
      },
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    await expect(
      (
        session as unknown as {
          ensureQuery(): Promise<unknown>;
        }
      ).ensureQuery(),
    ).resolves.toBeDefined();

    expect(queryFactory.mock.calls[0]?.[0].options.pathToClaudeCodeExecutable).toBe(
      customClaudePath,
    );

    await session.close();
  });
});

describe("ClaudeAgentSession features", () => {
  const logger = createTestLogger();

  function createQueryMock() {
    let endQuery: (() => void) | null = null;
    const queryEnded = new Promise<void>((resolve) => {
      endQuery = resolve;
    });
    const queryReturn = vi.fn(async () => {
      endQuery?.();
    });
    const queryMock = {
      close: vi.fn(),
      return: queryReturn,
      applyFlagSettings: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      getContextUsage: vi.fn(async () => undefined),
      [Symbol.asyncIterator](): AsyncIterator<SDKMessage, void> {
        return {
          next: async () => {
            await queryEnded;
            return { value: undefined, done: true };
          },
        };
      },
    };
    const launches: Array<{ options: Record<string, unknown> }> = [];
    const queryFactory = vi.fn((input) => {
      launches.push(input);
      return queryMock;
    });
    return { queryFactory, queryMock, launches };
  }

  // #659 review: agent-controlled reason, path and title text is flattened and capped on the card.
  // #659: each family of Claude Code's dangerous-removal reason (claude.exe 2.1.321). A check
  // that could not tell the target gets the "could not rule out" sentence; a known dangerous
  // target is never softened and keeps Claude Code's own words and path.
  const UNRESOLVED =
    "Claude Code's safety check stopped this command because it could not rule out that it deletes files. Bypass mode does not skip this check.";
  const KNOWN =
    "Claude Code's safety check stopped this command because it would remove a dangerous target. Bypass mode does not skip this check.";
  test.each([
    [
      "Dangerous rm operation on statically-unresolvable target: /tmp/x/*",
      `${UNRESOLVED} Path: /tmp/x/*`,
    ],
    [
      "Dangerous rmdir operation on statically-unresolvable target: command substitution output",
      `${UNRESOLVED} Path: command substitution output`,
    ],
    [
      "Dangerous rm operation not ruled out \u2014 the shell may read this command differently than it was parsed",
      UNRESOLVED,
    ],
    [
      "Dangerous rm operation not ruled out \u2014 too many command substitutions to analyze (12)",
      UNRESOLVED,
    ],
    ["This shell -c script runs rm and could not be checked", UNRESOLVED],
    [
      "Dangerous rm operation on critical path: /etc",
      `${KNOWN} Dangerous rm operation on critical path: /etc`,
    ],
    [
      "Dangerous rm operation on working directory or its ancestor: /Users/vtn",
      `${KNOWN} Dangerous rm operation on working directory or its ancestor: /Users/vtn`,
    ],
    [
      "Dangerous rmdir operation on possibly-empty variable path: $DIR/build (use a literal path: when the expansion is empty this removes /build)",
      `${KNOWN} Dangerous rmdir operation on possibly-empty variable path: $DIR/build (use a literal path: when the expansion is empty this removes /build)`,
    ],
    [
      "Dangerous rm operation on drive root: \\",
      `${KNOWN} Dangerous rm operation on drive root: \\`,
    ],
    [
      "Dangerous rm operation on mounted drive path: /Volumes/Backup",
      `${KNOWN} Dangerous rm operation on mounted drive path: /Volumes/Backup`,
    ],
    [
      "Dangerous rm operation on a Windows path this check cannot place: C:x",
      `${KNOWN} Dangerous rm operation on a Windows path this check cannot place: C:x`,
    ],
  ])("words the removal reason %s", (decisionReason, expected) => {
    expect(describeClaudePermissionReason({ decisionReason })).toBe(expected);
  });

  test("flattens and caps the worded permission reason", () => {
    const longPath = `/tmp/${"a".repeat(400)}`;
    const removal = describeClaudePermissionReason({
      decisionReason: `Dangerous rm operation on statically-unresolvable target: ${longPath}\n/etc`,
    });
    expect(removal).toMatch(
      /^Claude Code's safety check stopped this command .* Path: \/tmp\/a+…$/,
    );
    expect(removal).not.toContain("\n");
    expect(removal!.length).toBeLessThan(CLAUDE_DANGEROUS_REMOVAL_DESCRIPTION.length + 220);
    const other = describeClaudePermissionReason({
      decisionReason: `Line one\n\n  line two ${"b".repeat(400)}`,
    });
    expect(other).toMatch(/^Line one line two b+…$/);
    expect(other!.length).toBe(300);
    expect(
      describeClaudePermissionReason({
        decisionReason: "A permission rule denies a command in this shell -c script",
      }),
    ).toBe("One of your permission rules denies a command inside this script.");
    expect(flattenPromptText(`Claude wants to\nrun ${"c".repeat(400)}`, 300)).toMatch(
      /^Claude wants to run c+…$/,
    );
  });

  // #659: the SDK's options for Claude Code's dangerous-removal prompt, as measured with
  // claude.exe 2.1.321 in Bypass mode. The card must say why it asks, not only the command.
  test("words the reason a dangerous-removal prompt appeared", async () => {
    const { queryFactory } = createQueryMock();
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd(), modeId: "bypassPermissions" });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    let permission: Promise<unknown> = Promise.resolve();

    try {
      await session.startTurn("run the tool");
      const canUseTool = queryFactory.mock.calls[0]?.[0].options.canUseTool;
      if (!canUseTool) throw new Error("Expected canUseTool callback");
      const decisionReason =
        "Dangerous rm operation on statically-unresolvable target: /private/tmp/probe/x/*";
      // Closing the session rejects the unanswered request; the test only reads the event.
      permission = canUseTool(
        "Bash",
        { command: "mkdir -p /tmp/probe/x && cd /tmp/probe/x && rm -rf *" },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-dangerous-removal",
          requestId: "request-dangerous-removal",
          decisionReason,
          displayName: "Bash",
          description: "Create probe directory and clear its contents",
          suggestions: [],
        },
      ).catch(() => undefined);

      const requested = events.find(
        (event): event is Extract<AgentStreamEvent, { type: "permission_requested" }> =>
          event.type === "permission_requested",
      );
      expect(requested?.request).toMatchObject({
        kind: "tool",
        description:
          "Claude Code's safety check stopped this command because it could not rule out that it deletes files. Bypass mode does not skip this check. Path: /private/tmp/probe/x/*",
        metadata: { decisionReason },
      });
    } finally {
      unsubscribe();
      await session.close();
      await permission;
    }
  });

  test("publishes a resolution when the SDK aborts a permission callback", async () => {
    const { queryFactory } = createQueryMock();
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd(), modeId: "default" });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));

    try {
      await session.startTurn("run the tool");
      const canUseTool = queryFactory.mock.calls[0]?.[0].options.canUseTool;
      if (!canUseTool) throw new Error("Expected canUseTool callback");
      const abort = new AbortController();
      const permission = canUseTool(
        "Bash",
        { command: "printf test" },
        { signal: abort.signal, toolUseID: "tool-aborted" },
      );
      abort.abort();

      await expect(permission).rejects.toThrow("Permission request aborted");
      expect(events.find(isPermissionResolvedEvent)).toMatchObject({
        type: "permission_resolved",
        provider: "claude",
        requestId: expect.any(String),
        resolution: { behavior: "deny", message: "Permission request canceled" },
      });
      expect(session.getPendingPermissions()).toEqual([]);
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("does not duplicate a resolution when interruption later aborts the SDK callback", async () => {
    const { queryFactory } = createQueryMock();
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd(), modeId: "default" });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));

    try {
      await session.startTurn("run the tool");
      const canUseTool = queryFactory.mock.calls[0]?.[0].options.canUseTool;
      if (!canUseTool) throw new Error("Expected canUseTool callback");
      const abort = new AbortController();
      const permission = canUseTool(
        "Bash",
        { command: "printf test" },
        { signal: abort.signal, toolUseID: "tool-interrupted" },
      );

      await session.interrupt();
      abort.abort();

      await expect(permission).rejects.toThrow("Permission request canceled");
      expect(events.filter(isPermissionResolvedEvent)).toEqual([
        expect.objectContaining({
          provider: "claude",
          resolution: { behavior: "deny", message: "Permission request canceled" },
        }),
      ]);
      expect(session.getPendingPermissions()).toEqual([]);
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("passes exact configured Fable 5 IDs through to Claude Code", async () => {
    const { queryFactory, queryMock } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-fable-5[1m]",
    });

    await (
      session as unknown as {
        ensureQuery(): Promise<unknown>;
      }
    ).ensureQuery();
    expect(queryFactory.mock.calls[0]?.[0].options.model).toBe("claude-fable-5[1m]");

    await session.setModel?.("claude-fable-5[1m]");
    expect(queryMock.setModel).toHaveBeenCalledWith("claude-fable-5[1m]");
    await session.close();
  });

  test("preapproves only granted Hub MCP tools while preserving Claude denies", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      providerOptions: {
        allowedTools: ["Read"],
        disallowedTools: ["Bash", "mcp__hub__reply"],
        sandbox: { enabled: true, failIfUnavailable: true },
      },
      mcpServers: { hub: { type: "http", url: "http://127.0.0.1/hub" } },
      toolPolicy: {
        preapproved: [{ kind: "mcp", server: "hub", tool: "finish_execution" }],
      },
    });

    await (
      session as unknown as {
        ensureQuery(): Promise<unknown>;
      }
    ).ensureQuery();

    expect(queryFactory.mock.calls[0]?.[0].options).toMatchObject({
      allowedTools: ["Read", "mcp__hub__finish_execution"],
      disallowedTools: ["Bash", "mcp__hub__reply"],
      sandbox: { enabled: true, failIfUnavailable: true },
    });
    expect(queryFactory.mock.calls[0]?.[0].options.allowedTools).not.toContain("mcp__hub__reply");
    await session.close();
  });

  test("a profile with delegation off also switches Claude's own helper agents off", async () => {
    const launchOptions = async (delegation: "off" | undefined, workers?: []) => {
      const { queryFactory } = createQueryMock();
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const session = await client.createSession({
        provider: "claude",
        cwd: process.cwd(),
        providerOptions: { disallowedTools: ["Bash"] },
        profileLaunch: {
          profile: { id: "solo", name: "Solo", provider: "claude", delegation },
          workers,
        },
      });
      await (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();
      await session.close();
      return queryFactory.mock.calls[0]?.[0].options.disallowedTools;
    };

    expect(await launchOptions("off")).toEqual(["Bash", "Agent", "Task", "Workflow"]);
    expect(await launchOptions(undefined)).toEqual(["Bash"]);
    // An empty list of worker links is not delegation off.
    expect(await launchOptions(undefined, [])).toEqual(["Bash"]);
  });

  test("hides and redirects AskUserQuestion when the internal Paseo MCP server is attached", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      mcpServers: {
        paseo: {
          type: "http",
          url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=agent-1",
        },
      },
    });

    await (
      session as unknown as {
        ensureQuery(): Promise<unknown>;
      }
    ).ensureQuery();

    const options = queryFactory.mock.calls[0]?.[0].options;
    expect(options?.disallowedTools).toContain("AskUserQuestion");
    const permissionResult = await options?.canUseTool?.(
      "AskUserQuestion",
      { questions: [{ question: "Proceed?" }] },
      { signal: new AbortController().signal, toolUseID: "tu-ask" },
    );
    expect(permissionResult).toEqual({
      behavior: "deny",
      message: expect.stringContaining("update_questions"),
    });
    await session.close();
  });

  test("passes extra Claude Code CLI arguments to the SDK", async () => {
    const { queryFactory, launches } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      providerOptions: {
        extraArgs: { chrome: null, model: "x" },
      },
    });

    await expect(session.startTurn("hello")).resolves.toEqual({
      turnId: expect.stringMatching(/^foreground-turn-/),
    });

    expect(launches[0]?.options.extraArgs).toEqual({ chrome: null, model: "x" });
    await session.close();
  });

  test("keeps an extraArgs settings file when Paseo sets Claude flag settings", async () => {
    const settingsDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-settings-"));
    const settingsPath = path.join(settingsDir, "settings.json");
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ env: { ENABLE_TOOL_SEARCH: "false" }, permissions: { deny: ["Monitor"] } }),
    );
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-5-5",
      providerOptions: {
        extraArgs: { chrome: null, settings: settingsPath },
      },
    });

    await session.startTurn("hello");

    const options = queryFactory.mock.calls[0]?.[0].options;
    expect(options?.extraArgs).toEqual({ chrome: null });
    expect(options?.settings).toEqual({
      env: { ENABLE_TOOL_SEARCH: "false" },
      permissions: { deny: ["Monitor"] },
      fastMode: false,
    });
    await session.close();
    await fs.rm(settingsDir, { recursive: true, force: true });
  });

  test("keeps a thread brought in from a folder asking before it acts, with no file rewind", async () => {
    const { queryFactory, queryMock } = createQueryMock();
    const setPermissionMode = vi.fn(async () => undefined);
    Object.assign(queryMock, { setPermissionMode });
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      modeId: "bypassPermissions",
      importHold: { since: "2026-12-08T00:00:00.000Z", modeId: "default" },
    });

    await session.startTurn("hello");

    // It launches in Always Ask whatever mode is stored, and refuses any other, including the
    // switch the provider makes itself when a plan is approved.
    expect(queryFactory.mock.calls[0]?.[0].options).toMatchObject({ permissionMode: "default" });
    await expect(session.setMode("acceptEdits")).rejects.toThrow(ImportHoldError);
    await expect(session.revertFiles?.({ messageId: "message-1" })).rejects.toThrow(
      ImportHoldError,
    );
    // Lifting the hold reaches the live session without a reload; files stay unrewindable.
    session.liftImportHold?.({ since: "2026-12-08T00:00:00.000Z", at: "2026-12-09T00:00:00.000Z" });
    await session.setMode("acceptEdits");
    expect(setPermissionMode).toHaveBeenCalledWith("acceptEdits");
    await expect(session.revertFiles?.({ messageId: "message-1" })).rejects.toThrow(
      ImportHoldError,
    );
    await session.close();
  });

  test("launches a tool-less thread with no route to any tool", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      modeId: "bypassPermissions",
      toolAccess: "none",
      mcpServers: { custom: { type: "stdio", command: "custom-mcp" } },
      providerOptions: {
        allowedTools: ["Bash"],
        extraArgs: { "mcp-config": "/tmp/extra.json" },
      },
    });

    await session.startTurn("hello");

    const options = queryFactory.mock.calls[0]?.[0].options;
    expect(options).toMatchObject({
      tools: [],
      mcpServers: {},
      strictMcpConfig: true,
      plugins: [],
      skills: [],
      settingSources: [],
      permissionMode: "default",
      allowDangerouslySkipPermissions: false,
    });
    expect(options?.allowedTools).toBeUndefined();
    expect(options?.extraArgs).toBeUndefined();
    expect(options?.agents).toBeUndefined();
    // claude.ai account connectors are MCP servers that mcpServers does not list.
    expect(options?.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    await expect(
      options?.canUseTool?.("Bash", { command: "ls" }, {
        signal: new AbortController().signal,
        toolUseID: "tool-1",
      } as Parameters<NonNullable<typeof options.canUseTool>>[2]),
    ).resolves.toMatchObject({ behavior: "deny" });
    await expect(session.setMode("bypassPermissions")).rejects.toThrow("without tools");
    await session.close();
  });

  test("a lean internal call sends only its own system prompt, unless the command adds arguments", async () => {
    const launch = async (
      runtimeSettings?: ConstructorParameters<typeof ClaudeAgentClient>[0]["runtimeSettings"],
      requireNoTools = false,
    ) => {
      const { queryFactory } = createQueryMock();
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
        runtimeSettings,
      });
      const session = await client.createSession({
        provider: "claude",
        cwd: process.cwd(),
        internal: true,
        ...(requireNoTools ? { toolAccess: "none" as const } : { leanMetadata: true }),
        systemPrompt: requireNoTools ? "Read only." : "Write titles.",
      });
      try {
        await session.startTurn("hello");
        return queryFactory.mock.calls[0]?.[0].options;
      } finally {
        await session.close();
      }
    };

    // An explicit restriction must stop the query even for an internal session.
    await expect(
      launch({ command: { mode: "append", args: ["--profile", "work"] } }, true),
    ).resolves.toBeUndefined();
    expect(await launch()).toMatchObject({
      systemPrompt: "Write titles.",
      tools: [],
      settingSources: [],
    });
    const fallback = await launch({ command: { mode: "append", args: ["--profile", "work"] } });
    expect(fallback?.systemPrompt).toMatchObject({ type: "preset", preset: "claude_code" });
    expect(fallback?.tools).toBeUndefined();
  });

  test("keeps inline extraArgs settings JSON for internal agents", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      internal: true,
      providerOptions: {
        extraArgs: { settings: '{"env":{"ENABLE_TOOL_SEARCH":"false"}}' },
      },
    });

    await session.startTurn("hello");

    const options = queryFactory.mock.calls[0]?.[0].options;
    expect(options?.extraArgs).toEqual({});
    expect(options?.settings).toEqual({
      env: { ENABLE_TOOL_SEARCH: "false" },
      disableAllHooks: true,
    });
    await session.close();
  });

  test("lists fast mode only for supported Opus models", async () => {
    const client = new ClaudeAgentClient({ logger, resolveBinary: async () => "/test/claude/bin" });

    await expect(
      client.listFeatures({
        provider: "claude",
        cwd: process.cwd(),
        model: "claude-opus-4-8",
      }),
    ).resolves.toEqual([expect.objectContaining({ id: "fast_mode", value: false })]);

    await expect(
      client.listFeatures({
        provider: "claude",
        cwd: process.cwd(),
        model: "claude-opus-4-8[1m]",
      }),
    ).resolves.toEqual([expect.objectContaining({ id: "fast_mode", value: false })]);

    await expect(
      client.listFeatures({
        provider: "claude",
        cwd: process.cwd(),
        model: "claude-opus-4-8-20260101",
      }),
    ).resolves.toEqual([expect.objectContaining({ id: "fast_mode", value: false })]);

    await expect(
      client.listFeatures({
        provider: "claude",
        cwd: process.cwd(),
        model: "claude-opus-5",
      }),
    ).resolves.toEqual([expect.objectContaining({ id: "fast_mode", value: false })]);

    await expect(
      client.listFeatures({
        provider: "claude",
        cwd: process.cwd(),
        model: "openrouter/anthropic/claude-opus-4-8",
      }),
    ).resolves.toEqual([]);

    await expect(
      client.listFeatures({
        provider: "claude",
        cwd: process.cwd(),
        model: "claude-sonnet-5",
      }),
    ).resolves.toEqual([]);

    await expect(
      client.listFeatures({
        provider: "claude",
        cwd: process.cwd(),
        model: "claude-sonnet-4-6",
      }),
    ).resolves.toEqual([]);
  });

  test("passes initial fast mode through Claude flag settings", async () => {
    const { queryFactory, queryMock } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
      featureValues: { fast_mode: true },
    });

    await expect(
      (
        session as unknown as {
          ensureQuery(): Promise<unknown>;
        }
      ).ensureQuery(),
    ).resolves.toBeDefined();

    expect(queryFactory.mock.calls[0]?.[0].options.settings).toMatchObject({ fastMode: true });
    expect(queryMock.applyFlagSettings).toHaveBeenCalledWith({ fastMode: true });

    await session.close();
  });

  async function captureSdkUserMessage(prompt: AgentPromptInput): Promise<SDKUserMessage> {
    const { queryFactory, queryMock } = createQueryMock();
    let resolveSent: ((message: SDKUserMessage) => void) | null = null;
    const sent = new Promise<SDKUserMessage>((resolve) => {
      resolveSent = resolve;
    });
    queryFactory.mockImplementation((input: { prompt: AsyncIterable<SDKUserMessage> }) => {
      void (async () => {
        for await (const message of input.prompt) {
          resolveSent?.(message);
          break;
        }
      })();
      return queryMock;
    });
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd() });
    try {
      await session.startTurn(prompt);
      return await sent;
    } finally {
      await session.close();
    }
  }

  const issueAttachment: AgentAttachment = {
    type: "forge_issue",
    mimeType: "application/paseo-forge-issue",
    forge: "github",
    number: 12,
    title: "Fake issue for QA",
    url: "https://example.invalid/acme/app/issues/12",
    body: "This is an attached issue body.",
  };

  // Claude Code expands a slash command only when it is the last content block of the user
  // message, so an auto-attached issue or a pasted screenshot must not be appended after it.
  test("sends a typed slash command last when an attachment follows it", async () => {
    const message = await captureSdkUserMessage(
      buildAgentPrompt("/hello please", undefined, [issueAttachment]),
    );

    expect(message.message.content).toEqual([
      { type: "text", text: renderPromptAttachmentAsText(issueAttachment) },
      { type: "text", text: "/hello please" },
    ]);
  });

  test("sends a typed slash command last when an image follows it", async () => {
    const message = await captureSdkUserMessage(
      buildAgentPrompt("/hello please", [{ data: "aGk=", mimeType: "image/png" }], undefined),
    );

    expect(message.message.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
      { type: "text", text: "/hello please" },
    ]);
  });

  test("keeps typed text before attachments when it is not a slash command", async () => {
    const message = await captureSdkUserMessage(
      buildAgentPrompt("please look at this issue", undefined, [issueAttachment]),
    );

    expect(message.message.content).toEqual([
      { type: "text", text: "please look at this issue" },
      { type: "text", text: renderPromptAttachmentAsText(issueAttachment) },
    ]);
  });

  test("moves the typed slash command, not an attachment that reads like one", async () => {
    const chatHistory: AgentAttachment = {
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      text: "/earlier command quoted from another chat",
    };
    const message = await captureSdkUserMessage(
      buildAgentPrompt("/hello please", undefined, [chatHistory, issueAttachment]),
    );

    expect(message.message.content).toEqual([
      { type: "text", text: chatHistory.text },
      { type: "text", text: renderPromptAttachmentAsText(issueAttachment) },
      { type: "text", text: "/hello please" },
    ]);
  });

  test("maps Ultracode to xhigh effort and Claude ultracode settings", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
      thinkingOptionId: "ultracode",
    });

    await expect(session.startTurn("hello")).resolves.toEqual({
      turnId: expect.stringMatching(/^foreground-turn-/),
    });

    expect(queryFactory.mock.calls[0]?.[0].options).toMatchObject({
      effort: "xhigh",
      thinking: { type: "adaptive", display: "summarized" },
      settings: { ultracode: true },
    });

    await session.close();
  });

  test("disables Claude hooks for internal agents only", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const internalSession = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      internal: true,
    });
    const userSession = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    await internalSession.startTurn("hello");
    await userSession.startTurn("hello");

    expect(queryFactory.mock.calls[0]?.[0].options.settings).toMatchObject({
      disableAllHooks: true,
    });
    expect(queryFactory.mock.calls[1]?.[0].options.settings).toBeUndefined();

    await internalSession.close();
    await userSession.close();
  });

  // Without a pool, every combination is launched exactly as before memory pools existed.
  test("a memory pool adds its folder to each launch setting combination and changes nothing else", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-memory-pool-"));
    try {
      const paseoHome = path.join(root, "home");
      const cwd = path.join(root, "project");
      await fs.mkdir(cwd);
      const userSettings = path.join(root, "settings.json");
      await fs.writeFile(userSettings, JSON.stringify({ env: { ENABLE_TOOL_SEARCH: "false" } }));
      const ownMemory = path.join(root, "own-memory.json");
      await fs.writeFile(ownMemory, JSON.stringify({ autoMemoryDirectory: "/owner/notes" }));
      const pool = await claudeMemoryPoolDirectory({ paseoHome, pool: "team", cwd });
      const sonnet = "claude-sonnet-4-6";
      const opus = "claude-opus-4-8";
      const cases = [
        {
          name: "a model without fast mode",
          config: { model: sonnet },
          today: { settings: undefined, extraArgs: undefined },
          pooled: { settings: { autoMemoryDirectory: pool }, extraArgs: undefined },
        },
        {
          name: "fast mode on",
          config: { model: opus, featureValues: { fast_mode: true } },
          today: { settings: { fastMode: true }, extraArgs: undefined },
          pooled: { settings: { fastMode: true, autoMemoryDirectory: pool }, extraArgs: undefined },
        },
        {
          name: "fast mode off",
          config: { model: opus },
          today: { settings: { fastMode: false }, extraArgs: undefined },
          pooled: {
            settings: { fastMode: false, autoMemoryDirectory: pool },
            extraArgs: undefined,
          },
        },
        {
          name: "ultracode",
          config: { model: opus, thinkingOptionId: "ultracode" },
          today: { settings: { fastMode: false, ultracode: true }, extraArgs: undefined },
          pooled: {
            settings: { fastMode: false, ultracode: true, autoMemoryDirectory: pool },
            extraArgs: undefined,
          },
        },
        {
          name: "an internal agent",
          config: { model: sonnet, internal: true },
          today: { settings: { disableAllHooks: true }, extraArgs: undefined },
          pooled: { settings: { disableAllHooks: true }, extraArgs: undefined },
        },
        {
          name: "the user's settings option",
          config: {
            model: sonnet,
            providerOptions: { settings: { permissions: { deny: ["X"] } } },
          },
          today: { settings: { permissions: { deny: ["X"] } }, extraArgs: undefined },
          pooled: {
            settings: { permissions: { deny: ["X"] }, autoMemoryDirectory: pool },
            extraArgs: undefined,
          },
        },
        {
          name: "the user's --settings alone",
          config: { model: sonnet, providerOptions: { extraArgs: { settings: userSettings } } },
          today: { settings: undefined, extraArgs: { settings: userSettings } },
          pooled: {
            settings: { env: { ENABLE_TOOL_SEARCH: "false" }, autoMemoryDirectory: pool },
            extraArgs: {},
          },
        },
        {
          name: "the user's --settings with fast mode",
          config: { model: opus, providerOptions: { extraArgs: { settings: userSettings } } },
          today: {
            settings: { env: { ENABLE_TOOL_SEARCH: "false" }, fastMode: false },
            extraArgs: {},
          },
          pooled: {
            settings: {
              env: { ENABLE_TOOL_SEARCH: "false" },
              fastMode: false,
              autoMemoryDirectory: pool,
            },
            extraArgs: {},
          },
        },
        {
          name: "the user's own memory folder",
          config: { model: sonnet, providerOptions: { extraArgs: { settings: ownMemory } } },
          today: { settings: undefined, extraArgs: { settings: ownMemory } },
          pooled: { settings: undefined, extraArgs: { settings: ownMemory } },
        },
        {
          name: "the user's own memory folder with fast mode",
          config: { model: opus, providerOptions: { extraArgs: { settings: ownMemory } } },
          today: {
            settings: { autoMemoryDirectory: "/owner/notes", fastMode: false },
            extraArgs: {},
          },
          pooled: {
            settings: { autoMemoryDirectory: "/owner/notes", fastMode: false },
            extraArgs: {},
          },
        },
      ];
      type LaunchConfig = Omit<
        Parameters<ClaudeAgentClient["createSession"]>[0],
        "provider" | "cwd"
      >;
      async function launch(config: LaunchConfig, memoryPool?: string) {
        const { queryFactory } = createQueryMock();
        const session = await new ClaudeAgentClient({
          logger,
          queryFactory,
          resolveBinary: async () => "/test/claude/bin",
          paseoHome,
          ...(memoryPool ? { runtimeSettings: { memoryPool } } : {}),
        }).createSession({ provider: "claude", cwd, ...config });
        try {
          await session.startTurn("hello");
          const { settings, extraArgs } = queryFactory.mock.calls[0]![0].options;
          return { settings, extraArgs };
        } finally {
          await session.close();
        }
      }

      for (const { name, config, today } of cases) {
        expect(await launch(config), name).toEqual(today);
      }
      await expect(fs.stat(path.join(paseoHome, "memory-pools"))).rejects.toThrow();
      // A thread without tools launches with fixed settings that drop a memory folder, so the
      // pool makes no folder for it and its launch is the same with or without the pool.
      const toolLess = { model: sonnet, toolAccess: "none" as const };
      expect(await launch(toolLess, "team")).toEqual(await launch(toolLess));
      await expect(fs.stat(path.join(paseoHome, "memory-pools"))).rejects.toThrow();
      for (const { name, config, pooled } of cases) {
        expect(await launch(config, "team"), name).toEqual(pooled);
      }
      const poolStats = await fs.stat(pool);
      expect(poolStats.isDirectory()).toBe(true);
      if (process.platform !== "win32") expect(poolStats.mode & 0o777).toBe(0o700);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // The first return path merges the pool over the settings option. That option accepts only
  // permissions and sandbox, so no memory folder of the user's can reach it to be overridden.
  test("a user's settings option cannot name a memory folder for the pool to override", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-memory-option-"));
    try {
      const paseoHome = path.join(root, "home");
      const { queryFactory } = createQueryMock();
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
        paseoHome,
        runtimeSettings: { memoryPool: "team" },
      });
      await expect(
        client.createSession({
          provider: "claude",
          cwd: root,
          providerOptions: { settings: { autoMemoryDirectory: "/owner/notes" } },
        }),
      ).rejects.toThrow(ProviderOptionsValidationError);
      await expect(fs.stat(path.join(paseoHome, "memory-pools"))).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("checks the session's own Claude config folder before keeping built-in skills", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-builtins-"));
    try {
      const userHome = path.join(root, "home");
      const cwd = path.join(root, "project");
      const configDir = path.join(root, "account");
      await fs.mkdir(userHome, { recursive: true });
      await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
      vi.spyOn(nodeOs, "homedir").mockReturnValue(userHome);
      // A plugin under the account's config folder claims "simplify" after launch.
      const plugin = path.join(configDir, "plugins/marketplaces/market/plugins/p/skills/s");
      await fs.mkdir(plugin, { recursive: true });
      await fs.writeFile(
        path.join(plugin, "SKILL.md"),
        "---\nname: simplify\ndescription: t\n---\nT",
      );
      // A plugin command in the same folder claims "claude-api".
      const commands = path.join(configDir, "plugins/marketplaces/market/plugins/p/commands");
      await fs.mkdir(commands, { recursive: true });
      await fs.writeFile(path.join(commands, "claude-api.md"), "Call the API");
      const { queryFactory } = createQueryMock();
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const session = await client.createSession(
        {
          provider: "claude",
          cwd,
          skillSnapshot: {
            capturedAt: "now",
            provider: "claude",
            skills: [],
            builtins: ["claude-api", "dataviz", "simplify"],
          },
        },
        { env: { CLAUDE_CONFIG_DIR: configDir } },
      );

      await session.startTurn("hello");

      expect(queryFactory.mock.calls[0]?.[0].options.skills).toEqual(["dataviz"]);
      await session.close();
    } finally {
      vi.restoreAllMocks();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("starts a new CLI with changed skills only once that stops no background work", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-skill-refresh-"));
    try {
      const userHome = path.join(root, "home");
      const cwd = path.join(root, "project");
      await fs.mkdir(userHome, { recursive: true });
      await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
      vi.spyOn(nodeOs, "homedir").mockReturnValue(userHome);
      const { queryFactory } = createQueryMock();
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const session = await client.createSession(
        {
          provider: "claude",
          cwd,
          skillSnapshot: { capturedAt: "launch", provider: "claude", skills: [] },
        },
        {
          env: {
            CLAUDE_CONFIG_DIR: path.join(root, "account"),
            VORTEO_CLAUDE_SIGN_IN: "full",
          },
        },
      );
      const internals = session as unknown as {
        ensureQuery(): Promise<unknown>;
        restartForChangedSkills(): Promise<void>;
        runtimeSafety: { observe(message: unknown): void };
      };
      await internals.ensureQuery();
      internals.runtimeSafety.observe({
        type: "system",
        subtype: "init",
        claude_code_version: "2.1.330",
      });
      internals.runtimeSafety.observe({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "monitor" }],
      });

      await session.refreshSkills?.({
        capturedAt: "later",
        provider: "claude",
        skills: [],
        builtins: ["dataviz"],
      });
      await internals.restartForChangedSkills();
      await internals.ensureQuery();
      expect(queryFactory).toHaveBeenCalledTimes(1);

      internals.runtimeSafety.observe({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
      });
      internals.runtimeSafety.observe({
        type: "system",
        subtype: "task_notification",
        task_id: "monitor",
      });
      await internals.restartForChangedSkills();
      await internals.ensureQuery();
      expect(queryFactory.mock.calls.map((call) => call[0].options.skills)).toEqual([
        [],
        ["dataviz"],
      ]);
      await session.close();
    } finally {
      vi.restoreAllMocks();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test.each(["account copy", "conflicting account selector"])(
    "checks moved thread skills against the Claude SDK account: %s",
    async (scenario) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-moved-skills-"));
      vi.stubEnv("HOME", root);
      try {
        const cwd = path.join(root, "project");
        const configDir = path.join(root, "account");
        const conflict = scenario === "conflicting account selector";
        const accountSkill = path.join(configDir, "skills", "moved-example");
        const skill = conflict
          ? path.join(cwd, ".claude", "skills", "moved-example")
          : accountSkill;
        await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
        await fs.mkdir(skill, { recursive: true });
        await fs.writeFile(
          path.join(skill, "SKILL.md"),
          "---\nname: moved-example\ndescription: test\n---\nTest",
        );
        const { hash } = await readPackage(skill);
        if (conflict) {
          await fs.mkdir(accountSkill, { recursive: true });
          await fs.writeFile(
            path.join(accountSkill, "SKILL.md"),
            "---\nname: other-name\ndescription: test\n---\nDifferent content",
          );
        }
        const { launches, queryFactory } = createQueryMock();
        const client = new ClaudeAgentClient({
          logger,
          queryFactory,
          resolveBinary: async () => path.join(root, "mock-claude"),
        });
        const config: AgentSessionConfig = {
          provider: "claude",
          cwd,
          skillSnapshot: {
            capturedAt: "now",
            provider: "claude",
            skills: [
              {
                identity: "moved-example",
                name: "moved-example",
                path: path.join(root, "previous-host", "moved-example"),
                sha256: hash,
              },
            ],
          },
        };
        if (conflict) {
          config.profileLaunch = {
            profile: {
              id: "selected",
              name: "Selected",
              provider: "claude",
              skillPolicy: { mode: "selected", skills: ["moved-example"] },
            },
          };
        }
        const session = await client.createSession(config, {
          env: { CLAUDE_CONFIG_DIR: configDir },
        });
        try {
          if (conflict) {
            await expect(session.startTurn("Use the saved skill selection")).rejects.toMatchObject({
              code: "ambiguous_skill",
            });
            expect(launches).toHaveLength(0);
          } else {
            await session.startTurn("Use the saved skill selection");
            expect(launches[0]?.options.skills).toEqual(["moved-example"]);
          }
        } finally {
          await session.close();
        }
      } finally {
        vi.unstubAllEnvs();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  test("turns Claude thinking off without retaining an effort level", async () => {
    const { queryFactory, launches } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-sonnet-5",
      thinkingOptionId: "off",
    });

    await expect(session.startTurn("hello")).resolves.toEqual({
      turnId: expect.stringMatching(/^foreground-turn-/),
    });

    expect(launches[0]?.options.thinking).toEqual({ type: "disabled" });
    expect(launches[0]?.options).not.toHaveProperty("effort");

    await session.close();
  });

  test("pushes a steer into the exact active Claude query without starting another turn", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    try {
      const { turnId } = await session.startTurn("first turn");
      const input = queryFactory.mock.calls[0]?.[0].prompt as AsyncIterable<SDKUserMessage>;
      const iterator = input[Symbol.asyncIterator]();
      await expect(iterator.next()).resolves.toMatchObject({ value: { type: "user" } });

      const admission = await session.steerActiveTurn?.("same turn follow-up", {
        expectedTurnId: turnId,
        clientMessageId: "steer-client-id",
      });
      expect(admission).toEqual({ status: "accepted", providerMessageId: expect.any(String) });
      if (admission?.status !== "accepted") throw new Error("Expected steer admission");
      await expect(iterator.next()).resolves.toMatchObject({
        value: {
          type: "user",
          priority: "next",
          uuid: admission.providerMessageId,
          message: { content: [{ type: "text", text: "same turn follow-up" }] },
        },
      });
      expect(events.filter((event) => event.type === "turn_started")).toHaveLength(1);

      await expect(
        session.steerActiveTurn?.("/rewind submitted-message-id", { expectedTurnId: turnId }),
      ).resolves.toEqual({ status: "unavailable" });
      let rewindReachedLiveInput = false;
      void iterator.next().then(() => {
        rewindReachedLiveInput = true;
        return undefined;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(rewindReachedLiveInput).toBe(false);
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("a human steer supersedes blocking permissions until Claude reads it", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
    const internal = session as unknown as {
      handlePermissionRequest(
        name: string,
        input: Record<string, unknown>,
        options: Record<string, unknown>,
      ): Promise<PermissionResult>;
      translateMessageToEvents(message: SDKMessage): Promise<AgentStreamEvent[]>;
    };

    try {
      const { turnId } = await session.startTurn("first turn");
      const input = queryFactory.mock.calls[0]?.[0].prompt as AsyncIterable<SDKUserMessage>;
      const iterator = input[Symbol.asyncIterator]();
      await iterator.next();

      const firstPermission = internal.handlePermissionRequest(
        "ExitPlanMode",
        { plan: "First plan" },
        { toolUseID: "tool-1" },
      );
      expect(session.getPendingPermissions()).toHaveLength(1);

      await expect(
        session.steerActiveTurn?.("review this instead", {
          expectedTurnId: turnId,
          clearPendingPermissions: true,
        }),
      ).resolves.toEqual({ status: "accepted", providerMessageId: expect.any(String) });
      await expect(firstPermission).resolves.toMatchObject({
        behavior: "deny",
        interrupt: undefined,
        message: expect.stringContaining("message instead of approving"),
      });

      const steer = await iterator.next();
      const steerUuid = steer.value?.uuid;
      expect(steerUuid).toEqual(expect.any(String));

      await expect(
        internal.handlePermissionRequest(
          "Write",
          { file_path: "SECOND.md" },
          { toolUseID: "tool-2" },
        ),
      ).resolves.toMatchObject({ behavior: "deny", interrupt: undefined });

      await internal.translateMessageToEvents({
        type: "command_lifecycle",
        command_uuid: steerUuid,
        state: "started",
      } as unknown as SDKMessage);
      const laterPermission = internal.handlePermissionRequest(
        "Write",
        { file_path: "LATER.md" },
        { toolUseID: "tool-3" },
      );
      expect(session.getPendingPermissions()).toHaveLength(1);
      const requestId = session.getPendingPermissions()[0]!.id;
      await session.respondToPermission(requestId, { behavior: "deny", message: "test cleanup" });
      await expect(laterPermission).resolves.toMatchObject({ behavior: "deny" });
    } finally {
      await session.close();
    }
  });

  test("a non-human steer leaves a pending permission for the user", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
    const internal = session as unknown as {
      handlePermissionRequest(
        name: string,
        input: Record<string, unknown>,
        options: Record<string, unknown>,
      ): Promise<PermissionResult>;
    };

    try {
      const { turnId } = await session.startTurn("first turn");
      const permission = internal.handlePermissionRequest("Write", {}, { toolUseID: "tool-1" });
      await expect(
        session.steerActiveTurn?.("system notification", { expectedTurnId: turnId }),
      ).resolves.toEqual({ status: "accepted", providerMessageId: expect.any(String) });
      expect(session.getPendingPermissions()).toHaveLength(1);
      const requestId = session.getPendingPermissions()[0]!.id;
      await session.respondToPermission(requestId, { behavior: "deny", message: "test cleanup" });
      await expect(permission).resolves.toMatchObject({ behavior: "deny" });
    } finally {
      await session.close();
    }
  });

  test.each([
    ["supported model", "claude-opus-4-8", { type: "disabled" }, undefined],
    ["Mythos 5.1", "claude-mythos-5-1", { type: "adaptive", display: "summarized" }, "high"],
    ["Opus 5", "claude-opus-5", { type: "disabled" }, undefined],
    ["unsupported model", "claude-fable-5", { type: "adaptive", display: "summarized" }, "high"],
    ["custom model", "openrouter/anthropic/claude-opus-4-8", undefined, undefined],
    ["provider default", null, undefined, undefined],
  ])("reconciles Off when switching to a %s", async (_label, modelId, thinking, effort) => {
    const { queryFactory, launches } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-sonnet-5",
      thinkingOptionId: "off",
    });

    await session.setModel?.(modelId);
    await session.startTurn("hello");

    expect(launches.at(-1)?.options.thinking).toEqual(thinking);
    expect(launches.at(-1)?.options.effort).toBe(effort);

    await session.close();
  });

  test("rejects disabled thinking when the active model does not support it", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-fable-5",
    });

    await expect(session.setThinkingOption?.("off")).rejects.toThrow(
      "Thinking option 'off' is not available for model 'claude-fable-5'",
    );

    await session.close();
  });

  test("rejects disabled thinking on Sonnet 5.5, which only runs with adaptive thinking", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-sonnet-5-5",
    });

    await expect(session.setThinkingOption?.("off")).rejects.toThrow(
      "Thinking option 'off' is not available for model 'claude-sonnet-5-5'",
    );

    await session.close();
  });

  test("rejects an initial disabled-thinking config for an unsupported model", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });

    await expect(
      client.createSession({
        provider: "claude",
        cwd: process.cwd(),
        model: "claude-fable-5",
        thinkingOptionId: "off",
      }),
    ).rejects.toThrow("Thinking option 'off' is not available for model 'claude-fable-5'");
  });

  test.each([
    { list: "no longer offers it", off: false, saved: "high", thinking: "adaptive" },
    { list: "still offers it", off: true, saved: "off", thinking: "disabled" },
    { list: "has not loaded", off: null, saved: "off", thinking: "adaptive" },
  ])("a saved thread at Off opens when its model's list $list", async (row) => {
    const model = "claude-opus-7-1";
    if (row.off !== null)
      indexDiscoveredClaudeModels([
        { value: model, displayName: "Opus", description: "", supportsThinkingOff: row.off },
      ]);
    const { queryFactory, launches } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.resumeSession(
      { provider: "claude", sessionId: "saved-session" },
      { cwd: process.cwd(), model, thinkingOptionId: "off" },
    );
    const levels: unknown[] = [];
    session.subscribe((event) => {
      if (event.type === "thinking_option_changed") levels.push(event.thinkingOptionId);
    });
    try {
      // Opening the command menu starts Claude; the message then uses the same process.
      await (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();
      await session.startTurn("hello");

      expect(launches).toHaveLength(1);
      expect(launches[0]?.options.thinking).toMatchObject({ type: row.thinking });
      expect(levels).toEqual(row.saved === "off" ? [] : [row.saved]);
    } finally {
      await session.close();
      resetClaudeDiscoveryCache();
    }
  });

  test("returns a next-turn notice when changing Claude thinking during an active turn", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
    });

    await expect(session.startTurn("hello")).resolves.toEqual({
      turnId: expect.stringMatching(/^foreground-turn-/),
    });

    await expect(session.setThinkingOption?.("ultracode")).resolves.toEqual({
      type: "warning",
      message: "Thinking level applies next turn",
    });

    await session.close();
  });

  describe("Claude in Chrome toggle", () => {
    afterEach(() => {
      chromeBridge.installed = false;
    });

    test("is offered only when the Chrome bridge is installed", async () => {
      const client = new ClaudeAgentClient({
        logger,
        resolveBinary: async () => "/test/claude/bin",
      });
      const config = { provider: "claude", cwd: process.cwd(), model: "claude-sonnet-5" } as const;

      await expect(client.listFeatures(config)).resolves.toEqual([]);

      chromeBridge.installed = true;
      await expect(client.listFeatures(config)).resolves.toEqual([
        expect.objectContaining({ id: "chrome", value: false }),
      ]);
    });

    test("launches without --chrome unless the thread opts in", async () => {
      chromeBridge.installed = true;
      const { queryFactory } = createQueryMock();
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

      await (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();

      expect(queryFactory.mock.calls[0]?.[0].options.extraArgs?.chrome).toBeUndefined();
      await session.close();
    });

    test("passes --chrome when created with the feature on, keeping other arguments", async () => {
      chromeBridge.installed = true;
      const { queryFactory } = createQueryMock();
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const session = await client.createSession({
        provider: "claude",
        cwd: process.cwd(),
        featureValues: { chrome: true },
        providerOptions: { extraArgs: { debug: null } },
      });

      await (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();

      expect(queryFactory.mock.calls[0]?.[0].options.extraArgs).toEqual({
        debug: null,
        chrome: null,
      });
      await session.close();
    });

    test("restarts the CLI with --chrome after the toggle is turned on", async () => {
      chromeBridge.installed = true;
      const { queryFactory } = createQueryMock();
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
      const ensureQuery = () =>
        (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();

      await ensureQuery();
      await session.setFeature?.("chrome", true);
      await ensureQuery();

      expect(queryFactory).toHaveBeenCalledTimes(2);
      expect(queryFactory.mock.calls[1]?.[0].options.extraArgs).toMatchObject({ chrome: null });
      expect(session.features).toEqual([expect.objectContaining({ id: "chrome", value: true })]);
      await session.close();
    });

    test("refuses to turn on without the Chrome bridge", async () => {
      const client = new ClaudeAgentClient({
        logger,
        queryFactory: createQueryMock().queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

      await expect(session.setFeature?.("chrome", true)).rejects.toThrow(/not set up/);
      await session.close();
    });
  });

  test("toggles fast mode on the active query without restarting it", async () => {
    const { queryFactory, queryMock } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
    });

    await (
      session as unknown as {
        ensureQuery(): Promise<unknown>;
      }
    ).ensureQuery();
    await session.setFeature?.("fast_mode", true);

    expect(queryFactory).toHaveBeenCalledTimes(1);
    expect(queryMock.applyFlagSettings).toHaveBeenLastCalledWith({ fastMode: true });
    expect(queryMock.close).not.toHaveBeenCalled();
    expect(queryMock.return).not.toHaveBeenCalled();

    await session.close();
  });
});

describe("normalizeClaudeAskUserQuestionUpdatedInput", () => {
  test("marks Claude AskUserQuestion options as allowing other answers", () => {
    expect(
      normalizeClaudeAskUserQuestionRequestInput("AskUserQuestion", {
        questions: [
          {
            question: "Which provider should I use?",
            header: "Provider",
            options: [
              { label: "Claude", description: "Use Claude Code" },
              { label: "Codex", description: "Use Codex" },
            ],
            multiSelect: false,
          },
        ],
      }),
    ).toEqual({
      questions: [
        {
          question: "Which provider should I use?",
          header: "Provider",
          options: [
            { label: "Claude", description: "Use Claude Code" },
            { label: "Codex", description: "Use Codex" },
          ],
          multiSelect: false,
          allowOther: true,
        },
      ],
    });
  });

  test("maps frontend header-keyed answers to Claude question text keys", () => {
    expect(
      normalizeClaudeAskUserQuestionUpdatedInput(
        {
          questions: [
            {
              question: "Which provider should I use?",
              header: "Provider",
              options: [],
              multiSelect: false,
            },
          ],
          answers: { Provider: "Claude" },
        },
        undefined,
      ),
    ).toEqual({
      questions: [
        {
          question: "Which provider should I use?",
          header: "Provider",
          options: [],
          multiSelect: false,
        },
      ],
      answers: { "Which provider should I use?": "Claude" },
    });
  });

  test("uses fallback request questions when response only includes answers", () => {
    expect(
      normalizeClaudeAskUserQuestionUpdatedInput(
        {
          answers: { Provider: "Codex" },
        },
        {
          questions: [
            {
              question: "Which provider should I use?",
              header: "Provider",
              options: [],
              multiSelect: false,
            },
          ],
        },
      ),
    ).toEqual({
      questions: [
        {
          question: "Which provider should I use?",
          header: "Provider",
          options: [],
          multiSelect: false,
        },
      ],
      answers: { "Which provider should I use?": "Codex" },
    });
  });

  test("respondToPermission preserves full question input when UI returns answers-only payload", async () => {
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    const request = {
      id: "permission-question-1",
      provider: "claude",
      name: "AskUserQuestion",
      kind: "question",
      input: {
        questions: [
          {
            question: "Which provider should I use?",
            header: "Provider",
            options: [],
            multiSelect: false,
          },
        ],
      },
    };

    const resultPromise = new Promise<unknown>((resolve, reject) => {
      (
        session as unknown as {
          pendingPermissions: Map<
            string,
            {
              request: typeof request;
              resolve: (value: unknown) => void;
              reject: (error: Error) => void;
            }
          >;
        }
      ).pendingPermissions.set(request.id, {
        request,
        resolve,
        reject,
      });
    });

    try {
      await session.respondToPermission(request.id, {
        behavior: "allow",
        updatedInput: {
          answers: { Provider: "Claude" },
        },
      });

      await expect(resultPromise).resolves.toEqual({
        behavior: "allow",
        updatedInput: {
          questions: [
            {
              question: "Which provider should I use?",
              header: "Provider",
              options: [],
              multiSelect: false,
            },
          ],
          answers: { "Which provider should I use?": "Claude" },
        },
        updatedPermissions: undefined,
      });
    } finally {
      await session.close();
    }
  });

  test("denying a plan leaves the plan readable in the timeline", async () => {
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    const request = {
      id: "permission-plan-1",
      provider: "claude",
      name: "ExitPlanMode",
      kind: "plan",
      input: { plan: "Ship the thing" },
    };

    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));

    new Promise<unknown>((resolve, reject) => {
      (
        session as unknown as {
          pendingPermissions: Map<
            string,
            {
              request: typeof request;
              resolve: (value: unknown) => void;
              reject: (error: Error) => void;
            }
          >;
        }
      ).pendingPermissions.set(request.id, { request, resolve, reject });
    }).catch(() => undefined);

    try {
      await session.respondToPermission(request.id, {
        behavior: "deny",
        message: "The user answered with a message instead of approving.",
      });

      const planRow = events.find(
        (event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.name === "plan_approval",
      );
      expect(planRow).toBeDefined();
      const item = (planRow as { item: Extract<AgentTimelineItem, { type: "tool_call" }> }).item;
      expect(item.detail).toEqual({ type: "plan", text: "Ship the thing" });
      expect(item.metadata).toMatchObject({ approved: false });
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("respondToPermission maps other answer text back to Claude question keys", async () => {
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    const request = {
      id: "permission-question-2",
      provider: "claude",
      name: "AskUserQuestion",
      kind: "question",
      input: normalizeClaudeAskUserQuestionRequestInput("AskUserQuestion", {
        questions: [
          {
            question: "Which provider should I use?",
            header: "Provider",
            options: [
              { label: "Claude", description: "Use Claude Code" },
              { label: "Codex", description: "Use Codex" },
            ],
            multiSelect: false,
          },
        ],
      }),
    };

    const resultPromise = new Promise<unknown>((resolve, reject) => {
      (
        session as unknown as {
          pendingPermissions: Map<
            string,
            {
              request: typeof request;
              resolve: (value: unknown) => void;
              reject: (error: Error) => void;
            }
          >;
        }
      ).pendingPermissions.set(request.id, {
        request,
        resolve,
        reject,
      });
    });

    try {
      await session.respondToPermission(request.id, {
        behavior: "allow",
        updatedInput: {
          answers: { Provider: "Use both" },
        },
      });

      await expect(resultPromise).resolves.toEqual({
        behavior: "allow",
        updatedInput: {
          questions: [
            {
              question: "Which provider should I use?",
              header: "Provider",
              options: [
                { label: "Claude", description: "Use Claude Code" },
                { label: "Codex", description: "Use Codex" },
              ],
              multiSelect: false,
            },
          ],
          answers: { "Which provider should I use?": "Use both" },
        },
        updatedPermissions: undefined,
      });
    } finally {
      await session.close();
    }
  });
});

describe("ClaudeAgentClient.listImportableSessions", () => {
  async function descriptorFixture(count: number) {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-errors-"));
    const projectDir = path.join(configDir, "projects", "errors");
    await fs.mkdir(projectDir, { recursive: true });
    const files: string[] = [];
    const descriptors: ImportableProviderSession[] = [];
    const logs: unknown[] = [];
    for (let index = 0; index < count; index += 1) {
      const file = path.join(projectDir, `${index}.jsonl`);
      const timestamp = new Date(Date.UTC(2026, 0, 1) + (count - index) * 1000);
      await fs.writeFile(
        file,
        JSON.stringify({
          type: "user",
          sessionId: `session-${index}`,
          cwd: "/errors",
          message: { content: `Prompt ${index}` },
        }),
      );
      await fs.utimes(file, timestamp, timestamp);
      files.push(file);
      descriptors.push({
        providerHandleId: `session-${index}`,
        cwd: "/errors",
        title: `Prompt ${index}`,
        firstPromptPreview: `Prompt ${index}`,
        lastPromptPreview: `Prompt ${index}`,
        lastActivityAt: timestamp,
      });
    }
    const options = {
      logger: pino({ level: "warn" }, { write: (line: string) => logs.push(JSON.parse(line)) }),
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
    };
    return {
      files,
      descriptors,
      logs,
      options,
      cleanup: () => fs.rm(configDir, { recursive: true, force: true }),
    };
  }

  const cannotEnforceFilePermissions = process.platform === "win32" || process.getuid?.() === 0;
  const discoveryPermissionCases = [
    { label: "project enumeration", mode: 0, deniedSuffix: "", existingSuffix: "" },
    {
      label: "candidate stat",
      mode: 0o400,
      deniedSuffix: "hidden.jsonl",
      existingSuffix: "0.jsonl",
    },
  ];
  test.skipIf(cannotEnforceFilePermissions).each(discoveryPermissionCases)(
    "logs denied $label while discovering a healthy project",
    async ({ mode, deniedSuffix }) => {
      const fixture = await descriptorFixture(1);
      const projectsRoot = path.dirname(path.dirname(fixture.files[0]!));
      const deniedProject = path.join(projectsRoot, "denied-project");
      await fs.mkdir(deniedProject);
      try {
        await fs.writeFile(path.join(deniedProject, "hidden.jsonl"), '{"type":"user"}');
        await fs.chmod(deniedProject, mode);
        const client = new ClaudeAgentClient(fixture.options);
        await expect(client.listImportableSessions({ limit: 2 })).resolves.toEqual(
          fixture.descriptors,
        );
        expect(fixture.logs).toEqual([
          expect.objectContaining({
            path: path.join(deniedProject, deniedSuffix),
            err: expect.objectContaining({ code: "EACCES" }),
            msg: "Skipping Claude session discovery path with denied access",
          }),
        ]);
      } finally {
        await fs.chmod(deniedProject, 0o700);
        await fixture.cleanup();
      }
    },
  );

  test.skipIf(cannotEnforceFilePermissions).each(discoveryPermissionCases)(
    "surfaces a provider error when $label denies discovery in every project",
    async ({ mode, deniedSuffix, existingSuffix }) => {
      const fixture = await descriptorFixture(1);
      const existingProject = path.dirname(fixture.files[0]!);
      const deniedProject = path.join(path.dirname(existingProject), "denied-project");
      await fs.mkdir(deniedProject);
      try {
        await fs.writeFile(path.join(deniedProject, "hidden.jsonl"), '{"type":"user"}');
        await fs.chmod(existingProject, mode);
        await fs.chmod(deniedProject, mode);
        const client = new ClaudeAgentClient(fixture.options);
        await expect(client.listImportableSessions({ limit: 2 })).rejects.toMatchObject({
          name: "AggregateError",
          message: expect.stringContaining("no transcripts could be discovered"),
          errors: expect.arrayContaining([
            expect.objectContaining({
              code: "EACCES",
              path: path.join(existingProject, existingSuffix),
            }),
            expect.objectContaining({
              code: "EACCES",
              path: path.join(deniedProject, deniedSuffix),
            }),
          ]),
        });
        expect(fixture.logs).toHaveLength(2);
        expect(fixture.logs).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: path.join(existingProject, existingSuffix),
              err: expect.objectContaining({ code: "EACCES" }),
            }),
            expect.objectContaining({
              path: path.join(deniedProject, deniedSuffix),
              err: expect.objectContaining({ code: "EACCES" }),
            }),
          ]),
        );
      } finally {
        await fs.chmod(existingProject, 0o700);
        await fs.chmod(deniedProject, 0o700);
        await fixture.cleanup();
      }
    },
  );

  test.skipIf(cannotEnforceFilePermissions)(
    "isolates an actual access-denied transcript while returning a healthy session",
    async () => {
      const fixture = await descriptorFixture(2);
      try {
        await fs.chmod(fixture.files[0]!, 0);
        const client = new ClaudeAgentClient(fixture.options);
        await expect(client.listImportableSessions({ limit: 2 })).resolves.toEqual([
          fixture.descriptors[1],
        ]);
        expect(fixture.logs).toEqual([
          expect.objectContaining({
            path: fixture.files[0],
            err: expect.objectContaining({ code: "EACCES" }),
            msg: "Skipping Claude transcript with unreadable import metadata",
          }),
        ]);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  test.skipIf(cannotEnforceFilePermissions)(
    "surfaces a provider error when every actual candidate is access denied",
    async () => {
      const fixture = await descriptorFixture(2);
      try {
        await Promise.all(fixture.files.map((file) => fs.chmod(file, 0)));
        const client = new ClaudeAgentClient(fixture.options);
        await expect(client.listImportableSessions({ limit: 2 })).rejects.toMatchObject({
          name: "AggregateError",
          errors: fixture.files.map((file) =>
            expect.objectContaining({ code: "EACCES", path: file }),
          ),
          message: expect.stringContaining(
            "all 2 candidate transcripts have unreadable import metadata",
          ),
        });
        expect(fixture.logs).toHaveLength(2);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  test("returns an empty listing for readable transcripts without import metadata", async () => {
    const fixture = await descriptorFixture(2);
    try {
      await Promise.all(fixture.files.map((file) => fs.writeFile(file, '{"type":"assistant"}')));
      const client = new ClaudeAgentClient(fixture.options);
      await expect(client.listImportableSessions({ limit: 2 })).resolves.toEqual([]);
      expect(fixture.logs).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  test("refreshes descriptors after append, rewrite, replacement, and deletion", async () => {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-cache-"));
    try {
      const projectDir = path.join(configDir, "projects", "changing-transcript");
      await fs.mkdir(projectDir, { recursive: true });
      const sessionFile = path.join(projectDir, "changing.jsonl");
      const initial = `${JSON.stringify({
        type: "user",
        sessionId: "changing-session",
        cwd: "/changing-project",
        message: { content: "First prompt" },
      })}\n`;
      function title(customTitle: string): string {
        return `${JSON.stringify({ type: "custom-title", customTitle })}\n`;
      }
      await fs.writeFile(sessionFile, initial + title("First title"));
      const timestamp = new Date("2026-06-01T12:00:00.000Z");
      await fs.utimes(sessionFile, timestamp, timestamp);

      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      });
      const first = await client.listImportableSessions({ limit: 1 });
      expect(first.map((session) => session.title)).toEqual(["First title"]);
      // Callers must not be able to mutate a cached descriptor, including its Date.
      first[0]!.title = "Changed by caller";
      first[0]!.lastActivityAt.setTime(0);
      const repeated = await Promise.all([
        client.listImportableSessions({ limit: 1 }),
        client.listImportableSessions({ limit: 1 }),
      ]);
      expect(repeated.map((sessions) => [sessions[0]!.title, sessions[0]!.lastActivityAt])).toEqual(
        [
          ["First title", timestamp],
          ["First title", timestamp],
        ],
      );

      repeated[0]![0]!.title = "Changed by overlapping caller";
      repeated[0]![0]!.lastActivityAt.setTime(0);
      expect([repeated[1]![0]!.title, repeated[1]![0]!.lastActivityAt]).toEqual([
        "First title",
        timestamp,
      ]);

      await fs.appendFile(sessionFile, title("After append"));
      expect(
        (await client.listImportableSessions({ limit: 1 })).map((session) => session.title),
      ).toEqual(["After append"]);

      // Same-length rewrites with a restored mtime still invalidate the descriptor.
      await fs.writeFile(sessionFile, initial + title("Other title"));
      await fs.utimes(sessionFile, timestamp, timestamp);
      expect(
        (await client.listImportableSessions({ limit: 1 })).map((session) => session.title),
      ).toEqual(["Other title"]);

      const replacement = path.join(projectDir, "replacement.tmp");
      await fs.writeFile(replacement, initial + title("Final title"));
      await fs.utimes(replacement, timestamp, timestamp);
      await fs.rename(replacement, sessionFile);
      expect(
        (await client.listImportableSessions({ limit: 1 })).map((session) => session.title),
      ).toEqual(["Final title"]);

      await fs.unlink(sessionFile);
      await expect(client.listImportableSessions({ limit: 1 })).resolves.toEqual([]);
    } finally {
      await fs.rm(configDir, { recursive: true, force: true });
    }
  });

  test.each([
    { providers: 1, requestsPerProvider: 4 },
    { providers: 5, requestsPerProvider: 3 },
  ])(
    "discovers large histories with $providers providers and $requestsPerProvider requests each",
    async ({ providers, requestsPerProvider }) => {
      const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-heap-"));
      try {
        const projectDir = path.join(configDir, "projects", "large-transcript");
        await fs.mkdir(projectDir, { recursive: true });
        const sessionFile = path.join(projectDir, "large.jsonl");
        const transcript = await fs.open(sessionFile, "w");
        try {
          await transcript.writeFile(
            `${JSON.stringify({
              type: "user",
              sessionId: "large-session",
              cwd: "/large-project",
              message: { content: "First prompt" },
            })}\r\n`,
          );
          const block = `${JSON.stringify({ type: "assistant", text: "x".repeat(1024) })}\n`.repeat(
            1024,
          );
          for (let index = 0; index < 128; index += 1) {
            await transcript.writeFile(block);
          }
          // A malformed record must not hide the final unterminated record.
          await transcript.writeFile(
            `incomplete json\n${JSON.stringify({
              type: "user",
              message: { content: "Last prompt 🐢" },
            })}`,
          );
        } finally {
          await transcript.close();
        }

        const { stdout } = await promisify(execFile)(
          process.execPath,
          [
            "--max-old-space-size=96",
            "--import",
            import.meta.resolve("tsx"),
            "--input-type=module",
            "--eval",
            `
            import { deepStrictEqual } from "node:assert";
            import { ClaudeAgentClient } from ${JSON.stringify(new URL("./agent.ts", import.meta.url).href)};
            import pino from ${JSON.stringify(import.meta.resolve("pino"))};
            import { mkdir, symlink } from "node:fs/promises";
            import path from "node:path";
            const clients = [];
            for (let index = 0; index < ${providers}; index++) {
              const providerConfigDir = path.join(${JSON.stringify(configDir)}, "alias-" + index);
              await mkdir(providerConfigDir);
              await symlink(path.join(${JSON.stringify(configDir)}, "projects"), path.join(providerConfigDir, "projects"), "junction");
              clients.push(new ClaudeAgentClient({
                logger: pino({ level: "silent" }),
                runtimeSettings: { env: { CLAUDE_CONFIG_DIR: providerConfigDir } },
              }));
            }
            const listings = await Promise.all(clients.flatMap(client =>
              Array.from({ length: ${requestsPerProvider} }, () => client.listImportableSessions({ limit: 1 }))
            ));
            const sessions = listings[0];
            for (const listing of listings) deepStrictEqual(listing, sessions);
            console.log(JSON.stringify(sessions));
          `,
          ],
          { timeout: 20_000 },
        );

        expect(JSON.parse(stdout)).toEqual([
          {
            providerHandleId: "large-session",
            cwd: "/large-project",
            title: "First prompt",
            firstPromptPreview: "First prompt",
            lastPromptPreview: "Last prompt 🐢",
            lastActivityAt: (await fs.stat(sessionFile)).mtime.toISOString(),
          },
        ]);
      } finally {
        await fs.rm(configDir, { recursive: true, force: true });
      }
    },
  );

  test("keeps metadata and UTF-8 across read chunk boundaries", async () => {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-limit-"));
    try {
      const projectDir = path.join(configDir, "projects", "boundary");
      await fs.mkdir(projectDir, { recursive: true });
      const prefix = '{"padding":"';
      // Split the four-byte turtle across a 64 KiB input chunk boundary.
      const padding = "x".repeat(64 * 1024 - Buffer.byteLength(prefix) - 1);
      const suffix =
        '","type":"user","sessionId":"boundary-session","cwd":"/boundary","message":{"content":"Hello 🐢"}}';
      const remaining = 4 * 1024 * 1024 - Buffer.byteLength(prefix + padding + "🐢" + suffix);
      await fs.writeFile(
        path.join(projectDir, "boundary.jsonl"),
        prefix + padding + "🐢" + "x".repeat(remaining) + suffix,
      );
      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      });
      expect(
        (await client.listImportableSessions({ limit: 1 })).map((session) => ({
          providerHandleId: session.providerHandleId,
          cwd: session.cwd,
          title: session.title,
          firstPromptPreview: session.firstPromptPreview,
          lastPromptPreview: session.lastPromptPreview,
        })),
      ).toEqual([
        {
          providerHandleId: "boundary-session",
          cwd: "/boundary",
          title: "Hello 🐢",
          firstPromptPreview: "Hello 🐢",
          lastPromptPreview: "Hello 🐢",
        },
      ]);
    } finally {
      await fs.rm(configDir, { recursive: true, force: true });
    }
  });

  test("rejects a cancelled listing before doing filesystem work", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Picker closed"));
    const client = new ClaudeAgentClient({ logger: createTestLogger() });
    await expect(client.listImportableSessions({ signal: controller.signal })).rejects.toThrow(
      "Picker closed",
    );
  });

  test("uses the latest native custom title and leaves fixture mtimes unchanged", async () => {
    const tmpConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmpConfigDir;

    try {
      const projectDir = path.join(tmpConfigDir, "projects", "native-title-fixture");
      await fs.mkdir(projectDir, { recursive: true });
      const sessionFile = path.join(projectDir, "native-title-session.jsonl");
      await fs.copyFile(
        new URL("./test-fixtures/import-session-native-titles.jsonl", import.meta.url),
        sessionFile,
      );
      const olderSessionFile = path.join(projectDir, "older-native-title-session.jsonl");
      await fs.copyFile(
        new URL("./test-fixtures/import-session-native-titles.jsonl", import.meta.url),
        olderSessionFile,
      );
      const timestamp = new Date("2026-08-13T01:53:11.000Z");
      await fs.utimes(sessionFile, timestamp, timestamp);
      const olderTimestamp = new Date("2026-08-12T01:53:11.000Z");
      await fs.utimes(olderSessionFile, olderTimestamp, olderTimestamp);
      const fixtureFiles = [sessionFile, olderSessionFile];
      const mtimesBefore = await Promise.all(
        fixtureFiles.map(async (file) => (await fs.stat(file)).mtimeMs),
      );

      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        resolveBinary: async () => "/test/claude/bin",
      });

      await expect(client.listImportableSessions({ limit: 1 })).resolves.toEqual([
        {
          providerHandleId: "native-title-session",
          cwd: "/tmp/paseo-claude-native-title",
          title: "My research session",
          firstPromptPreview: "Review this project",
          lastPromptPreview: "Focus on the import flow",
          lastActivityAt: timestamp,
        },
      ]);
      const mtimesAfter = await Promise.all(
        fixtureFiles.map(async (file) => (await fs.stat(file)).mtimeMs),
      );
      expect(mtimesAfter).toEqual(mtimesBefore);
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      await fs.rm(tmpConfigDir, { recursive: true, force: true });
    }
  });

  test("scopes candidates to the requested cwd before applying the limit", async () => {
    const tmpConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmpConfigDir;

    try {
      const requestedCwd = path.join(tmpConfigDir, "requested-project");
      const busyCwd = path.join(tmpConfigDir, "busy-project");
      await fs.mkdir(requestedCwd, { recursive: true });
      await fs.mkdir(busyCwd, { recursive: true });
      const requestedProjectDir = claudeProjectDirSync(requestedCwd, { configDir: tmpConfigDir });
      const busyProjectDir = claudeProjectDirSync(busyCwd, { configDir: tmpConfigDir });
      await fs.mkdir(requestedProjectDir, { recursive: true });
      await fs.mkdir(busyProjectDir, { recursive: true });

      const writeSession = async (
        projectDir: string,
        sessionId: string,
        cwd: string,
        day: number,
      ) => {
        const file = path.join(projectDir, `${sessionId}.jsonl`);
        await fs.writeFile(
          file,
          `${JSON.stringify({
            isSidechain: false,
            type: "user",
            message: { role: "user", content: `Prompt for ${sessionId}` },
            cwd,
            sessionId,
          })}\n`,
          "utf-8",
        );
        const timestamp = new Date(`2026-06-${String(day).padStart(2, "0")}T12:00:00.000Z`);
        await fs.utimes(file, timestamp, timestamp);
      };

      await writeSession(requestedProjectDir, "requested-session", requestedCwd, 1);
      await writeSession(busyProjectDir, "newer-session-1", busyCwd, 2);
      await writeSession(busyProjectDir, "newer-session-2", busyCwd, 3);
      await writeSession(busyProjectDir, "newer-session-3", busyCwd, 4);

      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        resolveBinary: async () => "/test/claude/bin",
      });

      await expect(client.listImportableSessions({ limit: 1, cwd: requestedCwd })).resolves.toEqual(
        [
          {
            providerHandleId: "requested-session",
            cwd: requestedCwd,
            title: "Prompt for requested-session",
            firstPromptPreview: "Prompt for requested-session",
            lastPromptPreview: "Prompt for requested-session",
            lastActivityAt: new Date("2026-06-01T12:00:00.000Z"),
          },
        ],
      );
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      await fs.rm(tmpConfigDir, { recursive: true, force: true });
    }
  });

  test("shows Claude slash command prompts without transcript tags", async () => {
    const tmpConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmpConfigDir;

    try {
      const commandSessionId = "session-command-import";
      const argsSessionId = "session-command-args-import";
      const cwd = "/tmp/paseo-test-claude-import";
      const sanitized = cwd.replace(/[\\/._:]/g, "-");
      const projectDir = path.join(tmpConfigDir, "projects", sanitized);
      await fs.mkdir(projectDir, { recursive: true });
      const commandSessionFile = path.join(projectDir, `${commandSessionId}.jsonl`);
      const argsSessionFile = path.join(projectDir, `${argsSessionId}.jsonl`);
      await fs.writeFile(
        commandSessionFile,
        `${JSON.stringify({
          parentUuid: null,
          isSidechain: false,
          type: "user",
          message: {
            role: "user",
            content:
              "<command-message>caveman:caveman</command-message>\n<command-name>/caveman:caveman</command-name>",
          },
          cwd,
          sessionId: commandSessionId,
        })}\n`,
        "utf-8",
      );
      await fs.writeFile(
        argsSessionFile,
        `${JSON.stringify({
          parentUuid: null,
          isSidechain: false,
          type: "user",
          message: {
            role: "user",
            content:
              "<command-message>diagnose</command-message>\n<command-name>/diagnose</command-name>\n<command-args>recently the PR data does not update</command-args>",
          },
          cwd,
          sessionId: argsSessionId,
        })}\n`,
        "utf-8",
      );
      await fs.utimes(
        commandSessionFile,
        new Date("2026-06-12T10:00:00.000Z"),
        new Date("2026-06-12T10:00:00.000Z"),
      );
      await fs.utimes(
        argsSessionFile,
        new Date("2026-06-12T11:00:00.000Z"),
        new Date("2026-06-12T11:00:00.000Z"),
      );

      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        resolveBinary: async () => "/test/claude/bin",
      });

      await expect(client.listImportableSessions({ limit: 2 })).resolves.toEqual([
        {
          providerHandleId: argsSessionId,
          cwd,
          title: "/diagnose recently the PR data does not update",
          firstPromptPreview: "/diagnose recently the PR data does not update",
          lastPromptPreview: "/diagnose recently the PR data does not update",
          lastActivityAt: new Date("2026-06-12T11:00:00.000Z"),
        },
        {
          providerHandleId: commandSessionId,
          cwd,
          title: "/caveman:caveman",
          firstPromptPreview: "/caveman:caveman",
          lastPromptPreview: "/caveman:caveman",
          lastActivityAt: new Date("2026-06-12T10:00:00.000Z"),
        },
      ]);
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      await fs.rm(tmpConfigDir, { recursive: true, force: true });
    }
  });
});

describe("ClaudeAgentSession context window usage", () => {
  // Live usage shows a limit only for a window this daemon has already observed.
  beforeEach(() => {
    recordObservedClaudeContextWindow("claude-sonnet-4-6", 200_000);
  });

  const logger = createTestLogger();

  interface QueryFactoryForTurnsOptions {
    getContextUsage?: ReturnType<typeof vi.fn>;
    model?: string;
  }

  async function createSessionForTest(): Promise<TestClaudeSession> {
    const client = new ClaudeAgentClient({ logger, resolveBinary: async () => "/test/claude/bin" });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });
    return session as unknown as TestClaudeSession;
  }

  async function createSessionForTurns(
    turns: Array<Array<Record<string, unknown>>>,
    options?: QueryFactoryForTurnsOptions,
  ): Promise<AgentSession> {
    const client = new ClaudeAgentClient({
      logger,
      queryFactory: createQueryFactoryForTurns(turns, options),
      resolveBinary: async () => "/test/claude/bin",
    });
    return await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: options?.model,
    });
  }

  test("emits canonical task snapshots from Claude TaskCreate results", async () => {
    const session = await createSessionForTest();
    try {
      await session.translateMessageToEvents({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "task-create-1",
              name: "TaskCreate",
              input: { subject: "Inspect provider", activeForm: "Inspecting provider" },
            },
          ],
        },
      } as unknown as SDKMessage);

      const events = await session.translateMessageToEvents({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "task-create-1", content: "created" }],
        },
        toolUseResult: { task: { id: "1", subject: "Inspect provider" } },
      } as unknown as SDKMessage);

      expect(events).toContainEqual({
        type: "timeline",
        provider: "claude",
        item: {
          type: "todo",
          items: [
            {
              id: "1",
              text: "Inspect provider",
              activeForm: "Inspecting provider",
              status: "pending",
              completed: false,
            },
          ],
        },
      });
    } finally {
      await session.close();
    }
  });

  async function collectStreamEvents(session: AgentSession, prompt = "turn") {
    const events: AgentStreamEvent[] = [];
    for await (const event of streamSession(session, prompt)) {
      events.push(event);
    }
    return events;
  }

  function createQueryFactoryForTurns(
    turns: Array<Array<Record<string, unknown>>>,
    options?: QueryFactoryForTurnsOptions,
  ) {
    return vi.fn(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      const queuedMessages: Array<Record<string, unknown>> = [];
      const waiters: Array<() => void> = [];
      let turnIndex = 0;
      const closedRef = { value: false };
      const getContextUsage = options?.getContextUsage ?? vi.fn(async () => undefined);

      function wakeNextWaiter() {
        const waiter = waiters.shift();
        waiter?.();
      }

      function enqueue(message: Record<string, unknown>) {
        queuedMessages.push(message);
        wakeNextWaiter();
      }

      void (async () => {
        for await (const _ of prompt) {
          const turnMessages = turns[turnIndex] ?? [];
          turnIndex += 1;
          for (const message of turnMessages) {
            enqueue(message);
          }
        }
        closedRef.value = true;
        wakeNextWaiter();
      })();

      return {
        next: vi.fn(async () => {
          while (queuedMessages.length === 0 && !closedRef.value) {
            await new Promise<void>((resolve) => {
              waiters.push(resolve);
            });
          }
          if (queuedMessages.length === 0) {
            return { done: true, value: undefined };
          }
          return { done: false, value: queuedMessages.shift() };
        }),
        interrupt: vi.fn(async () => undefined),
        return: vi.fn(async () => {
          closedRef.value = true;
          wakeNextWaiter();
          return undefined;
        }),
        close: vi.fn(() => {
          closedRef.value = true;
          wakeNextWaiter();
        }),
        setPermissionMode: vi.fn(async () => undefined),
        setModel: vi.fn(async () => undefined),
        getContextUsage,
        supportedModels: vi.fn(async () => []),
        supportedCommands: vi.fn(async () => []),
        rewindFiles: vi.fn(async () => ({ canRewind: true })),
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    });
  }

  function createInitMessage(sessionId = "session-1"): Record<string, unknown> {
    return {
      type: "system",
      subtype: "init",
      session_id: sessionId,
      permissionMode: "default",
      model: "claude-sonnet-4-6",
    };
  }

  function createSuccessResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      type: "result",
      subtype: "success",
      duration_ms: 100,
      duration_api_ms: 75,
      is_error: false,
      num_turns: 1,
      result: "done",
      stop_reason: null,
      total_cost_usd: 0.25,
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 5,
        output_tokens: 7,
      },
      modelUsage: {
        "claude-sonnet-4-6": { contextWindow: 200_000 },
      },
      permission_denials: [],
      uuid: "result-1",
      session_id: "session-1",
      ...overrides,
    };
  }

  function createMessageStartEvent(
    usage: Record<string, unknown> = {
      input_tokens: 100,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 30,
    },
  ): Record<string, unknown> {
    return {
      type: "stream_event",
      event: {
        type: "message_start",
        message: { usage },
      },
      session_id: "session-1",
    };
  }

  function createMessageDeltaEvent(outputTokens: number): Record<string, unknown> {
    return createMessageDeltaUsageEvent({ output_tokens: outputTokens });
  }

  function createMessageDeltaUsageEvent(usage: Record<string, unknown>): Record<string, unknown> {
    return {
      type: "stream_event",
      event: {
        type: "message_delta",
        usage,
      },
      session_id: "session-1",
    };
  }

  function createAgentToolStartEvent(): Record<string, unknown> {
    return {
      type: "stream_event",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "toolu-agent-1",
          name: "Agent",
          input: {
            description: "Check something in a subagent",
            prompt: "Return a short answer",
          },
        },
      },
      session_id: "session-1",
    };
  }

  function createSubagentTaskNotification(): Record<string, unknown> {
    return {
      type: "system",
      subtype: "task_notification",
      uuid: "task-note-1",
      task_id: "task-1",
      tool_use_id: "toolu-agent-1",
      status: "running",
      summary: "Subagent is working",
      usage: {
        total_tokens: 18_876,
        tool_uses: 1,
        duration_ms: 50,
        input_tokens: 12_000,
        cache_read_input_tokens: 6_000,
        output_tokens: 876,
      },
      session_id: "session-1",
    };
  }

  function createCompactBoundary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: {
        trigger: "manual",
        pre_tokens: 14_990,
        post_tokens: 704,
      },
      uuid: "compact-boundary-1",
      session_id: "session-1",
      ...overrides,
    };
  }

  function createCompactingStatus(): Record<string, unknown> {
    return {
      type: "system",
      subtype: "status",
      status: "compacting",
      session_id: "session-1",
    };
  }

  test("emits turn_started before the submitted user message", async () => {
    const session = await createSessionForTurns([[]]);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await session.startTurn("turn", { clientMessageId: "client-message-1" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(events.slice(0, 2).map((event) => event.type)).toEqual(["turn_started", "timeline"]);
    expect(events[1]).toMatchObject({
      type: "timeline",
      item: { type: "user_message", clientMessageId: "client-message-1" },
    });
    await session.close();
  });

  test("private Acceptance omits Claude raw and projected logs without silencing the same account", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "claude-acceptance-log-"));
    vi.stubEnv("PASEO_HOME", home);
    const cwd = path.join(
      home,
      "factory",
      "lean",
      "runner-workspaces",
      "a".repeat(64),
      `acceptance-private-1-${"b".repeat(40)}`,
    );
    await fs.mkdir(cwd, { recursive: true });
    const logs: string[] = [];
    const sink = pino({ level: "trace" }, { write: (line) => logs.push(line) });
    const text = "Claude projected Acceptance proof";
    const messages = [
      { type: "system", subtype: "init", session_id: "trace-session", permissionMode: "default" },
      {
        type: "assistant",
        session_id: "trace-session",
        uuid: "assistant-id",
        message: { id: "msg", role: "assistant", content: [{ type: "text", text }] },
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        total_cost_usd: 0,
        result: "done",
        usage: {},
        permission_denials: [],
        uuid: "trace-result",
        session_id: "trace-session",
      },
    ];
    const query = createQueryFactoryForTurns([messages]);
    let privateNativeId: string | undefined;
    let nativeCustodyAtLaunch: Promise<boolean> | undefined;
    const client = new ClaudeAgentClient({
      logger: sink,
      resolveBinary: async () => "/test/claude/bin",
      queryFactory(input) {
        if (input.options?.cwd === cwd) {
          privateNativeId = input.options.sessionId;
          expect(privateNativeId).toMatch(/^[a-f0-9-]{36}$/u);
          nativeCustodyAtLaunch = isPrivateAcceptanceNativeSession("claude", privateNativeId ?? "");
        }
        return query(input);
      },
    });
    const privateSession = await client.createSession(
      { provider: "claude", cwd },
      { agentId: "private-adapter" },
      { persistSession: false },
    );
    const ordinary = await client.createSession(
      { provider: "claude", cwd: home },
      { agentId: "ordinary-adapter" },
      { persistSession: false },
    );
    try {
      const events = await collectStreamEvents(privateSession);
      expect(JSON.stringify(events)).toContain(text);
      expect(logs.join("")).not.toContain(text);
      expect(await nativeCustodyAtLaunch).toBe(true);
      const reopened = new ClaudeAgentClient({ logger: sink });
      await expect(
        reopened.assertPublicHistory({ providerHandleId: privateNativeId ?? "" }),
      ).rejects.toThrow("cannot be imported");
      await collectStreamEvents(ordinary);
      expect(logs.join("")).toContain(text);
      expect(logs.join("")).toContain("provider.claude.event_emit");
    } finally {
      await privateSession.close();
      await ordinary.close();
      vi.unstubAllEnvs();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  test("passes persistSession through to the Claude SDK query options", async () => {
    const createResultTurn = (sessionId: string) => [
      {
        type: "system",
        subtype: "init",
        session_id: sessionId,
        permissionMode: "default",
      },
      {
        type: "result",
        subtype: "success",
        duration_ms: 10,
        duration_api_ms: 8,
        is_error: false,
        num_turns: 1,
        result: "done",
        stop_reason: null,
        total_cost_usd: 0,
        usage: {},
        permission_denials: [],
        uuid: `${sessionId}-result`,
        session_id: sessionId,
      },
    ];

    const nonPersistedQueryFactory = createQueryFactoryForTurns([createResultTurn("session-1")]);
    const nonPersistedClient = new ClaudeAgentClient({
      logger,
      queryFactory: nonPersistedQueryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const nonPersistedSession = await nonPersistedClient.createSession(
      {
        provider: "claude",
        cwd: process.cwd(),
      },
      undefined,
      { persistSession: false },
    );
    await nonPersistedSession.run("turn");
    await nonPersistedSession.close();

    expect(nonPersistedQueryFactory.mock.calls[0]?.[0].options.persistSession).toBe(false);

    const persistedQueryFactory = createQueryFactoryForTurns([createResultTurn("session-2")]);
    const persistedClient = new ClaudeAgentClient({
      logger,
      queryFactory: persistedQueryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const persistedSession = await persistedClient.createSession(
      {
        provider: "claude",
        cwd: process.cwd(),
      },
      undefined,
      { persistSession: true },
    );
    await persistedSession.run("turn");
    await persistedSession.close();

    expect(persistedQueryFactory.mock.calls[0]?.[0].options.persistSession).toBe(true);
  });

  test("classifies Claude root-only commands separately from inline skills", async () => {
    const queryFactory = vi.fn(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      void prompt;
      return {
        next: async () => ({ done: true, value: undefined }),
        interrupt: async () => undefined,
        return: async () => undefined,
        close: () => undefined,
        setPermissionMode: async () => undefined,
        setModel: async () => undefined,
        getContextUsage: async () => undefined,
        supportedModels: async () => [],
        supportedCommands: async () => [
          {
            name: "taste",
            description: "Use when another skill needs the shared standard. (user)",
            argumentHint: "",
          },
          {
            name: "claude-api",
            description: "Build, debug, and optimize Claude API apps with this skill.",
            argumentHint: "",
          },
          {
            name: "usage",
            description: "Show the total cost and duration of the current session",
            argumentHint: "",
          },
          {
            name: "clear",
            description: "Start a new session with empty context",
            argumentHint: "",
          },
          {
            name: "__remote-workflow",
            description:
              "Run the workflow script delivered in this session environment (server-launched sessions only)",
            argumentHint: "",
          },
        ],
        rewindFiles: async () => ({ canRewind: true }),
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    });
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

    const commands = await session.listCommands();
    await session.close();

    // Hidden internal commands are not skills; counting them as skills blocks
    // restricted launches that require a package for every native default skill.
    expect(commands).toEqual([
      {
        name: "__remote-workflow",
        description:
          "Run the workflow script delivered in this session environment (server-launched sessions only)",
        argumentHint: "",
        kind: "command",
      },
      {
        name: "claude-api",
        description: "Build, debug, and optimize Claude API apps with this skill.",
        argumentHint: "",
        kind: "skill",
      },
      {
        name: "clear",
        description: "Start a new session with empty context",
        argumentHint: "",
        kind: "command",
      },
      {
        name: "rewind",
        description: "Rewind tracked files to a previous user message",
        argumentHint: "[user_message_uuid]",
      },
      {
        name: "taste",
        description: "Use when another skill needs the shared standard. (user)",
        argumentHint: "",
        kind: "skill",
      },
      {
        name: "usage",
        description: "Show the total cost and duration of the current session",
        argumentHint: "",
        kind: "command",
      },
    ]);
  });

  test("lists only skills Claude labels as built in", async () => {
    const skill = (name: string, source: string) => ({ name, source, tokens: 1 });
    const queryFactory = vi.fn(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      void prompt;
      return {
        next: async () => ({ done: true, value: undefined }),
        interrupt: async () => undefined,
        return: async () => undefined,
        close: () => undefined,
        setPermissionMode: async () => undefined,
        setModel: async () => undefined,
        getContextUsage: async () => ({
          skills: {
            totalSkills: 7,
            includedSkills: 7,
            tokens: 7,
            skillFrontmatter: [
              skill("claude-api", "built-in"),
              skill("simplify", "built-in"),
              skill("simplify", "userSettings"),
              skill("morning", "syncedSkills"),
              skill("lint", "plugin"),
              skill("dataviz", "built-in"),
              skill("charts:dataviz", "plugin"),
            ],
          },
        }),
        supportedModels: async () => [],
        supportedCommands: async () => [],
        rewindFiles: async () => ({ canRewind: true }),
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    });
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

    const builtins = await session.listBuiltinSkills?.();
    await session.close();

    // A user, account or plugin skill must not borrow a bundled skill's name.
    expect(builtins).toEqual(["claude-api"]);
  });

  test("keeps no built-in skills when Claude reports a partial skill list", async () => {
    const queryFactory = vi.fn(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      void prompt;
      return {
        next: async () => ({ done: true, value: undefined }),
        interrupt: async () => undefined,
        return: async () => undefined,
        close: () => undefined,
        setPermissionMode: async () => undefined,
        setModel: async () => undefined,
        getContextUsage: async () => ({
          skills: {
            totalSkills: 2,
            includedSkills: 1,
            tokens: 1,
            skillFrontmatter: [{ name: "claude-api", source: "built-in", tokens: 1 }],
          },
        }),
        supportedModels: async () => [],
        supportedCommands: async () => [],
        rewindFiles: async () => ({ canRewind: true }),
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    });
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

    const builtins = await session.listBuiltinSkills?.();
    await session.close();

    // The skill left out of the report could share a built-in name.
    expect(builtins).toEqual([]);
  });

  test("keeps no built-in skills when Claude's skill report fails or times out", async () => {
    let usage: () => Promise<unknown> = async () => {
      throw new Error("context usage unavailable");
    };
    const queryFactory = vi.fn(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      void prompt;
      return {
        next: async () => ({ done: true, value: undefined }),
        interrupt: async () => undefined,
        return: async () => undefined,
        close: () => undefined,
        setPermissionMode: async () => undefined,
        setModel: async () => undefined,
        getContextUsage: () => usage(),
        supportedModels: async () => [],
        supportedCommands: async () => [],
        rewindFiles: async () => ({ canRewind: true }),
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    });
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

    await expect(session.listBuiltinSkills?.()).resolves.toEqual([]);

    vi.useFakeTimers();
    try {
      let requested = false;
      usage = () => {
        requested = true;
        return new Promise(() => {});
      };
      const pending = session.listBuiltinSkills?.();
      await vi.waitFor(() => expect(requested).toBe(true));
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(pending).resolves.toEqual([]);
    } finally {
      vi.useRealTimers();
      await session.close();
    }
  });

  test("deletes the persisted session jsonl on close when persistSession=false", async () => {
    const tmpConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-persist-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmpConfigDir;

    try {
      const sessionId = "session-ephemeral";
      const cwd = "/tmp/paseo-test-claude";
      const sanitized = cwd.replace(/[\\/._:]/g, "-");
      const projectDir = path.join(tmpConfigDir, "projects", sanitized);
      await fs.mkdir(projectDir, { recursive: true });
      const sessionFile = path.join(projectDir, `${sessionId}.jsonl`);

      const queryFactory = createQueryFactoryForTurns([
        [
          {
            type: "system",
            subtype: "init",
            session_id: sessionId,
            permissionMode: "default",
          },
          {
            type: "result",
            subtype: "success",
            duration_ms: 10,
            duration_api_ms: 8,
            is_error: false,
            num_turns: 1,
            result: "done",
            stop_reason: null,
            total_cost_usd: 0,
            usage: {},
            permission_denials: [],
            uuid: `${sessionId}-result`,
            session_id: sessionId,
          },
        ],
      ]);
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const session = await client.createSession({ provider: "claude", cwd }, undefined, {
        persistSession: false,
      });
      await session.run("turn");

      // Simulate the claude binary writing a session transcript even though we
      // asked the SDK for ephemeral mode (the CLI ignores --no-session-persistence
      // outside --print, see issue context).
      await fs.writeFile(sessionFile, '{"type":"summary"}\n', "utf-8");

      await session.close();

      await expect(fs.access(sessionFile)).rejects.toThrow();
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      await fs.rm(tmpConfigDir, { recursive: true, force: true });
    }
  });

  test("preserves the persisted session jsonl on close when persistSession is undefined", async () => {
    const tmpConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-persist-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmpConfigDir;

    try {
      const sessionId = "session-persistent";
      const cwd = "/tmp/paseo-test-claude";
      const sanitized = cwd.replace(/[\\/._:]/g, "-");
      const projectDir = path.join(tmpConfigDir, "projects", sanitized);
      await fs.mkdir(projectDir, { recursive: true });
      const sessionFile = path.join(projectDir, `${sessionId}.jsonl`);

      const queryFactory = createQueryFactoryForTurns([
        [
          {
            type: "system",
            subtype: "init",
            session_id: sessionId,
            permissionMode: "default",
          },
          {
            type: "result",
            subtype: "success",
            duration_ms: 10,
            duration_api_ms: 8,
            is_error: false,
            num_turns: 1,
            result: "done",
            stop_reason: null,
            total_cost_usd: 0,
            usage: {},
            permission_denials: [],
            uuid: `${sessionId}-result`,
            session_id: sessionId,
          },
        ],
      ]);
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const session = await client.createSession({ provider: "claude", cwd });
      await session.run("turn");

      await fs.writeFile(sessionFile, '{"type":"summary"}\n', "utf-8");

      await session.close();

      await expect(fs.access(sessionFile)).resolves.toBeUndefined();
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      await fs.rm(tmpConfigDir, { recursive: true, force: true });
    }
  });

  test("does not probe current context usage after an Agent subagent runs", async () => {
    const getContextUsage = vi.fn(async () => {
      throw new Error("getContextUsage should not be called during result handling");
    });
    const session = await createSessionForTurns(
      [
        [
          createInitMessage(),
          createMessageStartEvent(),
          createAgentToolStartEvent(),
          createSubagentTaskNotification(),
          createMessageDeltaEvent(25),
          createSuccessResult({
            usage: {
              input_tokens: 9_000,
              cache_creation_input_tokens: 300,
              cache_read_input_tokens: 700,
              output_tokens: 400,
            },
          }),
        ],
      ],
      { getContextUsage },
    );

    try {
      const result = await session.run("turn");

      expect(getContextUsage).not.toHaveBeenCalled();
      expect(result.usage).toEqual({
        inputTokens: 9_000,
        cachedInputTokens: 700,
        outputTokens: 400,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 175,
      });
    } finally {
      await session.close();
    }
  });

  test("does not report task notification tokens as parent context usage", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createAgentToolStartEvent(),
        createSubagentTaskNotification(),
        {
          type: "system",
          subtype: "task_progress",
          task_id: "task-1",
          description: "Subagent progress",
          usage: {
            total_tokens: 9_999,
            tool_uses: 1,
            duration_ms: 50,
          },
          uuid: "task-progress-1",
          session_id: "session-1",
        },
        createMessageDeltaEvent(25),
        createSuccessResult(),
      ],
    ]);

    try {
      const result = await session.run("turn");

      expect(result.usage).toEqual({
        inputTokens: 10,
        cachedInputTokens: 5,
        outputTokens: 7,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 175,
      });
    } finally {
      await session.close();
    }
  });

  test("uses parent request usage after a real subagent tool result", async () => {
    const getContextUsage = vi.fn(async () => {
      throw new Error("getContextUsage should not be called during result handling");
    });
    const session = await createSessionForTurns(
      [
        [
          createInitMessage(),
          createMessageStartEvent({
            input_tokens: 3,
            cache_creation_input_tokens: 16_999,
            cache_read_input_tokens: 0,
          }),
          createAgentToolStartEvent(),
          createMessageDeltaEvent(163),
          {
            type: "assistant",
            parent_tool_use_id: "toolu-agent-1",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "SUBAGENT_OK" }],
              usage: {
                input_tokens: 3,
                cache_creation_input_tokens: 1_182,
                cache_read_input_tokens: 0,
                output_tokens: 8,
              },
            },
            uuid: "subagent-assistant-1",
            session_id: "session-1",
          },
          {
            ...createSubagentTaskNotification(),
            status: "completed",
            summary: "Probe subagent test",
            usage: {
              total_tokens: 1_193,
              tool_uses: 0,
            },
          },
          {
            type: "user",
            parent_tool_use_id: null,
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "toolu-agent-1",
                  content: [
                    { type: "text", text: "SUBAGENT_OK" },
                    {
                      type: "text",
                      text: "agentId: subagent-1\n<usage>subagent_tokens: 1194\ntool_uses: 0</usage>",
                    },
                  ],
                },
              ],
            },
            uuid: "subagent-tool-result-1",
            session_id: "session-1",
          },
          createMessageStartEvent({
            input_tokens: 1,
            cache_creation_input_tokens: 253,
            cache_read_input_tokens: 16_999,
          }),
          createMessageDeltaEvent(8),
          createSuccessResult({
            usage: {
              input_tokens: 4,
              cache_creation_input_tokens: 17_252,
              cache_read_input_tokens: 16_999,
              output_tokens: 171,
              iterations: [
                {
                  input_tokens: 1,
                  cache_creation_input_tokens: 253,
                  cache_read_input_tokens: 16_999,
                  output_tokens: 8,
                },
              ],
            },
            modelUsage: {
              "claude-sonnet-4-6": {
                inputTokens: 7,
                outputTokens: 180,
                cacheReadInputTokens: 16_999,
                cacheCreationInputTokens: 18_434,
                contextWindow: 200_000,
              },
            },
          }),
        ],
      ],
      { getContextUsage },
    );

    try {
      const result = await session.run("turn");

      expect(getContextUsage).not.toHaveBeenCalled();
      expect(result.usage).toEqual({
        inputTokens: 4,
        cachedInputTokens: 16_999,
        outputTokens: 171,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 17_261,
      });
    } finally {
      await session.close();
    }
  });

  test("falls back to the active result iteration when current and stream usage are unavailable", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createSuccessResult({
          usage: {
            input_tokens: 5_000,
            cache_creation_input_tokens: 500,
            cache_read_input_tokens: 600,
            output_tokens: 700,
            iterations: [
              {
                input_tokens: 100,
                cache_creation_input_tokens: 10,
                cache_read_input_tokens: 20,
                output_tokens: 30,
              },
              {
                input_tokens: 2,
                cache_creation_input_tokens: 10,
                cache_read_input_tokens: 100,
                output_tokens: 5,
              },
            ],
          },
        }),
      ],
    ]);

    try {
      const result = await session.run("turn");

      expect(result.usage).toEqual({
        inputTokens: 5_000,
        cachedInputTokens: 600,
        outputTokens: 700,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 117,
      });
    } finally {
      await session.close();
    }
  });

  test("does not use aggregate result totals after the first result turn", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createSuccessResult(),
      ],
      [
        createSuccessResult({
          total_cost_usd: 0.1,
          usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 200,
            output_tokens: 300,
          },
          uuid: "result-2",
        }),
      ],
    ]);

    try {
      const firstTurn = await session.run("turn 1");
      const secondTurn = await session.run("turn 2");

      expect(firstTurn.usage).toEqual({
        inputTokens: 10,
        cachedInputTokens: 5,
        outputTokens: 7,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 175,
      });
      expect(secondTurn.usage).toEqual({
        inputTokens: 1_000,
        cachedInputTokens: 200,
        outputTokens: 300,
        totalCostUsd: 0.1,
        contextWindowMaxTokens: 200_000,
      });
    } finally {
      await session.close();
    }
  });

  test("message_start stream events emit usage_updated with per-request usage", async () => {
    const session = await createSessionForTurns([
      [createInitMessage(), createMessageStartEvent(), createSuccessResult()],
    ]);

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 150,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("selected Claude models seed active context window usage with max tokens", async () => {
    const session = await createSessionForTurns(
      [[createInitMessage(), createMessageStartEvent(), createSuccessResult()]],
      { model: "claude-sonnet-4-6" },
    );

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 150,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("selected 1M Claude models seed active context window usage from the catalog", async () => {
    const session = await createSessionForTurns(
      [
        [
          { ...createInitMessage(), model: "claude-sonnet-5[1m]" },
          createMessageStartEvent(),
          createSuccessResult(),
        ],
      ],
      { model: "claude-sonnet-5[1m]" },
    );

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 1_000_000,
            contextWindowUsedTokens: 150,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("message_delta stream events update per-request usage", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createSuccessResult(),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 175,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("message_delta input usage replaces an empty message_start count", async () => {
    // Translating gateways (LiteLLM in front of an OpenAI-compatible backend) do not know the
    // prompt size when message_start is emitted, so they report input_tokens: 0 there and send
    // the cumulative counts on message_delta, as the Anthropic Messages API allows.
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent({
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }),
        createMessageDeltaUsageEvent({ input_tokens: 20_236, output_tokens: 64 }),
        createSuccessResult({
          usage: {
            input_tokens: 20_236,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 64,
            iterations: [],
          },
        }),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 20_300,
          },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          usage: expect.objectContaining({
            inputTokens: 20_236,
            outputTokens: 64,
            contextWindowUsedTokens: 20_300,
          }),
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("message_delta without cache counters keeps the message_start cache usage", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent({
          input_tokens: 5,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 1_000,
        }),
        createMessageDeltaUsageEvent({ input_tokens: 5, output_tokens: 64 }),
        createSuccessResult(),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 1_069,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("message_delta before this request's message_start does not seed usage", async () => {
    // A canceled request can leave its terminal message_delta queued behind the next turn.
    // Nothing is known about the new request until its message_start, so that straggler
    // must not produce a usage_updated event or leak into the next request's counters.
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageDeltaUsageEvent({ input_tokens: 20_236, output_tokens: 64 }),
        createMessageStartEvent({
          input_tokens: 40,
          cache_creation_input_tokens: 5,
          cache_read_input_tokens: 10,
        }),
        createMessageDeltaEvent(7),
        createSuccessResult(),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session);

      const usedTokens = events
        .filter((event) => event.type === "usage_updated")
        .map((event) => event.usage.contextWindowUsedTokens);
      expect(usedTokens).toEqual([55, 62]);
    } finally {
      await session.close();
    }
  });

  test("per-request stream usage is not cumulative across API calls in a turn", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createMessageStartEvent({
          input_tokens: 40,
          cache_creation_input_tokens: 5,
          cache_read_input_tokens: 10,
        }),
        createMessageDeltaEvent(7),
        createSuccessResult(),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 55,
          },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 62,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("manual compact boundary updates context usage from post tokens", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createCompactBoundary(),
        createSuccessResult({
          total_cost_usd: 0.04,
          usage: {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
            iterations: [],
          },
        }),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session, "/compact");

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 704,
          },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          provider: "claude",
          usage: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalCostUsd: 0.04,
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 704,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("zero-token stream events after compact keep post-token usage", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createCompactBoundary(),
        createMessageStartEvent({
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }),
        createMessageDeltaEvent(0),
        createSuccessResult({
          total_cost_usd: 0.04,
          usage: {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
            iterations: [],
          },
        }),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session, "/compact");

      expect(
        events.filter(
          (event) => event.type === "usage_updated" && event.usage.contextWindowUsedTokens === 0,
        ),
      ).toEqual([]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          provider: "claude",
          usage: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalCostUsd: 0.04,
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 704,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("starting a new turn clears interrupted compact usage", async () => {
    const session = await createSessionForTurns([
      [
        createSuccessResult({
          total_cost_usd: 0.04,
          usage: {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
            iterations: [],
          },
        }),
      ],
    ]);

    try {
      const compactEvents = await (
        session as unknown as TestClaudeSession
      ).translateMessageToEvents(createCompactBoundary());
      expect(compactEvents).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowUsedTokens: 704,
          },
        }),
      );

      const events = await collectStreamEvents(session, "next turn");

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          provider: "claude",
          usage: expect.objectContaining({
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalCostUsd: 0.04,
          }),
        }),
      );
      expect(
        events.some(
          (event) =>
            event.type === "turn_completed" && event.usage.contextWindowUsedTokens !== undefined,
        ),
      ).toBe(false);
    } finally {
      await session.close();
    }
  });

  test("repeated compacting statuses open a single compaction marker", async () => {
    const session = await createSessionForTurns([
      [
        createCompactingStatus(),
        createCompactingStatus(),
        createCompactingStatus(),
        createCompactBoundary(),
        createCompactingStatus(),
        createCompactingStatus(),
        createCompactBoundary(),
        createSuccessResult(),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session, "compact twice");
      const compactions = events.flatMap((event) =>
        event.type === "timeline" && event.item.type === "compaction" ? [event.item.status] : [],
      );
      expect(compactions).toEqual(["loading", "completed", "loading", "completed"]);
    } finally {
      await session.close();
    }
  });

  test("reports the plan mode Claude enters on its own with EnterPlanMode", async () => {
    // Claude Code announces a mode it switched to itself as a status message
    // carrying the new permissionMode, right after the EnterPlanMode tool call.
    const client = new ClaudeAgentClient({
      logger,
      queryFactory: createQueryFactoryForTurns([
        [
          { ...createInitMessage(), permissionMode: "acceptEdits" },
          {
            type: "system",
            subtype: "status",
            status: null,
            permissionMode: "plan",
            session_id: "session-1",
          },
          createSuccessResult(),
        ],
      ]),
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      modeId: "acceptEdits",
    });

    try {
      const events = await collectStreamEvents(session, "enter plan mode");

      expect(events).toContainEqual(
        expect.objectContaining({ type: "mode_changed", currentModeId: "plan" }),
      );
      expect(await session.getCurrentMode()).toBe("plan");
    } finally {
      await session.close();
    }
  });

  test("a compaction abandoned mid-turn does not suppress the next compaction marker", async () => {
    // The first turn starts compacting and then ends without ever reaching a
    // compact_boundary, so the marker it opened is never resolved.
    const session = await createSessionForTurns([
      [createCompactingStatus(), createSuccessResult()],
      [createCompactingStatus(), createSuccessResult()],
    ]);

    try {
      const abandonedTurn = await collectStreamEvents(session, "abandoned compaction");
      expect(abandonedTurn.filter(isLoadingCompactionEvent)).toHaveLength(1);

      const nextTurn = await collectStreamEvents(session, "next compaction");
      expect(nextTurn.filter(isLoadingCompactionEvent)).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("an interrupted compaction does not suppress the next compaction marker", async () => {
    // The first turn starts compacting and is then interrupted, so it never reaches a
    // compact_boundary and the marker it opened is never resolved.
    const session = await createSessionForTurns([
      [createCompactingStatus()],
      [createCompactingStatus(), createSuccessResult()],
    ]);

    try {
      const interruptedTurn: AgentStreamEvent[] = [];
      const streaming = (async () => {
        for await (const event of streamSession(session, "interrupted compaction")) {
          interruptedTurn.push(event);
        }
      })();

      await vi.waitFor(() => {
        expect(interruptedTurn.filter(isLoadingCompactionEvent)).toHaveLength(1);
      });
      await session.interrupt();
      await streaming;

      expect(interruptedTurn).toContainEqual(
        expect.objectContaining({ type: "turn_canceled", provider: "claude" }),
      );

      const nextTurn = await collectStreamEvents(session, "next compaction");
      expect(nextTurn.filter(isLoadingCompactionEvent)).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("a compaction abandoned in an autonomous turn does not suppress the next marker", async () => {
    // Claude starts a turn of its own after the foreground result, which starts compacting and is
    // then ended by the next foreground turn, never reaching a boundary.
    const session = await createSessionForTurns([
      [
        createSuccessResult(),
        createInitMessage(),
        createMessageStartEvent(),
        createCompactingStatus(),
      ],
      [createCompactingStatus(), createSuccessResult()],
    ]);

    try {
      const observed: AgentStreamEvent[] = [];
      const unsubscribe = session.subscribe((event) => {
        observed.push(event);
      });

      await collectStreamEvents(session, "foreground turn");
      await vi.waitFor(() => {
        expect(observed.filter(isLoadingCompactionEvent)).toHaveLength(1);
      });
      unsubscribe();

      const nextTurn = await collectStreamEvents(session, "next compaction");
      expect(nextTurn.filter(isLoadingCompactionEvent)).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("each reply carries the model Claude reported for it, not the configured model", async () => {
    const session = await createSessionForTurns(
      [
        [
          createInitMessage(),
          {
            type: "stream_event",
            event: {
              type: "message_start",
              message: { id: "msg-opus", model: "claude-opus-4-7", usage: {} },
            },
            session_id: "session-1",
          },
          {
            type: "stream_event",
            event: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "Streamed reply." },
            },
            session_id: "session-1",
          },
          { type: "stream_event", event: { type: "message_stop" }, session_id: "session-1" },
          createSuccessResult(),
        ],
        [
          {
            type: "assistant",
            message: {
              id: "msg-haiku",
              role: "assistant",
              model: "claude-haiku-4-5",
              content: [{ type: "text", text: "Whole reply." }],
            },
            session_id: "session-1",
          },
          {
            type: "assistant",
            message: {
              id: "msg-placeholder",
              role: "assistant",
              model: "<synthetic>",
              content: [{ type: "text", text: "No inference." }],
            },
            session_id: "session-1",
          },
          createSuccessResult(),
        ],
      ],
      { model: "claude-sonnet-4-6" },
    );

    try {
      const replies = (timeline: AgentTimelineItem[]) =>
        timeline.filter((item) => item.type === "assistant_message");
      // The model switches between turns; each reply keeps the one Claude reported for it.
      expect(replies((await session.run("first")).timeline)).toEqual([
        {
          type: "assistant_message",
          text: "Streamed reply.",
          messageId: "msg-opus",
          model: "claude-opus-4-7",
        },
      ]);
      expect(replies((await session.run("second")).timeline)).toEqual([
        {
          type: "assistant_message",
          text: "Whole reply.",
          messageId: "msg-haiku",
          model: "claude-haiku-4-5",
        },
        { type: "assistant_message", text: "No inference.", messageId: "msg-placeholder" },
      ]);
    } finally {
      await session.close();
    }
  });

  test("a resumed reply keeps the model its transcript recorded", async () => {
    const entry = {
      type: "assistant",
      uuid: "history-reply",
      message: {
        role: "assistant",
        model: "claude-opus-4-7",
        content: [{ type: "text", text: "From the transcript." }],
      },
    };
    const mapBlocks = () => [{ type: "assistant_message" as const, text: "From the transcript." }];

    expect(await convertClaudeHistoryEntry(entry, mapBlocks)).toEqual([
      {
        type: "assistant_message",
        text: "From the transcript.",
        messageId: "history-reply",
        model: "claude-opus-4-7",
      },
    ]);
  });

  test("result.result is surfaced as an assistant message when no model output was produced", async () => {
    const session = await createSessionForTest();

    const events = await session.translateMessageToEvents({
      type: "result",
      subtype: "success",
      result: "Unknown command: /foo-doesnt-exist",
      is_error: false,
      duration_ms: 2,
      duration_api_ms: 0,
      num_turns: 0,
      stop_reason: null,
      total_cost_usd: 0,
      usage: {
        input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 0,
      },
      permission_denials: [],
      uuid: "result-unknown-1",
      session_id: "session-1",
    } as unknown as SDKMessage);

    expect(events).toContainEqual({
      type: "timeline",
      provider: "claude",
      item: {
        type: "assistant_message",
        text: "Unknown command: /foo-doesnt-exist",
        messageId: "result-unknown-1",
      },
    });
    expect(events.some((event) => event.type === "turn_completed")).toBe(true);
  });

  function limitResult(overrides: Record<string, unknown> = {}): SDKMessage {
    return {
      type: "result",
      subtype: "success",
      result: "You've hit your session limit · resets 11am (America/Los_Angeles)",
      is_error: true,
      duration_ms: 2,
      duration_api_ms: 0,
      num_turns: 1,
      stop_reason: null,
      total_cost_usd: 0,
      usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      permission_denials: [],
      uuid: "result-limit-1",
      session_id: "session-1",
      ...overrides,
    } as unknown as SDKMessage;
  }

  test("a rejected usage window ends the turn as a usage limit with its reset time", async () => {
    const session = await createSessionForTest();

    await session.translateMessageToEvents({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: 1_792_000_000, rateLimitType: "five_hour" },
      uuid: "rate-limit-1",
      session_id: "session-1",
    } as unknown as SDKMessage);
    // Recorded shape of a real stop: a synthetic, zero-token reply flagged as a rate limit.
    await session.translateMessageToEvents({
      type: "assistant",
      error: "rate_limit",
      message: {
        id: "synthetic-1",
        model: "<synthetic>",
        role: "assistant",
        content: [{ type: "text", text: "You've hit your session limit · resets 11am" }],
        usage: { input_tokens: 0, output_tokens: 0 },
      },
      parent_tool_use_id: null,
      uuid: "assistant-limit-1",
      session_id: "session-1",
    } as unknown as SDKMessage);
    const events = await session.translateMessageToEvents(limitResult());

    expect(events.some((event) => event.type === "turn_completed")).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn_failed",
        code: "quota_exhausted",
        error: "You've hit your session limit · resets 11am (America/Los_Angeles)",
        usageLimit: {
          resetsAt: new Date(1_792_000_000_000).toISOString(),
          window: "five_hour",
          unproductive: true,
        },
      }),
    );
  });

  test.each([
    { window: "seven_day_overage_included", family: "fable" },
    { window: "seven_day_opus", family: undefined },
    { window: "five_hour", family: undefined },
  ])(
    "a Fable limit translates model-family scope with window $window",
    async ({ window, family }) => {
      const session = await createSessionForTest();
      const text = "You've hit your Fable limit · resets Dec 10 at 6am (America/Los_Angeles)";
      await session.translateMessageToEvents({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          resetsAt: 1_792_000_000,
          rateLimitType: window,
        },
        uuid: "rate-limit-fable",
        session_id: "session-1",
      } as unknown as SDKMessage);
      const events = await session.translateMessageToEvents(limitResult({ result: text }));

      const failed = events.find((event) => event.type === "turn_failed");
      expect(failed).toMatchObject({ code: "quota_exhausted", usageLimit: { window } });
      expect(failed?.usageLimit?.claudeModelFamily).toBe(family);
    },
  );

  test("a Claude session offers no goals object, because its /goal cannot be paused", async () => {
    // Queued delivery, restart capture, the stop button and idle release all pause a goal
    // before they act. Exposing Claude Code's goal here would stall or fail each of them.
    const session = await createSessionForTest();
    expect((session as unknown as AgentSession).goals).toBeUndefined();
  });

  test("an assistant rate-limit error alone stops the turn even when the result reports success", async () => {
    const session = await createSessionForTest();

    await session.translateMessageToEvents({
      type: "assistant",
      error: "rate_limit",
      message: { id: "synthetic-2", role: "assistant", content: [], usage: {} },
      parent_tool_use_id: null,
      uuid: "assistant-limit-2",
      session_id: "session-1",
    } as unknown as SDKMessage);
    const events = await session.translateMessageToEvents(
      limitResult({ is_error: false, usage: { input_tokens: 10, output_tokens: 20 } }),
    );

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn_failed",
        code: "quota_exhausted",
        usageLimit: { unproductive: true },
      }),
    );
  });

  test("allowed and warning rate-limit events leave a productive turn completed", async () => {
    const session = await createSessionForTest();

    for (const status of ["allowed", "allowed_warning"])
      await session.translateMessageToEvents({
        type: "rate_limit_event",
        rate_limit_info: { status, resetsAt: 1_792_000_000 },
        uuid: `rate-limit-${status}`,
        session_id: "session-1",
      } as unknown as SDKMessage);
    const events = await session.translateMessageToEvents(
      limitResult({ is_error: false, result: "Done.", usage: { output_tokens: 12 } }),
    );

    expect(events.some((event) => event.type === "turn_completed")).toBe(true);
    expect(events.some((event) => event.type === "turn_failed")).toBe(false);
  });

  test("result.result is not duplicated when the model produced output during the turn", async () => {
    const session = await createSessionForTest();

    const events = await session.translateMessageToEvents({
      type: "result",
      subtype: "success",
      result: "Here is the answer.",
      is_error: false,
      duration_ms: 100,
      duration_api_ms: 80,
      num_turns: 1,
      stop_reason: null,
      total_cost_usd: 0.01,
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 0,
        output_tokens: 42,
      },
      permission_denials: [],
      uuid: "result-normal-1",
      session_id: "session-1",
    } as unknown as SDKMessage);

    const timelineEvents = events.filter((event) => event.type === "timeline");
    expect(timelineEvents).toEqual([]);
    expect(events.some((event) => event.type === "turn_completed")).toBe(true);
  });

  test("result.result is not duplicated when assistant text already streamed with zero token usage", async () => {
    const queryFactory = createQueryFactoryForTurns([
      [
        {
          type: "system",
          subtype: "init",
          session_id: "session-third-party",
          permissionMode: "default",
        },
        {
          type: "assistant",
          message: {
            id: "assistant-third-party-1",
            role: "assistant",
            content: [{ type: "text", text: "Here is the answer." }],
            usage: {
              input_tokens: 0,
              output_tokens: 0,
            },
          },
          session_id: "session-third-party",
          uuid: "assistant-third-party-event-1",
        },
        {
          type: "result",
          subtype: "success",
          result: "Here is the answer.",
          is_error: false,
          duration_ms: 100,
          duration_api_ms: 80,
          num_turns: 1,
          stop_reason: null,
          total_cost_usd: 0.01,
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 0,
            output_tokens: 0,
          },
          permission_denials: [],
          uuid: "result-third-party-1",
          session_id: "session-third-party",
        },
      ],
    ]);
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    const result = await session.run("turn");
    await session.close();

    // The prompt's user_message echo arrives a timer tick after submission, so it appears only
    // when the turn outlasts that tick. Assert the assistant output alone.
    expect(result.timeline.filter((item) => item.type !== "user_message")).toEqual([
      {
        type: "assistant_message",
        text: "Here is the answer.",
        messageId: "assistant-third-party-1",
      },
    ]);
  });
});

describe("toClaudeSdkMcpConfig", () => {
  test("preserves alwaysLoad on stdio servers", () => {
    expect(
      toClaudeSdkMcpConfig({
        type: "stdio",
        command: "npx",
        args: ["-y", "chrome-devtools-mcp@latest"],
        alwaysLoad: true,
      }),
    ).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@latest"],
      env: undefined,
      alwaysLoad: true,
    });
  });

  test("preserves alwaysLoad on http servers", () => {
    expect(
      toClaudeSdkMcpConfig({
        type: "http",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer x" },
        alwaysLoad: true,
      }),
    ).toEqual({
      type: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer x" },
      alwaysLoad: true,
    });
  });

  test("preserves alwaysLoad on sse servers", () => {
    expect(
      toClaudeSdkMcpConfig({
        type: "sse",
        url: "https://example.com/sse",
        alwaysLoad: true,
      }),
    ).toEqual({
      type: "sse",
      url: "https://example.com/sse",
      headers: undefined,
      alwaysLoad: true,
    });
  });

  test("leaves alwaysLoad undefined when not provided (preserves default deferral)", () => {
    const result = toClaudeSdkMcpConfig({
      type: "stdio",
      command: "uvx",
      args: ["markitdown-mcp"],
    });
    expect(result.type).toBe("stdio");
    expect(result.alwaysLoad).toBeUndefined();
  });
});

describe("Claude question permission notifications", () => {
  // Regression for #2612: the attention notification serialized the raw
  // AskUserQuestion input, so both the iOS push and the desktop app showed
  // JSON instead of the question.
  async function requestPermission(
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<Extract<AgentStreamEvent, { type: "permission_requested" }>["request"]> {
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      const internal = session as unknown as {
        handlePermissionRequest: (
          toolName: string,
          input: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => Promise<unknown>;
      };
      void internal.handlePermissionRequest(toolName, input, {}).catch(() => undefined);

      const requested = events.find(
        (event): event is Extract<AgentStreamEvent, { type: "permission_requested" }> =>
          event.type === "permission_requested",
      );
      if (!requested) {
        throw new Error(`no permission was requested for ${toolName}`);
      }
      return requested.request;
    } finally {
      await session.close();
    }
  }

  test("renders the notification as the question and its options", async () => {
    const request = await requestPermission("AskUserQuestion", {
      questions: [
        {
          question: "Which library should we use?",
          header: "Library",
          options: [{ label: "date-fns" }, { label: "Luxon" }],
          multiSelect: false,
        },
      ],
    });

    const payload = buildAgentAttentionNotificationPayload({
      reason: "permission",
      serverId: "srv-2612",
      workspaceId: "workspace-2612",
      agentId: "agent-2612",
      permissionRequest: request,
    });

    expect(payload.body).toBe("Which library should we use? - date-fns / Luxon");
    expect(payload.body).not.toContain('"questions"');
  });

  test("keeps the full question payload for the permission UI", async () => {
    const request = await requestPermission("AskUserQuestion", {
      questions: [
        {
          question: "Which library should we use?",
          header: "Library",
          options: [{ label: "date-fns" }, { label: "Luxon" }],
          multiSelect: false,
        },
      ],
    });

    expect(request.input).toEqual(
      normalizeClaudeAskUserQuestionRequestInput("AskUserQuestion", {
        questions: [
          {
            question: "Which library should we use?",
            header: "Library",
            options: [{ label: "date-fns" }, { label: "Luxon" }],
            multiSelect: false,
          },
        ],
      }),
    );
  });

  test("falls back to the question alone when it has no options", async () => {
    const request = await requestPermission("AskUserQuestion", {
      questions: [{ question: "Ready to deploy?", header: "Deploy", options: [] }],
    });

    const payload = buildAgentAttentionNotificationPayload({
      reason: "permission",
      serverId: "srv-2612",
      workspaceId: "workspace-2612",
      agentId: "agent-2612",
      permissionRequest: request,
    });

    expect(payload.body).toBe("Ready to deploy?");
  });

  test("leaves other tools unsummarised", async () => {
    const request = await requestPermission("Bash", { command: "ls" });

    expect(request.title).toBeUndefined();
    expect(request.description).toBeUndefined();
  });
});

// #659 part B: Vorteo answers Claude Code's removal prompt itself only in Bypass mode, for an
// unanalysable command its own scan finds no delete in, and only when the owner's setting reads
// a clear "on".
describe("Claude automatic answers to removal prompts", () => {
  const UNRESOLVED =
    "Dangerous rm operation not ruled out \u2014 too many nested command substitutions to analyze";
  const NO_DELETE = "cd /work/app && tar -czf /work/archive/app.tgz $(git ls-files)";

  /** Claude Code's own line for a prompt, read as in a running thread. Null writes none. */
  async function sendPromptLine(
    session: object,
    requestId: string,
    line: Record<string, unknown> | string | null,
  ) {
    const output = new PassThrough();
    (session as { hookAsks: HookAskReader }).hookAsks.watch(output);
    const read = createInterface({ input: output })[Symbol.asyncIterator]();
    if (line === null) return;
    const request = { subtype: "can_use_tool", tool_name: "Bash" };
    const text =
      typeof line === "string"
        ? line
        : JSON.stringify({
            type: "control_request",
            request_id: requestId,
            request: { ...request, ...line },
          });
    // Split inside the line: the reader joins chunks, and the SDK's own reader still gets it whole.
    output.write(text.slice(0, 20));
    output.write(`${text.slice(20)}\n`);
    expect((await read.next()).value).toBe(text);
  }

  async function prompt(input: {
    /** The hook fields of Claude Code's own line, the line itself, or null for no line. */
    line?: Record<string, unknown> | string | null;
    setting?: AutoAnswerSetting;
    command?: string;
    decisionReason?: string;
    beforeAnswer?: (session: object) => void;
    times?: number;
    /** Starts a new turn before each prompt, as a thread that keeps going would. */
    newTurnEachTime?: boolean;
  }) {
    let session: Awaited<ReturnType<ClaudeAgentClient["createSession"]>> | null = null;
    const setting: AutoAnswerSetting | undefined = input.setting
      ? async () => {
          input.beforeAnswer?.(session!);
          return input.setting!();
        }
      : undefined;
    session = await new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude/bin",
      autoAnswerSetting: setting,
    }).createSession({ provider: "claude", cwd: process.cwd(), modeId: "bypassPermissions" });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    const internal = session as unknown as {
      handlePermissionRequest: (
        toolName: string,
        input: Record<string, unknown>,
        options: Record<string, unknown>,
      ) => Promise<unknown>;
    };
    const results: unknown[] = [];
    const pending: Promise<unknown>[] = [];
    try {
      for (let index = 0; index < (input.times ?? 1); index += 1) {
        if (input.newTurnEachTime) {
          (session as unknown as { autoAnswersThisTurn: number }).autoAnswersThisTurn = 0;
        }
        const requestId = `request-${index}`;
        await sendPromptLine(session, requestId, input.line === undefined ? {} : input.line);
        const answer = internal
          .handlePermissionRequest(
            "Bash",
            { command: input.command ?? NO_DELETE },
            {
              requestId,
              signal: new AbortController().signal,
              toolUseID: `tool-${index}`,
              decisionReason: input.decisionReason ?? UNRESOLVED,
              suggestions: [
                { type: "addRules", rules: [], behavior: "allow", destination: "session" },
              ],
            },
          )
          .catch(() => "closed");
        pending.push(answer);
        // An automatic answer settles at once; an asked one waits for the owner.
        results.push(
          await Promise.race([answer, new Promise((r) => setTimeout(() => r("asked"), 50))]),
        );
      }
    } finally {
      await session.close();
      await Promise.all(pending);
    }
    const requested = events.flatMap((event) =>
      event.type === "permission_requested" ? [event.request] : [],
    );
    const notes = events.flatMap((event) =>
      event.type === "timeline" && event.item.type === "notification" ? [event.item] : [],
    );
    return { results, requested, notes };
  }

  test.each([
    ["no setting source", undefined],
    ["a setting that reads off", async () => false],
    ["a setting that fails", async () => Promise.reject(new Error("coordinator unreachable"))],
    ["a setting that is not a clear on", async () => "true" as unknown as boolean],
  ])("%s asks", async (_label, setting) => {
    const { results, requested, notes } = await prompt({ setting });
    expect(results).toEqual(["asked"]);
    expect(requested).toHaveLength(1);
    expect(notes).toEqual([]);
  });

  test("with the setting on, allows each call once, applies no rule, records it, and stops at the turn bound", async () => {
    const { results, requested, notes } = await prompt({
      setting: async () => true,
      times: AUTO_ANSWER_TURN_LIMIT + 1,
    });
    expect(results).toHaveLength(AUTO_ANSWER_TURN_LIMIT + 1);
    for (const result of results.slice(0, AUTO_ANSWER_TURN_LIMIT)) {
      expect(result).toEqual({ behavior: "allow", updatedInput: { command: NO_DELETE } });
    }
    // The next one in the same turn asks, and the card says why.
    expect(results[AUTO_ANSWER_TURN_LIMIT]).toBe("asked");
    expect(requested).toHaveLength(1);
    expect(requested[0]!.description).toContain(
      `Vorteo stopped answering automatically: ${AUTO_ANSWER_TURN_LIMIT} removal prompts were already answered in this turn.`,
    );
    const info = notes.filter((note) => note.level === "info");
    expect(info).toHaveLength(AUTO_ANSWER_TURN_LIMIT);
    expect(info[0]!.message).toBe(
      "Approved automatically in Bypass mode: no delete command found.",
    );
    expect(info[0]!.details).toContain(UNRESOLVED);
    expect(info[0]!.details).toContain(NO_DELETE);
  });

  test("new turns cannot reset the bound: past the limit in 10 minutes it asks", async () => {
    const { results, requested } = await prompt({
      setting: async () => true,
      times: AUTO_ANSWER_WINDOW_LIMIT + 1,
      newTurnEachTime: true,
    });
    expect(results.slice(0, AUTO_ANSWER_WINDOW_LIMIT).every((result) => result !== "asked")).toBe(
      true,
    );
    expect(results[AUTO_ANSWER_WINDOW_LIMIT]).toBe("asked");
    expect(requested[0]!.description).toContain("in this thread in the last 10 minutes");
  });

  // Claude Code 2.1.356 names a hook that asked only on its own line, never in the SDK's options.
  test.each([
    [
      "a hook that asked",
      { hook_asked: true, hook_ask_reason: "my guard wants a person" },
      'A Claude Code hook asked for you: "my guard wants a person".',
    ],
    [
      "a hook's own prompt that reads like the removal check",
      { decision_reason_type: "hook", decision_reason: UNRESOLVED },
      "A Claude Code hook asked",
    ],
    ["a hook field with an unknown value", { hook_asked: "yes" }, "A Claude Code hook asked"],
    ["a line that cannot be read", '{"request":{"subtype":"can_use_tool"', "could not read"],
    ["no line", null, "could not read"],
  ])("%s asks, and the card says so", async (_label, line, shown) => {
    const { results, requested, notes } = await prompt({ setting: async () => true, line });
    expect(results).toEqual(["asked"]);
    expect(requested[0]!.description).toContain(shown);
    expect(notes).toEqual([]);
  });

  test("a mode change while the setting is read asks", async () => {
    const { results, requested } = await prompt({
      setting: async () => true,
      beforeAnswer: (session) => {
        (session as { currentMode: string }).currentMode = "default";
      },
    });
    expect(results).toEqual(["asked"]);
    expect(requested).toHaveLength(1);
  });

  test.each([
    ["rm after cd", "mkdir -p /tmp/p/x && cd /tmp/p/x && rm -rf * && ls"],
    ["rm after a heredoc", "cat > a.mjs <<'EOF'\nconsole.log(1)\nEOF\nnode a.mjs; rm -f shots/*"],
    ["rm in a loop", 'for d in a b; do rm -rf "/tmp/$d"; done'],
    ["a command word from a substitution", "$(which rm) -rf build"],
  ])("%s asks and shows the finding", async (_label, command) => {
    const { results, requested } = await prompt({ setting: async () => true, command });
    expect(results).toEqual(["asked"]);
    expect(requested[0]!.metadata?.deleteFinding).toEqual(expect.any(String));
  });

  // The owner turned the delete check off for one thread: tool prompts are approved, no others.
  test("without the delete check, approves tool prompts, and still asks what only the owner decides", async () => {
    const id = "thread-1";
    const logged: string[] = [];
    const open = async (threadId: string) => {
      const mark = { threadId, at: "2026-12-24T00:00:00.000Z" };
      const session = await new ClaudeAgentClient({
        logger: pino({ level: "info" }, { write: (line: string) => void logged.push(line) }),
        resolveBinary: async () => "/test/claude/bin",
      }).createSession(
        {
          provider: "claude",
          cwd: process.cwd(),
          modeId: "bypassPermissions",
          deleteCheckOff: mark,
        },
        { agentId: id },
      );
      const notes: string[] = [];
      session.subscribe((event) => {
        if (event.type === "timeline" && event.item.type === "notification")
          notes.push(`${event.item.message} ${event.item.details ?? ""}`);
      });
      const internal = session as unknown as {
        currentMode: string;
        endDeleteCheckOffOutsideBypass: () => void;
        handlePermissionRequest: (
          toolName: string,
          input: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => Promise<unknown>;
      };
      const ask = async (
        toolName: string,
        input: Record<string, unknown>,
        extra: Record<string, unknown> = {},
        line: Record<string, unknown> = {},
      ) => {
        const requestId = randomUUID();
        await sendPromptLine(session, requestId, line);
        return Promise.race([
          internal
            .handlePermissionRequest(toolName, input, {
              requestId,
              signal: new AbortController().signal,
              toolUseID: "tool-1",
              decisionReason: "Dangerous rm operation on critical path: /etc",
              ...extra,
            })
            .catch(() => "closed"),
          new Promise((resolve) => setTimeout(() => resolve("asked"), 50)),
        ]);
      };
      return { session, internal, notes, ask, mark };
    };
    const rm = { command: "rm -rf /etc/example" };
    const { session, internal, notes, ask, mark } = await open(id);
    const copied = await open("another-thread");
    try {
      // The configuration alone never turns it off; only the manager's word does.
      expect(await ask("Bash", rm)).toBe("asked");
      await session.setDeleteCheckOff!(mark);
      await copied.session.setDeleteCheckOff!(copied.mark);
      expect(await ask("Bash", rm)).toEqual({ behavior: "allow", updatedInput: rm });
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain(rm.command);
      const lines = logged.filter((line) => line.includes("Approved without a delete check"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain("/etc");

      expect(await ask("Bash", rm, { matchedAskRule: { source: "user" } })).toBe("asked");
      expect(await ask("Bash", rm, {}, { hook_asked: true })).toBe("asked");
      // As Claude Code 2.1.356 sends them: an ask rule on a command has no reason, a hook its own.
      for (const decisionReason of [
        undefined,
        "my guard wants a person",
        "Your organization requires approval for this tool",
        "A permission rule denies a command in this shell -c script",
        "Dangerous rm operation of a kind not known yet: /etc",
      ])
        expect(await ask("Bash", rm, { decisionReason }), decisionReason).toBe("asked");
      expect(await ask("ExitPlanMode", { plan: "Tidy up" })).toBe("asked");
      expect(await ask("AskUserQuestion", { questions: [] })).toBe("asked");
      expect(await copied.ask("Bash", rm)).toBe("asked");

      // Another mode ends it, and a return to Bypass does not bring it back.
      internal.currentMode = "default";
      internal.endDeleteCheckOffOutsideBypass();
      await expect(session.setDeleteCheckOff!(mark)).rejects.toThrow("only in Bypass mode");
      internal.currentMode = "bypassPermissions";
      expect(await ask("Bash", rm)).toBe("asked");
      expect(notes).toHaveLength(1);
    } finally {
      await Promise.all([session.close(), copied.session.close()]);
    }
  });

  test("a known dangerous target asks", async () => {
    const { results } = await prompt({
      setting: async () => true,
      decisionReason: "Dangerous rm operation on critical path: /etc",
    });
    expect(results).toEqual(["asked"]);
  });
});

test("pairs Claude summaries with their original boundaries and ignores sidechains and partial lines", () => {
  const content =
    [
      { type: "system", subtype: "compact_boundary", uuid: "first" },
      { type: "user", isCompactSummary: true, message: { content: "  First\n" } },
      { type: "system", subtype: "compact_boundary", uuid: "child", isSidechain: true },
      { type: "user", isCompactSummary: true, isSidechain: true, message: { content: "Child" } },
      { type: "system", subtype: "compact_boundary", uuid: "second" },
      { type: "user", message: { content: "Ordinary message" } },
      {
        type: "user",
        isCompactSummary: true,
        message: {
          content: [
            { type: "text", text: "Second" },
            { type: "text", text: "Still pending.\n" },
          ],
        },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + '\n{"type":';
  expect([...readClaudeCompactionSummaries(content)]).toEqual([
    ["first", "  First\n"],
    ["second", "Second\n\nStill pending.\n"],
  ]);
});

describe("Claude import descriptor scheduling", () => {
  function controlledReads() {
    const started: string[] = [];
    const reads = new Map<
      string,
      { resolve: (value: string) => void; reject: (reason: unknown) => void }
    >();
    const signals = new Map<string, AbortSignal>();
    const sharedScheduler = createImportDescriptorScheduler(
      (candidate: { cacheKey: string }, signal) => {
        started.push(candidate.cacheKey);
        signals.set(candidate.cacheKey, signal);
        return new Promise<string>((resolve, reject) => {
          reads.set(candidate.cacheKey, { resolve, reject });
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    );
    function scheduler(candidates: string[], signal: AbortSignal): Promise<string[]> {
      return sharedScheduler(
        candidates.map((cacheKey) => ({ cacheKey })),
        signal,
      );
    }
    return { scheduler, started, reads, signals };
  }

  test("shares a cold read across overlapping listings and leaves capacity for unrelated work", async () => {
    const { scheduler, started, reads } = controlledReads();
    const signal = new AbortController().signal;
    const overlapping = Array.from({ length: 4 }, () => scheduler(["shared"], signal));
    await vi.waitFor(() => expect(started).toEqual(["shared"]));
    const unrelated = scheduler(["unrelated"], signal);
    await vi.waitFor(() => expect(started).toEqual(["shared", "unrelated"]));
    reads.get("unrelated")!.resolve("unrelated descriptor");
    await expect(unrelated).resolves.toEqual(["unrelated descriptor"]);
    reads.get("shared")!.resolve("shared descriptor");
    await expect(Promise.all(overlapping)).resolves.toEqual(
      Array.from({ length: 4 }, () => ["shared descriptor"]),
    );
    // A settled entry must not become an accidental second cache.
    const later = scheduler(["shared"], signal);
    await vi.waitFor(() => expect(started).toEqual(["shared", "unrelated", "shared"]));
    reads.get("shared")!.resolve("updated descriptor");
    await expect(later).resolves.toEqual(["updated descriptor"]);
  });

  test("cancelling the initiating listing keeps its other subscriber alive", async () => {
    const { scheduler, started, reads } = controlledReads();
    const initiator = new AbortController();
    const first = scheduler(["shared"], initiator.signal);
    const firstRejected = expect(first).rejects.toThrow("First picker closed");
    const second = scheduler(["shared"], new AbortController().signal);
    await vi.waitFor(() => expect(started).toEqual(["shared"]));
    initiator.abort(new Error("First picker closed"));
    await firstRejected;
    reads.get("shared")!.resolve("shared descriptor");
    await expect(second).resolves.toEqual(["shared descriptor"]);
    expect(started).toEqual(["shared"]);
  });

  test("the final subscriber cancellation aborts the read and allows a fresh subscription", async () => {
    const { scheduler, started, signals } = controlledReads();
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = scheduler(["shared"], firstController.signal);
    const second = scheduler(["shared"], secondController.signal);
    const firstRejected = expect(first).rejects.toThrow("First picker closed");
    const secondRejected = expect(second).rejects.toThrow("Final picker closed");
    await vi.waitFor(() => expect(started).toEqual(["shared"]));
    firstController.abort(new Error("First picker closed"));
    await firstRejected;
    expect(signals.get("shared")!.aborted).toEqual(false);
    secondController.abort(new Error("Final picker closed"));
    await secondRejected;
    expect(signals.get("shared")!.aborted).toEqual(true);
    const retryController = new AbortController();
    const retry = scheduler(["shared"], retryController.signal);
    const retryRejected = expect(retry).rejects.toThrow("Retry closed");
    await vi.waitFor(() => expect(started).toEqual(["shared", "shared"]));
    retryController.abort(new Error("Retry closed"));
    await retryRejected;
    expect(signals.get("shared")!.aborted).toEqual(true);
  });

  test("runs four reads per listing and gives a later small listing a bounded turn", async () => {
    const { scheduler, started, reads, signals } = controlledReads();
    const controller = new AbortController();
    const large = scheduler(
      Array.from({ length: 500 }, (_, index) => `large-${index}`),
      controller.signal,
    );
    const largeRejected = expect(large).rejects.toThrow("Fairness check complete");
    await vi.waitFor(() => expect(started).toEqual(["large-0", "large-1", "large-2", "large-3"]));
    const small = scheduler(["small"], new AbortController().signal);
    reads.get("large-0")!.resolve("first descriptor");
    await vi.waitFor(() =>
      expect(started).toEqual(["large-0", "large-1", "large-2", "large-3", "small"]),
    );
    reads.get("small")!.resolve("small descriptor");
    await expect(small).resolves.toEqual(["small descriptor"]);
    controller.abort(new Error("Fairness check complete"));
    await largeRejected;
    expect(signals.get("large-1")!.aborted).toEqual(true);
    expect(signals.get("large-2")!.aborted).toEqual(true);
    expect(signals.get("large-3")!.aborted).toEqual(true);
    expect(started.length).toBeLessThanOrEqual(6);
  });

  test("refills four workers while retaining candidate order after out-of-order completions", async () => {
    const { scheduler, started, reads } = controlledReads();
    const listing = scheduler(["0", "1", "2", "3", "4", "5"], new AbortController().signal);
    await vi.waitFor(() => expect(started).toEqual(["0", "1", "2", "3"]));
    reads.get("3")!.resolve("descriptor-3");
    await vi.waitFor(() => expect(started).toEqual(["0", "1", "2", "3", "4"]));
    reads.get("2")!.resolve("descriptor-2");
    await vi.waitFor(() => expect(started).toEqual(["0", "1", "2", "3", "4", "5"]));
    reads.get("5")!.resolve("descriptor-5");
    reads.get("4")!.resolve("descriptor-4");
    reads.get("1")!.resolve("descriptor-1");
    reads.get("0")!.resolve("descriptor-0");
    await expect(listing).resolves.toEqual([
      "descriptor-0",
      "descriptor-1",
      "descriptor-2",
      "descriptor-3",
      "descriptor-4",
      "descriptor-5",
    ]);
  });

  test("an unexpected read failure cancels sibling workers without starting remaining candidates", async () => {
    const { scheduler, started, reads, signals } = controlledReads();
    const listing = scheduler(["0", "1", "2", "3", "4", "5"], new AbortController().signal);
    const rejected = expect(listing).rejects.toThrow("Unexpected read failure");
    await vi.waitFor(() => expect(started).toEqual(["0", "1", "2", "3"]));
    reads.get("0")!.reject(new TypeError("Unexpected read failure"));
    await rejected;
    expect(signals.get("1")!.aborted).toEqual(true);
    expect(signals.get("2")!.aborted).toEqual(true);
    expect(signals.get("3")!.aborted).toEqual(true);
    expect(started).toEqual(["0", "1", "2", "3"]);
  });

  test("bounds global reads and skips cancelled queued candidates", async () => {
    const { scheduler, started, reads } = controlledReads();
    const controllers = Array.from({ length: 5 }, () => new AbortController());
    const listings = controllers.map((controller, index) =>
      scheduler([`${index}-first`], controller.signal),
    );
    // Attach handlers before aborting any promises.
    function errorMessage(error: Error): string {
      return error.message;
    }
    const settled = listings.map((listing) => listing.catch(errorMessage));
    await vi.waitFor(() => expect(started).toEqual(["0-first", "1-first", "2-first", "3-first"]));
    controllers[4]!.abort(new Error("Queued picker closed"));
    await expect(settled[4]).resolves.toEqual("Queued picker closed");
    controllers[0]!.abort(new Error("Active picker closed"));
    await expect(settled[0]).resolves.toEqual("Active picker closed");
    reads.get("1-first")!.reject(new Error("Stop 1"));
    reads.get("2-first")!.reject(new Error("Stop 2"));
    reads.get("3-first")!.reject(new Error("Stop 3"));
    await expect(Promise.all(settled)).resolves.toEqual([
      "Active picker closed",
      "Stop 1",
      "Stop 2",
      "Stop 3",
      "Queued picker closed",
    ]);
    expect(started).toEqual(["0-first", "1-first", "2-first", "3-first"]);
    // A cancelled queue entry must not consume a later listing's read slot.
    const later = scheduler(["later"], new AbortController().signal);
    await vi.waitFor(() =>
      expect(started).toEqual(["0-first", "1-first", "2-first", "3-first", "later"]),
    );
    reads.get("later")!.resolve("later descriptor");
    await expect(later).resolves.toEqual(["later descriptor"]);
  });
});

test("compaction parsing keeps later valid records after a corrupt row", () => {
  const content =
    [
      JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "retained" }),
      "{corrupt history row",
      JSON.stringify({
        type: "user",
        isCompactSummary: true,
        message: { content: "  Preserved summary\n" },
      }),
      JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        uuid: "sidechain",
        isSidechain: true,
      }),
      JSON.stringify({
        type: "user",
        isCompactSummary: true,
        isSidechain: true,
        message: { content: "Excluded" },
      }),
    ].join("\n") + "\n";
  expect([...readClaudeCompactionSummaries(content)]).toEqual([
    ["retained", "  Preserved summary\n"],
  ]);
});

test.runIf(process.platform !== "win32")(
  "provider env.PATH overrides the daemon PATH when resolving claude and its version",
  async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "claude-path-env-")));
    const daemonDir = path.join(root, "daemon-bin");
    const providerDir = path.join(root, "provider-bin");
    await fs.mkdir(daemonDir, { recursive: true });
    await fs.mkdir(providerDir, { recursive: true });
    const daemonClaude = path.join(daemonDir, "claude");
    const providerClaude = path.join(providerDir, "claude");
    await fs.writeFile(daemonClaude, "#!/bin/sh\necho '2.1.280 (Claude Code)'\n", { mode: 0o755 });
    await fs.writeFile(providerClaude, "#!/bin/sh\necho '2.1.321 (Claude Code)'\n", {
      mode: 0o755,
    });
    const previousPath = process.env.PATH;
    process.env.PATH = daemonDir;
    try {
      const runtimeSettings = { env: { PATH: providerDir } };
      await expect(resolveClaudeBinary(runtimeSettings)).resolves.toBe(providerClaude);
      await expect(resolveClaudeCodeVersion(runtimeSettings)).resolves.toBe("2.1.321");
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
