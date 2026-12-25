import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDefaults, compilerFor, generate } from "../../scripts/generate-validation-aot.mjs";
import { createJiti } from "jiti";
import { z } from "zod";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  PluginRpcInvokeResponseSchema,
  parseServerInfoStatusPayload,
  SessionOutboundMessageSchema,
  WorkspaceDescriptorPayloadSchema,
  WSInboundMessageSchema,
  WSOutboundMessageSchema,
} from "../../src/messages.js";
import {
  SessionOutboundMessageValidators,
  WSInboundMessageSchema as compiledInbound,
} from "../../src/generated/validation/ws-outbound.aot.js";
import {
  MutableDaemonConfigSchema,
  parseServerInfoStatusPayload as parseCompiledStatus,
} from "../../src/validation/client.js";
import { UsageLimitHoldSchema } from "../../src/usage-limit.js";
import { validateWSOutboundMessage } from "../../src/validation/ws-outbound.js";

interface GeneratedSchema {
  safeParse(input: unknown): { success: boolean; data?: unknown };
}

const protocolRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const generatedWSOutboundPath = resolve(
  protocolRoot,
  "src/generated/validation/ws-outbound.aot.ts",
);
function compileInlineSchema(sourceSchema: string): GeneratedSchema {
  const jiti = createJiti(import.meta.url, { moduleCache: false });
  checkDefaults("fixture.ts", sourceSchema);
  const { SourceSchema } = jiti.evalModule(
    `import { z } from "zod";
${sourceSchema}
export { SourceSchema };`,
    { filename: fileURLToPath(import.meta.url) },
  ) as { SourceSchema: z.ZodType };
  const { visit, lines } = compilerFor();
  const id = visit(SourceSchema);
  const generated = jiti.evalModule(
    `
    import * as v from "../../src/validation/compiled.js";
    ${lines.join("\n")}
    export const Schema = v.validator(${id});
  `,
    { filename: fileURLToPath(import.meta.url) },
  ) as { Schema: GeneratedSchema };
  return generated.Schema;
}

describe("WS outbound zod-aot validation", () => {
  it("validates recursive JSON inside provider login messages", () => {
    const schema = compileInlineSchema("const SourceSchema = z.json();");
    const valid = { nested: [null, { active: true, label: "a", count: 1 }] };
    expect(schema.safeParse(valid)).toEqual({ success: true, data: valid });
    expect(schema.safeParse({ nested: [{ count: Number.NaN }] }).success).toBe(false);
    expect(schema.safeParse({ nested: [new Map()] }).success).toBe(false);
  });

  it("applies defaults inside discriminated-union branches", () => {
    const schema = compileInlineSchema(`
const SourceSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("with_default"),
    enabled: z.boolean().default(true),
  }),
  z.object({
    type: z.literal("without_default"),
    label: z.string(),
  }),
]);
`);

    expect(schema.safeParse({ type: "with_default" })).toMatchObject({
      success: true,
      data: { type: "with_default", enabled: true },
    });
  });

  it("routes tool-call-like status unions through the current sequential item union", () => {
    const schema = compileInlineSchema(`
const ToolCallItemSchema = z.discriminatedUnion("status", [
  z.object({ type: z.literal("tool_call"), status: z.literal("running"), callId: z.string() }),
  z.object({ type: z.literal("tool_call"), status: z.literal("completed"), callId: z.string(), output: z.string() }),
  z.object({ type: z.literal("tool_call"), status: z.literal("failed"), callId: z.string(), error: z.string() }),
  z.object({ type: z.literal("tool_call"), status: z.literal("canceled"), callId: z.string() }),
]);

const TimelineItemSchema = z.union([
  z.object({ type: z.literal("assistant_message"), text: z.string() }),
  ToolCallItemSchema,
]);

const SourceSchema = z.object({
  item: TimelineItemSchema,
});
`);

    expect(
      schema.safeParse({ item: { type: "tool_call", status: "running", callId: "run" } }),
    ).toMatchObject({
      success: true,
      data: { item: { type: "tool_call", status: "running", callId: "run" } },
    });
    expect(
      schema.safeParse({
        item: { type: "tool_call", status: "completed", callId: "done", output: "ok" },
      }),
    ).toMatchObject({
      success: true,
      data: { item: { type: "tool_call", status: "completed", callId: "done", output: "ok" } },
    });
    expect(
      schema.safeParse({
        item: { type: "tool_call", status: "failed", callId: "fail", error: "boom" },
      }),
    ).toMatchObject({
      success: true,
      data: { item: { type: "tool_call", status: "failed", callId: "fail", error: "boom" } },
    });
    expect(
      schema.safeParse({ item: { type: "tool_call", status: "canceled", callId: "stop" } }),
    ).toMatchObject({
      success: true,
      data: { item: { type: "tool_call", status: "canceled", callId: "stop" } },
    });
  });

  it("accepts a minimal valid envelope and rejects a corrupted envelope", () => {
    expect(validateWSOutboundMessage({ type: "pong" }).success).toBe(true);
    expect(validateWSOutboundMessage({ type: "not_a_message" }).success).toBe(false);
  });

  it("preserves correlated gateway Test results through generated validation", () => {
    const envelope = (payload: unknown) => ({
      type: "session",
      message: { type: "provider.gateway.test.response", payload },
    });
    const requestId = "fixture-gateway-request";
    for (const payload of [
      { requestId, outcome: "ok", models: ["model-a"] },
      { requestId, outcome: "refused" },
    ]) {
      const message = envelope(payload);
      expect(validateWSOutboundMessage(message)).toEqual({ success: true, data: message });
    }
    expect(validateWSOutboundMessage(envelope({ requestId, outcome: "ok" })).success).toBe(false);
  });

  it("rejects oversized fields on a correlated gateway Test request", () => {
    const draft = {
      type: "provider.gateway.test.request",
      requestId: "fixture-gateway-request",
      address: "https://gateway.example.test",
      key: "fixture-key",
    };
    const valid = (message: typeof draft) =>
      WSInboundMessageSchema.safeParse({ type: "session", message }).success;
    expect(valid(draft)).toBe(true);
    expect(valid({ ...draft, address: "a".repeat(2_049) })).toBe(false);
    expect(valid({ ...draft, key: "k".repeat(4_097) })).toBe(false);
  });

  it("accepts project config responses with and without setup commit status", () => {
    const payload = {
      requestId: "project-config-read",
      repoRoot: "/repo",
      ok: true,
      config: null,
      revision: null,
    };
    const envelope = (
      responsePayload: typeof payload & {
        hasUncommittedWorktreeSetupChanges?: boolean;
      },
    ) => ({
      type: "session",
      message: {
        type: "read_project_config_response",
        payload: responsePayload,
      },
    });

    expect(validateWSOutboundMessage(envelope(payload)).success).toBe(true);
    expect(
      validateWSOutboundMessage(envelope({ ...payload, hasUncommittedWorktreeSetupChanges: true }))
        .success,
    ).toBe(true);
  });

  it("a usage-limit hold accepts older, known, and future model-family fields", () => {
    const hold = { stoppedAt: "2026-12-07T20:00:00.000Z", attempts: 0 };
    const olderSchema = UsageLimitHoldSchema.omit({ claudeModelFamily: true });
    for (const storedHold of [
      hold,
      { ...hold, claudeModelFamily: "fable" },
      { ...hold, claudeModelFamily: "saga" },
    ]) {
      expect(UsageLimitHoldSchema.parse(storedHold)).toEqual(storedHold);
      expect(olderSchema.parse(storedHold)).toEqual(hold);
      const wire = {
        type: "session",
        message: {
          type: "agent.usage_limit.set_resume.response",
          payload: { agentId: "agent-1", requestId: "request-1", hold: storedHold, error: null },
        },
      };
      expect(validateWSOutboundMessage(wire)).toEqual({ success: true, data: wire });
    }
  });

  it("accepts a compact provider snapshot envelope", () => {
    const envelope = {
      type: "session",
      message: {
        type: "get_providers_snapshot_response",
        payload: {
          entries: [],
          compactSnapshot: {
            entries: [
              {
                provider: "pi",
                status: "ready",
                enabled: true,
                models: [{ id: "model-a", label: "Model A", thinkingSet: 0 }],
              },
            ],
            thinkingSets: [
              {
                options: [{ id: "high", label: "High", isDefault: true }],
                defaultOptionId: "high",
              },
            ],
          },
          snapshotHash: "snapshot-hash",
          generatedAt: "2026-08-04T00:00:00.000Z",
          requestId: "provider-snapshot",
        },
      },
    };

    expect(validateWSOutboundMessage(envelope)).toEqual({
      success: true,
      data: envelope,
    });
    envelope.message.payload.compactSnapshot.entries[0].models[0].thinkingSet = -1;
    expect(validateWSOutboundMessage(envelope).success).toBe(false);
  });

  it.each([
    {
      name: "dedicated attention message",
      message: {
        type: "agent_attention_required",
        payload: {
          agentId: "agent-1",
          reason: "finished",
          timestamp: "2026-07-22T18:00:00.000Z",
          shouldNotify: true,
          notification: {
            title: "Agent finished",
            body: "Done",
            data: {
              serverId: "server-1",
              workspaceId: "workspace-1",
              agentId: "agent-1",
              reason: "finished",
            },
          },
        },
      },
    },
    {
      name: "agent stream attention event",
      message: {
        type: "agent_stream",
        payload: {
          agentId: "agent-1",
          timestamp: "2026-07-22T18:00:00.000Z",
          event: {
            type: "attention_required",
            provider: "codex",
            reason: "finished",
            timestamp: "2026-07-22T18:00:00.000Z",
            shouldNotify: true,
            notification: {
              title: "Agent finished",
              body: "Done",
              data: {
                serverId: "server-1",
                workspaceId: "workspace-1",
                agentId: "agent-1",
                reason: "finished",
              },
            },
          },
        },
      },
    },
  ])("preserves workspaceId in a $name", ({ message }) => {
    const envelope = { type: "session", message };

    expect(validateWSOutboundMessage(envelope)).toEqual({
      success: true,
      data: envelope,
    });
  });

  it("ships compact ESM without schema imports and matches every session tag", async () => {
    const generated = await readFile(generatedWSOutboundPath, "utf8");
    expect(Buffer.byteLength(generated)).toBeLessThan(800_000);
    const imports = [...generated.matchAll(/^import (?!type ).*from "([^"]+)"/gm)].map(
      (match) => match[1],
    );
    expect(imports.every((path) => path.startsWith(".") && path.endsWith(".js"))).toBe(true);
    expect(Object.keys(SessionOutboundMessageValidators)).toEqual(
      SessionOutboundMessageSchema.options.map((option) => option.shape.type.value),
    );
    for (const type of ["unknown", "constructor", "__proto__", "toString"]) {
      expect(validateWSOutboundMessage({ type: "session", message: { type } }).success).toBe(false);
    }
  });

  it("allocates fresh list and nested object defaults without changing the input", () => {
    const payload = {
      requestId: "workspaces",
      entries: [],
      pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
    };
    const wire = { type: "session", message: { type: "fetch_workspaces_response", payload } };
    const first = validateWSOutboundMessage(wire);
    const second = validateWSOutboundMessage(wire);
    expect(first).toEqual(WSOutboundMessageSchema.safeParse(wire));
    expect(second).toEqual(first);
    expect(payload).not.toHaveProperty("emptyProjects");
    function defaults(result: typeof first) {
      if (
        !result.success ||
        result.data.type !== "session" ||
        result.data.message.type !== "fetch_workspaces_response"
      )
        throw new Error("Expected workspaces");
      return result.data.message.payload.emptyProjects;
    }
    expect(defaults(first)).not.toBe(defaults(second));

    const config = { mcp: { injectIntoAgents: false } };
    const a = MutableDaemonConfigSchema.parse(config);
    const b = MutableDaemonConfigSchema.parse(config);
    expect(a.metadataGeneration).not.toBe(b.metadataGeneration);
    expect(a.metadataGeneration.providers).not.toBe(b.metadataGeneration.providers);
    a.browserTools.enabled = true;
    expect(b.browserTools.enabled).toBe(false);
  });

  it("matches request validation, attachment filtering and server information normalization", () => {
    const request = {
      type: "send_agent_message_request",
      agentId: "agent",
      requestId: "request",
      text: "hello",
      attachments: [
        { type: "future" },
        { type: "text", mimeType: "text/plain", text: "body", contextKind: "future" },
      ],
      unknownField: true,
    };
    for (const message of [request, { ...request, agentId: null }]) {
      const wire = { type: "session", message };
      const expected = WSInboundMessageSchema.safeParse(wire);
      const actual = compiledInbound.safeParse(wire);
      expect(expected.success).toBe(message === request);
      expect(actual.success && actual.data).toEqual(expected.success && expected.data);
    }
    const info = { status: "server_info", serverId: " id ", hostname: 42, version: " v " };
    for (const payload of [
      info,
      { ...info, capabilities: { voice: false } },
      { ...info, serverId: " " },
    ]) {
      expect(parseCompiledStatus(payload)).toEqual(parseServerInfoStatusPayload(payload));
    }
  });

  it("matches Zod at the browser URL, project port and timeline compatibility boundaries", () => {
    const browser = (url: string) => ({
      type: "browser.automation.execute.request",
      requestId: "browser",
      command: { command: "new_tab", args: { url } },
    });
    const project = (range: string) => ({
      type: "read_project_config_response",
      payload: {
        requestId: "project",
        repoRoot: "/repo",
        ok: true,
        config: { worktree: { servicePorts: { range } } },
        revision: null,
      },
    });
    expect(validateWSOutboundMessage({ type: "session", message: browser("bad") }).success).toBe(
      false,
    );
    for (const message of [
      browser("https://example.org"),
      browser("file:///tmp"),
      project(" 1-65535 "),
      project("90-80"),
      project("1-65536"),
      { type: "pull_request_timeline_response" },
      {
        type: "pull_request_timeline_response",
        payload: {
          items: [{ kind: "future", reviewState: "approved" }],
          error: { kind: "future" },
        },
      },
      { type: "pull_request_timeline_response", payload: { items: [null] } },
    ]) {
      const wire = { type: "session", message };
      const expected = WSOutboundMessageSchema.safeParse(wire);
      const actual = validateWSOutboundMessage(wire);
      expect(actual.success && actual.data).toEqual(expected.success && expected.data);
    }
  });

  it("accepts a forge.search.response envelope", () => {
    const result = validateWSOutboundMessage({
      type: "session",
      message: {
        type: "forge.search.response",
        payload: {
          items: [
            {
              kind: "change_request",
              number: 17,
              title: "Fix search",
              url: "https://gitlab.com/acme/repo/-/merge_requests/17",
              state: "open",
              body: null,
              labels: [],
            },
          ],
          authState: "authenticated",
          error: null,
          requestId: "search-forge",
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("accepts sidebar state snapshots with and without folders", () => {
    const state = {
      projectOrder: ["p"],
      pinnedWorkspaceOrder: [],
      workspaceOrderByProject: {},
      collapsedProjects: {},
      collapsedWorkspaceGroups: {},
      collapsedPinned: false,
      groupMode: "project",
      hostFilters: [],
      projectFilters: [],
      labelFilters: [],
    };
    const folders = {
      sidebarFolders: {
        f: {
          id: "f",
          name: "Clients",
          parentId: null,
          scope: { kind: "project", projectKey: "p" },
          createdAt: "2026-10-22T00:00:00.000Z",
        },
      },
      itemFolder: { "srv:w": "f" },
      childOrder: { "project:p": ["folder:f"] },
      collapsedFolders: { f: true },
    };
    for (const snapshotState of [state, { ...state, ...folders }]) {
      const result = validateWSOutboundMessage({
        type: "session",
        message: {
          type: "sidebar.state.read.response",
          payload: { requestId: "sidebar", snapshot: { revision: 3, state: snapshotState } },
        },
      });
      expect(result.success).toBe(true);
    }
    expect(
      validateWSOutboundMessage({
        type: "session",
        message: {
          type: "sidebar.state.read.response",
          payload: {
            requestId: "sidebar-conditional",
            snapshot: { revision: 3, state: null },
            notModified: true,
          },
        },
      }).success,
    ).toBe(true);
    expect(
      validateWSOutboundMessage({
        type: "session",
        message: {
          type: "sidebar.state.changed",
          payload: {
            subscriptionId: "sub_sidebar",
            revision: 4,
            state,
          },
        },
      }).success,
    ).toBe(true);
    expect(
      validateWSOutboundMessage({
        type: "session",
        message: {
          type: "schedule.changed",
          payload: {
            subscriptionId: "sub_sched",
            scheduleId: "sched_123",
            kind: "upsert",
          },
        },
      }).success,
    ).toBe(true);
    expect(
      validateWSOutboundMessage({
        type: "session",
        message: {
          type: "schedule.changed",
          payload: {
            scheduleId: "sched_123",
            kind: "delete",
          },
        },
      }).success,
    ).toBe(true);
  });

  it("accepts graph runs with words and fields this app does not know yet", () => {
    const run = {
      runId: "run-1",
      name: "Build one piece",
      startedByAgentId: "agent-1",
      state: "resting",
      restingUntil: "2027-01-01T00:00:00.000Z",
    };
    const nodes = [
      { id: "0", parentId: null, kind: "step", name: "Plan", doer: { by: "robot" }, state: "odd" },
      { id: "1", parentId: null, kind: "spiral", turns: 3 },
      { id: "1.0", parentId: "1", kind: "step", state: "at-work", threadId: "agent-2" },
    ];
    for (const message of [
      { type: "graph.run.changed", payload: { run } },
      // A run whose record is damaged may say nothing but its id.
      {
        type: "graph.run.list.response",
        payload: { requestId: "r", runs: [run, { runId: "run-2", state: "damaged" }], error: null },
      },
      {
        type: "graph.run.get.response",
        payload: { requestId: "r", runId: "run-1", run: { ...run, nodes }, error: null },
      },
      {
        type: "graph.run.stop.response",
        payload: { requestId: "r", runId: "run-1", accepted: false, code: "odd", error: "No." },
      },
    ]) {
      expect(validateWSOutboundMessage({ type: "session", message }).success).toBe(true);
    }
    // A graph of a later format, and a problem of a later kind, still arrive whole.
    const graph = { graphId: "ship", version: 3, starred: true };
    const answered = { code: null, error: null };
    const problems = [{ place: "1.p:0", rule: "C99", reason: "No.", hint: "Add a step." }];
    for (const message of [
      { type: "graph.changed", payload: { graph } },
      { type: "graph.list.response", payload: { requestId: "r", graphs: [graph], ...answered } },
      {
        type: "graph.get.response",
        payload: {
          requestId: "r",
          graphId: "ship",
          graph: { format: 9, items: [{ kind: "spiral" }] },
          versions: [1, 3],
          ...answered,
        },
      },
      {
        type: "graph.save.response",
        payload: { requestId: "r", graph: null, code: "odd", problems, error: "No." },
      },
    ]) {
      const checked = validateWSOutboundMessage({ type: "session", message });
      expect(checked).toMatchObject({ success: true, data: { message } });
    }
    // So does a project in a state, or an issue with a result, that this app has no word for.
    const issue = { runId: "issue-7-x", issue: 7, graphVersion: 3, beganAt: "now", result: "odd" };
    const paths = [{ path: "sideways", issues: 1 }];
    const report = { matchedInARow: 1, matchesNeeded: 20, paths, issues: [issue], likely: true };
    const about = { projectId: "p", repository: "a/b", graph: { graphId: "ship", version: 3 } };
    const projects = [{ ...about, state: "resting", since: "now", report }];
    const [project] = projects;
    for (const message of [
      {
        type: "graph.practice.get.response",
        payload: { requestId: "r", graphId: "ship", projects, ...answered },
      },
      {
        type: "graph.practice.set.response",
        payload: { requestId: "r", projectId: "p", project, ...answered },
      },
      { type: "graph.practice.changed", payload: { projectId: "p" } },
    ]) {
      const checked = validateWSOutboundMessage({ type: "session", message });
      expect(checked).toMatchObject({ success: true, data: { message } });
    }
    // A daemon that does not run graphs, or has them off, says nothing about them.
    for (const features of [{}, { graphRuns: false }, { graphRuns: true, graphPractice: true }]) {
      const payload = { status: "server_info", serverId: "s", features };
      const message = { type: "status", payload };
      expect(validateWSOutboundMessage({ type: "session", message }).success).toBe(true);
    }
  });

  it("accepts a legacy github_search_response envelope", () => {
    const result = validateWSOutboundMessage({
      type: "session",
      message: {
        type: "github_search_response",
        payload: {
          items: [
            {
              kind: "pr",
              number: 42,
              title: "Legacy PR",
              url: "https://github.com/acme/repo/pull/42",
              state: "open",
              body: null,
              labels: [],
            },
          ],
          featuresEnabled: true,
          githubFeaturesEnabled: true,
          authState: "authenticated",
          error: null,
          requestId: "search-github",
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("keeps generated parsers small and both outputs deterministic and fresh", async () => {
    const generated = await generate();
    for (const [name, source] of Object.entries(generated)) {
      const existing = await readFile(resolve(dirname(generatedWSOutboundPath), name), "utf8");
      expect(existing === source, name).toBe(true);
    }
    const lines = generated["ws-outbound.aot.ts"].split("\n");
    const functions = lines.filter((line) => line.startsWith("const s"));
    expect(Math.max(...functions.map((line) => line.length))).toBeLessThan(1_000_000);
    expect(functions.length).toBeGreaterThan(1);
  });

  it("rejects dynamic defaults and unregistered transforms at generation", () => {
    for (const value of ["() => false", "Date.now()", "undefined", "{ key: new Date() }"]) {
      expect(() => checkDefaults("fixture.ts", `z.unknown().default(${value})`)).toThrow(
        /JSON literal/,
      );
    }
    expect(() => checkDefaults("fixture.ts", 'z.string()["default"](() => "x")')).toThrow(
      /JSON literal/,
    );
    const unsupported = z.string().transform((x) => x);
    expect(() => compilerFor().visit(unsupported)).toThrow(/Unsupported wire transform/);
  });

  it("keeps the workspace timestamp input and output contract", () => {
    const field = WorkspaceDescriptorPayloadSchema.in.shape.statusEnteredAt;
    const legacy = z
      .string()
      .nullish()
      .transform((value) => value ?? null);
    expectTypeOf<z.input<typeof field>>().toEqualTypeOf<z.input<typeof legacy>>();
    expectTypeOf<z.output<typeof field>>().toEqualTypeOf<z.output<typeof legacy>>();
    for (const value of [undefined, null, "2026-01-01", 42]) {
      const actual = field.safeParse(value);
      const expected = legacy.safeParse(value);
      expect(actual.success && actual.data).toEqual(expected.success && expected.data);
    }
  });

  it("keeps nested union issue paths rooted at the envelope", () => {
    // Generated validators root branch issues at the input; runtime Zod reports them relative to the union.
    const envelope = {
      type: "session",
      message: {
        type: "read_project_config_response",
        payload: { repoRoot: "/repo", ok: true, config: {}, revision: { mtimeMs: 1, size: 1 } },
      },
    };
    const paths = (issues: z.core.$ZodIssue[]): PropertyKey[][] =>
      issues.flatMap((issue) => [
        issue.path,
        ...(issue.code === "invalid_union" ? paths(issue.errors.flat()) : []),
      ]);

    const result = validateWSOutboundMessage(envelope);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(z.ZodError);
    expect(paths(result.error.issues)).toEqual([
      ["message", "payload"],
      ["message", "payload", "requestId"],
      ["message", "payload", "requestId"],
      ["message", "payload", "ok"],
      ["message", "payload", "error"],
    ]);
  });

  it("applies defaults from the matching session message schema", () => {
    const envelope = {
      type: "session",
      message: {
        type: "agent_update",
        payload: {
          kind: "upsert",
          agent: {
            id: "agent-1",
            provider: "claude",
            cwd: "/repo",
            model: "model",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            lastUserMessageAt: "2026-01-01T00:00:00.000Z",
            status: "initializing",
            capabilities: {
              supportsStreaming: false,
              supportsSessionPersistence: false,
              supportsDynamicModes: false,
              supportsMcpServers: false,
              supportsReasoningStream: false,
              supportsToolInvocations: false,
            },
            currentModeId: "default",
            availableModes: [],
            pendingPermissions: [],
            persistence: { provider: "claude", sessionId: "session-1" },
            title: "Agent",
          },
        },
      },
    };

    const result = validateWSOutboundMessage(envelope);
    const expected = WSOutboundMessageSchema.safeParse(envelope);

    expect(expected.success).toBe(true);
    expect(result).toEqual(expected);
    expect(result.success && result.data).toMatchObject({
      message: { payload: { agent: { capabilities: { supportsRewindConversation: false } } } },
    });
  });
});

it("retains compaction inspection data on the generated wire boundary and accepts older events", () => {
  const inspection = {
    summary: { type: "text", text: "  Original summary\n" },
    postTokens: 500,
    firstKeptEntryId: "kept-1",
  };
  function envelope(item: object) {
    return {
      type: "session",
      message: {
        type: "agent_stream",
        payload: {
          agentId: "agent-1",
          timestamp: "2026-10-07T12:00:00.000Z",
          event: { type: "timeline", provider: "pi", item },
        },
      },
    };
  }
  const detailed = envelope({
    type: "compaction",
    status: "completed",
    compactionId: "compact-1",
    preTokens: 12000,
    inspection,
  });
  expect(validateWSOutboundMessage(detailed)).toMatchObject({
    success: true,
    data: detailed,
  });
  expect(
    validateWSOutboundMessage(envelope({ type: "compaction", status: "completed" })).success,
  ).toBe(true);
  const invalid = envelope({
    type: "compaction",
    status: "completed",
    inspection: { summary: { type: "text", text: 42 } },
  });
  expect(validateWSOutboundMessage(invalid).success).toBe(false);
});

it("accepts omitted RPC output so the receiving client can apply schema defaults", () => {
  const message = { type: "plugin.rpc.invoke.response", payload: { requestId: "default-output" } };
  expect(PluginRpcInvokeResponseSchema.safeParse(message).success).toBe(true);
});
