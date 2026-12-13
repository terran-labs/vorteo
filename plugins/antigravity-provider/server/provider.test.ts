import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyAntigravityQuotaMessage,
  createAntigravityProvider,
  parseAntigravityResetDurationMs,
} from "./provider.js";
import { AntigravityUsage, stripAcpSubcommand } from "./usage.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function launchAgent(source: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-acp-"));
  directories.push(directory);
  const executable = path.join(directory, "agy.cjs");
  await writeFile(executable, source);
  return {
    directory,
    executable,
    launch: {
      command: process.execPath,
      args: [executable, "acp"],
      env: { CAPTURE: path.join(directory, "requests.ndjson") },
    },
  };
}

it("uses clean agy acp command without --disable-telemetry and on_demand catalog refresh", () => {
  const provider = createAntigravityProvider();
  expect(provider.command).toEqual(["agy", "acp"]);
  expect(provider.catalogRefresh).toBe("on_demand");
});

it("rejects agy versions older than 1.5.1 without spawning agy acp", async () => {
  const { launch } = await launchAgent(`
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
    if (process.argv.includes("acp")) process.exit(1);
    if (process.argv.includes("--version")) console.log("1.5.0");
  `);
  const provider = createAntigravityProvider();
  expect(await provider.status!({ launch })).toEqual({
    available: false,
    diagnostic: [
      "Antigravity CLI 1.5.0 is older than 1.5.1. Update Antigravity CLI to 1.5.1 or later (earlier versions restrict model access for ACP clients).",
      "SSH session: no",
      "Sign-in: can differ from agy over SSH",
    ].join("\n"),
  });
  const invocations = (await readFile(launch.env.CAPTURE, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(invocations).toHaveLength(1);
  expect(invocations[0]).toContain("--version");
  expect(invocations[0]).not.toContain("acp");
});

it("memoizes agy --version by binary stat across repeated status() checks", async () => {
  const { executable, launch } = await launchAgent(`
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
    if (process.argv.includes("--version")) console.log("1.5.18");
  `);
  const provider = createAntigravityProvider();
  expect(await provider.status!({ launch })).toMatchObject({ available: true });
  expect(await provider.status!({ launch })).toMatchObject({ available: true });
  const beforeModify = (await readFile(launch.env.CAPTURE, "utf8")).trim().split("\n");
  expect(beforeModify).toHaveLength(1);

  // Modifying the binary invalidates the stat-keyed memoization.
  await writeFile(
    executable,
    `
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
    if (process.argv.includes("--version")) console.log("1.5.0");
  `,
  );
  expect(await provider.status!({ launch })).toMatchObject({
    available: false,
    diagnostic: expect.stringContaining("1.5.0 is older than 1.5.1"),
  });
  const afterModify = (await readFile(launch.env.CAPTURE, "utf8")).trim().split("\n");
  expect(afterModify).toHaveLength(2);
});

const versionedCliAgent = `
  if (process.argv.includes("--version")) {
    console.log("1.5.18");
    process.exit(0);
  }
  process.exit(1);
`;

describe("diagnostic", () => {
  it("says agy runs outside an SSH session when the daemon has no SSH variables", async () => {
    const { launch } = await launchAgent(versionedCliAgent);
    expect(await createAntigravityProvider().status!({ launch })).toEqual({
      available: true,
      diagnostic: "SSH session: no\nSign-in: can differ from agy over SSH",
    });
  });

  it.each(["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"])(
    "says agy runs in an SSH session when the daemon has %s",
    async (variable) => {
      const { launch } = await launchAgent(versionedCliAgent);
      const env = { ...launch.env, [variable]: "set" };
      expect(await createAntigravityProvider().status!({ launch: { ...launch, env } })).toEqual({
        available: true,
        diagnostic: `SSH session: yes (${variable})\nSign-in: can differ from agy outside SSH`,
      });
    },
  );

  it("says whether agy runs in an SSH session when --version fails", async () => {
    const { launch } = await launchAgent(`process.exit(1);`);
    const env = { ...launch.env, SSH_CONNECTION: "set" };
    expect(await createAntigravityProvider().status!({ launch: { ...launch, env } })).toEqual({
      available: false,
      diagnostic: [
        "Antigravity CLI did not report its version. Install Antigravity 1.5.1 or later.",
        "SSH session: yes (SSH_CONNECTION)",
        "Sign-in: can differ from agy outside SSH",
      ].join("\n"),
    });
  });
});

it("publishes Antigravity skills separately from built-in commands", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1 } });
      }
      if (method === "session/new") {
        send({ id, result: { sessionId: "native", modes: {
          currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
        } } });
        send({ method: "session/update", params: { sessionId: "native", update: {
          sessionUpdate: "available_commands_update",
          availableCommands: ["goal", "compact", "schedule", "browser", "plan", "grill-me",
            "teamwork", "learn", "boost", "agy-customizations", "antigravity-guide", "diagnose"]
            .map(name => ({ name, description: name })),
        } } });
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: [],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "new",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() =>
        events.find(
          (event) => event.type === "session.commands" || event.type === "request.failed",
        ),
      )
      .toMatchObject({ type: "session.commands" });
    await expect
      .poll(() => events.find((event) => event.type === "session.commands")?.commands)
      .toEqual([
        ...[
          "goal",
          "compact",
          "schedule",
          "browser",
          "plan",
          "grill-me",
          "teamwork",
          "learn",
          "boost",
        ].map((name) => ({ name, description: name, kind: "command" })),
        ...["agy-customizations", "antigravity-guide", "diagnose"].map((name) => ({
          name,
          description: name,
          kind: "skill",
        })),
      ]);
  } finally {
    await connection.close();
  }
});

it.each([true, false])(
  "loads a saved stream-JSON session with ACP system prompt support %s",
  async (supportsSystemPrompt) => {
    const { directory, launch } = await launchAgent(`
      if (process.argv.includes("--version")) {
        console.log("1.5.18");
        process.exit(0);
      }
      const { appendFileSync } = require("node:fs");
      const { createInterface } = require("node:readline");
      const configOptions = [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon",
          options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }, { value: "gemini-4-neon-high", name: "Gemini 4 Neon High" }] },
        { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "low",
          options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
        { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "accept-edits",
          options: [{ value: "default", name: "Default" }, { value: "accept-edits", name: "Accept edits" }] },
      ];
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        appendFileSync(process.env.CAPTURE, line + "\\n");
        const { id, method, params } = JSON.parse(line);
        switch (method) {
          case "initialize":
            send({ id, result: { protocolVersion: 1, agentCapabilities: {
              loadSession: true,
              _meta: { antigravity: { systemPrompt: { append: ${supportsSystemPrompt} } } },
            } } });
            break;
          case "session/load":
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Saved reply" },
            } } });
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "write", name: "write_file", title: "File notes.txt",
              status: "completed", kind: "edit", rawInput: { Path: "/repo/notes.txt", Content: "hello" },
            } } });
            send({ id, result: { configOptions } });
            break;
          case "session/set_config_option":
            configOptions.find(option => option.id === params.configId).currentValue = params.value;
            send({ id, result: { configOptions } });
            break;
          case "session/close":
            send({ id, result: {} });
            break;
        }
      });
    `);
    const provider = createAntigravityProvider();
    expect(await provider.status!({ launch })).toMatchObject({ available: true });
    const connection = await provider.connect({
      launch,
      clientInfo: { name: "paseo", title: "Paseo", version: "0.17.5" },
      versions: [1],
      capabilities: ["session.configure", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "restore",
        sessionId: "test",
        history: "replay",
        persistence: { version: 1, data: { conversationId: "saved-conversation" } },
        config: {
          cwd: directory,
          model: "gemini-3.8-flash-high",
          mode: "full-access",
          systemPrompt: "A test system instruction",
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
        },
      });
      await expect
        .poll(
          () =>
            events.find(
              (event) => event.type === "session.ready" || event.type === "request.failed",
            ),
          { timeout: 3_000 },
        )
        .toMatchObject({ type: "session.ready" });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.opened",
          persistence: { version: 1, data: { sessionId: "saved-conversation" } },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ type: "assistant_message", text: "Saved reply" }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.config",
          config: expect.objectContaining({
            mode: "full-access",
            modes: expect.arrayContaining([
              expect.objectContaining({ id: "full-access", isUnattended: true }),
            ]),
            model: "gemini-3.8-flash",
            thinkingOption: "high",
          }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({
            type: "tool_call",
            detail: { type: "write", filePath: "/repo/notes.txt", content: "hello" },
          }),
        }),
      );
      await connection.send({
        type: "session.configure",
        requestId: "native-model",
        sessionId: "test",
        changes: { model: "gemini-4-neon-high" },
      });
      await expect
        .poll(() =>
          events.find(
            (event) =>
              event.type === "session.config" && event.config.model === "gemini-4-neon-high",
          ),
        )
        .toBeDefined();
      const requests = (await readFile(launch.env.CAPTURE, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const initialize = requests.find((request) => request.method === "initialize");
      expect(initialize.params.clientInfo).toEqual({
        name: "paseo",
        title: "Paseo",
        version: "0.17.5",
      });
      const load = requests.find((request) => request.method === "session/load");
      expect(load.params.sessionId).toBe("saved-conversation");
      expect(load.params._meta).toEqual(
        supportsSystemPrompt
          ? { antigravity: { systemPrompt: { append: "A test system instruction" } } }
          : undefined,
      );
    } finally {
      await connection.close();
    }
  },
);

const completedToolCalls = [
  {
    toolCallId: "shell",
    name: "run_command",
    kind: "execute",
    rawInput: {
      CommandLine: "printf test; exit 7",
      WaitMsBeforeAsync: 5000,
      toolSummary: "Run exit code test",
    },
    rawOutput: { output: "Command exited with code 7.\n\nCommand output:\ntest", exit_code: 7 },
  },
  {
    toolCallId: "read",
    name: "read_file",
    kind: "read",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", StartLine: 2, EndLine: 2 },
  },
  {
    toolCallId: "write",
    name: "write_file",
    kind: "edit",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", Content: "alpha\nbeta\ngamma\n", Overwrite: true },
    rawOutput: {},
    content: [{ type: "diff", path: "/repo/probe.txt", newText: "alpha\nbeta\ngamma\n" }],
  },
  {
    toolCallId: "edit",
    name: "edit_file",
    kind: "edit",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", Target: "beta", Replacement: "delta" },
    rawOutput: {},
    content: [
      {
        type: "diff",
        path: "/repo/probe.txt",
        oldText: "alpha\nbeta\ngamma\n",
        newText: "alpha\ndelta\ngamma\n",
      },
    ],
  },
  {
    toolCallId: "web",
    name: "search_web",
    kind: "search",
    rawInput: { query: "IANA example domains" },
  },
  {
    toolCallId: "paseo",
    name: "mcp_paseo_send_agent_prompt",
    kind: "other",
    rawInput: { agentId: "agent-1", prompt: "Hello", toolSummary: "Send message" },
  },
  {
    toolCallId: "mcp",
    name: "mcp_local_tools_echo_message",
    kind: "other",
    rawInput: { message: "hello", toolSummary: "Echo message hello" },
  },
  {
    toolCallId: "ambiguous",
    name: "mcp_paseo_get_agent_status",
    kind: "other",
    rawInput: { agentId: "agent-1", toolSummary: "Get agent status" },
  },
];

it.each(["live", "replay"] as const)(
  "maps Antigravity tool calls in %s timelines",
  async (source) => {
    const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const tools = ${JSON.stringify(completedToolCalls)};
    const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: params.sessionId ?? "agy-session", update } });
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/load":
        case "session/prompt":
          for (const { rawOutput, content, ...tool } of tools) {
            const completed = { status: "completed", rawOutput, content };
            if (method === "session/load") {
              update({ sessionUpdate: "tool_call", title: tool.name, ...tool, ...completed });
            } else {
              update({ sessionUpdate: "tool_call", title: tool.name, ...tool, status: "in_progress" });
              update({ sessionUpdate: "tool_call_update", toolCallId: tool.toolCallId, ...completed });
            }
          }
          send({ id, result: method === "session/load" ? { modes } : { stopReason: "end_turn" } });
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["session.persistence", "prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "test",
        history: source === "replay" ? "replay" : "skip",
        persistence:
          source === "replay" ? { version: 1, data: { sessionId: "agy-session" } } : undefined,
        config: {
          cwd: directory,
          env: {},
          mcpServers: {
            paseo_get: { type: "stdio", command: "other-server" },
            local_tools: { type: "stdio", command: "echo-mcp" },
          },
          settings: {},
          persist: true,
        },
      });
      await expect
        .poll(
          () =>
            events.find(
              (event) => event.type === "session.ready" || event.type === "request.failed",
            ),
          { timeout: 4_000 },
        )
        .toMatchObject({ type: "session.ready" });
      if (source === "live") {
        await connection.send({
          type: "session.prompt",
          sessionId: "test",
          prompt: {
            clientMessageId: "exercise-tools",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "Exercise tools" }] },
          },
        });
      }
      const calls = () =>
        events.flatMap((event) =>
          event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item] : [],
        );
      await expect
        .poll(() => calls().filter((call) => call.status === "completed").length)
        .toBe(completedToolCalls.length);
      const completed = Object.fromEntries(calls().map((call) => [call.id, call]));
      expect(completed.shell.detail).toEqual({
        type: "shell",
        command: "printf test; exit 7",
        output: "Command exited with code 7.\n\nCommand output:\ntest",
        exitCode: 7,
      });
      expect(completed.read.detail).toEqual({
        type: "read",
        filePath: "/repo/probe.txt",
        offset: 2,
        limit: 1,
      });
      expect(completed.write.detail).toEqual({
        type: "write",
        filePath: "/repo/probe.txt",
        content: "alpha\nbeta\ngamma\n",
      });
      expect(completed.edit.detail).toEqual({
        type: "edit",
        filePath: "/repo/probe.txt",
        oldString: "alpha\nbeta\ngamma\n",
        newString: "alpha\ndelta\ngamma\n",
      });
      expect(completed.web.detail).toEqual({
        type: "search",
        toolName: "web_search",
        query: "IANA example domains",
      });
      expect(completed.paseo).toMatchObject({
        name: "paseo.send_agent_prompt",
        detail: { type: "unknown", input: { agentId: "agent-1", prompt: "Hello" }, output: null },
      });
      expect(completed.paseo.detail).not.toHaveProperty("input.toolSummary");
      expect(completed.mcp).toMatchObject({
        name: "local_tools.echo_message",
        detail: { type: "unknown", input: { message: "hello" }, output: null },
      });
      expect(completed.mcp.detail).not.toHaveProperty("input.toolSummary");
      expect(completed.ambiguous).toMatchObject({
        name: "mcp_paseo_get_agent_status",
        detail: { type: "unknown", input: { agentId: "agent-1" }, output: null },
      });
      if (source === "live") {
        expect(calls()).toContainEqual(
          expect.objectContaining({
            id: "shell",
            status: "running",
            detail: { type: "shell", command: "printf test; exit 7" },
          }),
        );
      }
    } finally {
      await connection.close();
    }
  },
);

// agy 1.5.14 lists `thought_level` only for the selected model and omits it for Orchestrator.
it("offers each model its own thinking options and opens Orchestrator with its default", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const levels = (...values) => values.map((value) => ({ value, name: value }));
    const thinking = {
      "gemini-4-neon": { currentValue: "high", options: levels("low", "medium", "high", "xhigh") },
      "gemini-4-carbon": { currentValue: "high", options: levels("low", "medium", "high") },
      "claude-opus-5-5": { currentValue: "medium", options: levels("low", "medium", "high") },
    };
    let model = "gemini-4-neon";
    const configOptions = () => [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ] },
      ...(thinking[model] ? [{ id: "thought_level", name: "Thinking", category: "thought_level", type: "select", ...thinking[model] }] : []),
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
        options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
    ];
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      if (method === "session/new") {
        model = "gemini-4-neon";
        send({ id, result: { sessionId: "native", configOptions: configOptions() } });
      }
      if (method === "session/set_config_option") {
        if (params.configId === "thought_level" && !thinking[model]) {
          send({ id, error: { code: -32602, message: "unknown config option" } });
          return;
        }
        if (params.configId === "model") model = params.value;
        else if (params.configId === "thought_level") thinking[model].currentValue = params.value;
        send({ id, result: { configOptions: configOptions() } });
      }
      if (method === "session/close") send({ id, result: {} });
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({ type: "catalog", requestId: "catalog", cwd: directory });
    await expect
      .poll(() =>
        events.find((event) => event.type === "catalog" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "catalog" });
    const catalog = events.find((event) => event.type === "catalog");
    if (catalog?.type !== "catalog") throw new Error("Expected a catalog");
    expect(catalog.catalog.defaultMode).toBe("full-access");
    const thinkingByModel = Object.fromEntries(
      catalog.catalog.models.map((model) => [
        model.id,
        {
          options: model.thinkingOptions?.map((option) => option.id),
          default: model.defaultThinkingOptionId,
        },
      ]),
    );
    expect(thinkingByModel).toEqual({
      "gemini-4-neon": { options: ["low", "medium", "high", "xhigh"], default: "high" },
      "gemini-4-carbon": { options: ["low", "medium", "high"], default: "high" },
      "gemini-pro-orchestrator-neon": { options: [], default: undefined },
      "claude-opus-5-5": { options: ["low", "medium", "high"], default: "medium" },
    });

    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "orchestrator",
      history: "skip",
      config: {
        cwd: directory,
        model: "gemini-pro-orchestrator-neon",
        mode: "full-access",
        thinkingOption: thinkingByModel["gemini-pro-orchestrator-neon"]!.default,
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              (event.type === "session.ready" && event.sessionId === "orchestrator") ||
              (event.type === "request.failed" && event.requestId === "open"),
          ),
        { timeout: 3_000 },
      )
      .toMatchObject({ type: "session.ready" });
  } finally {
    await connection.close();
  }
});

describe("installation", () => {
  const signal = new AbortController().signal;

  it("reports the version agy prints and links its install docs", async () => {
    // A real `agy acp --version` starts the ACP server, so the fake refuses it.
    const { launch } = await launchAgent(`
      const args = process.argv.slice(2);
      if (args.includes("acp")) process.exit(1);
      if (args[0] === "--version") console.log("Antigravity CLI 1.6.2");
    `);
    const installation = createAntigravityProvider().installation!;
    expect(installation.installUrl).toBe("https://antigravity.google/docs/getting-started?tab=cli");
    expect(installation.update).toBeUndefined();
    await expect(
      installation.inspect!({ launch: { ...launch, resolved: true }, signal }),
    ).resolves.toEqual({
      status: "installed",
      version: "1.6.2",
    });
  });

  it("is not installed when the executable does not resolve", async () => {
    const launch = { command: "agy", args: ["acp"], env: {}, resolved: false };
    await expect(
      createAntigravityProvider().installation!.inspect!({ launch, signal }),
    ).resolves.toEqual({ status: "not_installed" });
  });
});

it("completes the turn when a recurring schedule stays in progress after end_turn", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-session", update } });
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes: {
            currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
          } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/prompt": {
          const args = { CronExpression: "*/15 * * * *", Prompt: "ping" };
          update({ sessionUpdate: "usage_update", used: 12725, size: 1048576 });
          update({
            sessionUpdate: "tool_call", toolCallId: "cron", name: "schedule",
            args, status: "in_progress", kind: "other", title: "Run schedule", rawInput: args,
          });
          update({ sessionUpdate: "usage_update", used: 12915, size: 1048576 });
          send({ id, result: { stopReason: "end_turn" } });
          break;
        }
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: "session.ready", sessionId: "test" }));
    await connection.send({
      type: "session.prompt",
      sessionId: "test",
      prompt: {
        clientMessageId: "schedule-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Schedule a recurring ping" }] },
      },
    });
    await expect
      .poll(() => events)
      .toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ type: "tool_call", id: "cron", status: "running" }),
        }),
      );
    await expect
      .poll(() => events)
      .toContainEqual({
        type: "session.turn",
        sessionId: "test",
        turnId: "acp:schedule-turn",
        state: "completed",
      });
  } finally {
    await connection.close();
  }
});

it("completes the turn when a one-shot schedule timer stays in progress after end_turn", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-session", update } });
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes: {
            currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
          } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/prompt": {
          const args = { DurationSeconds: 14400, Prompt: "Check PR status", TimerCondition: "any" };
          update({
            sessionUpdate: "tool_call", toolCallId: "timer-1", name: "schedule",
            args, status: "in_progress", kind: "other", title: "Schedule timer", rawInput: args,
          });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking back in 4 hours." } });
          update({ sessionUpdate: "usage_update", used: 12915, size: 1048576 });
          send({ id, result: { stopReason: "end_turn" } });
          break;
        }
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "prompt.steer"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test-oneshot",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() => events)
      .toContainEqual(
        expect.objectContaining({ type: "session.ready", sessionId: "test-oneshot" }),
      );
    await connection.send({
      type: "session.prompt",
      sessionId: "test-oneshot",
      prompt: {
        clientMessageId: "oneshot-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Wait 4 hours" }] },
      },
    });
    await expect
      .poll(() => events)
      .toContainEqual({
        type: "session.turn",
        sessionId: "test-oneshot",
        turnId: "acp:oneshot-turn",
        state: "completed",
      });
  } finally {
    await connection.close();
  }
});

it("wakes and steers an in-flight prompt sleeping on a one-shot schedule timer", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let pendingPromptId = null;
    let promptCount = 0;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-session", update } });
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes: {
            currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
          } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/prompt": {
          promptCount += 1;
          if (promptCount === 1) {
            pendingPromptId = id;
            const args = { DurationSeconds: 14400, Prompt: "Check PR status", TimerCondition: "any" };
            update({
              sessionUpdate: "tool_call", toolCallId: "sleep-timer", name: "schedule",
              args, status: "in_progress", kind: "other", title: "Schedule timer", rawInput: args,
            });
            update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking back in 4 hours." } });
            update({ sessionUpdate: "usage_update", used: 12915, size: 1048576 });
            // Leave session/prompt open while the one-shot timer sleeps, matching agy 1.5.21.
          } else {
            // A new prompt ends the sleeping one, as agy 1.5.18 does (trace, 10 December 2026).
            if (pendingPromptId !== null) send({ id: pendingPromptId, result: { stopReason: "end_turn" } });
            pendingPromptId = null;
            const promptText = params.prompt.map((part) => part.text || "").join("");
            // Run and finish a normal qualifying tool before ending the steered turn so stale
            // post-prompt wire sequence state cannot trigger a deferred settle stall.
            update({
              sessionUpdate: "tool_call", toolCallId: "save-note", name: "write_file",
              status: "in_progress", kind: "edit", title: "Save handoff note",
              rawInput: { Path: "handoff.md" },
            });
            update({ sessionUpdate: "tool_call_update", toolCallId: "save-note", status: "completed" });
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Wrapping up after steer: " + promptText },
            });
            send({ id, result: { stopReason: "end_turn" } });
          }
          break;
        }
        case "session/cancel":
          if (pendingPromptId !== null) {
            const canceledId = pendingPromptId;
            pendingPromptId = null;
            update({ sessionUpdate: "tool_call_update", toolCallId: "sleep-timer", status: "failed" });
            send({ id: canceledId, result: { stopReason: "cancelled" } });
          }
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "prompt.steer"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open-sleep",
      sessionId: "test-sleep",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: "session.ready", sessionId: "test-sleep" }));
    await connection.send({
      type: "session.prompt",
      sessionId: "test-sleep",
      prompt: {
        clientMessageId: "sleep-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Wait 4 hours" }] },
      },
    });
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: "session.usage", sessionId: "test-sleep" }));

    // A restart-drain steer wakes the sleeping timer prompt and finishes cleanly in the same turn.
    await connection.send({
      type: "session.prompt",
      sessionId: "test-sleep",
      prompt: {
        clientMessageId: "restart-steer",
        delivery: "steer",
        input: {
          type: "message",
          content: [{ type: "text", text: "Owner approved a restart; finish this turn." }],
        },
      },
    });
    await expect
      .poll(() => events)
      .toContainEqual({
        type: "session.prompt_result",
        sessionId: "test-sleep",
        clientMessageId: "restart-steer",
        result: { type: "steer", turnId: "acp:sleep-turn" },
      });
    await expect
      .poll(() => events)
      .toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({
            type: "assistant_message",
            text: expect.stringContaining("Wrapping up after steer: Owner approved a restart"),
          }),
        }),
      );
    await expect
      .poll(() => events)
      .toContainEqual({
        type: "session.turn",
        sessionId: "test-sleep",
        turnId: "acp:sleep-turn",
        state: "completed",
      });
  } finally {
    await connection.close();
  }
});

describe("a message while agy waits on background work", () => {
  // agy 1.5.18 as traced on 10 December 2026: it backgrounds the tool, replies, sends
  // usage_update and keeps session/prompt open until the work ends. A new session/prompt ends the
  // waiting prompt with end_turn and keeps the work; session/cancel kills it.
  const backgroundTools = {
    command: {
      name: "run_command",
      kind: "execute",
      rawInput: { CommandLine: "sleep 20; echo bg-done", WaitMsBeforeAsync: 500 },
    },
    timer: {
      name: "schedule",
      kind: "other",
      rawInput: { DurationSeconds: 15, Prompt: "Reply: fired." },
    },
  };

  function promptResult(events: ProviderEvent[], clientMessageId: string) {
    return events.find(
      (event) =>
        event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
    );
  }

  async function waitingSession(
    tool: keyof typeof backgroundTools,
    behavior: "normal" | "reject-first" | "batch-responses" | "hold-overlap" = "normal",
    supportsOverlap = true,
  ) {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const tool = ${JSON.stringify(backgroundTools[tool])};
      const behavior = ${JSON.stringify(behavior)};
      let waitingId = null;
      let overlapId = null;
      let promptCount = 0;
      let cancelCount = 0;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        const update = (update) => send({ method: "session/update", params: { sessionId: "agy-session", update } });
        const text = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
        switch (method) {
          case "initialize":
            send({ id, result: { protocolVersion: 1 } });
            break;
          case "session/new":
            send({ id, result: { sessionId: "agy-session", modes: {
              currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
            } } });
            update({ sessionUpdate: "available_commands_update", availableCommands: [] });
            break;
          case "session/prompt":
            promptCount += 1;
            if (promptCount === 1) {
              waitingId = id;
              update({
                sessionUpdate: "tool_call", toolCallId: "bg", name: tool.name, kind: tool.kind,
                title: "Background work", status: "in_progress", rawInput: tool.rawInput,
              });
              text("started");
              update({ sessionUpdate: "usage_update", used: 10, size: 1000 });
              break;
            }
            if (behavior === "reject-first" && promptCount === 2) {
              send({ id, error: { code: -32000, message: "Background prompt still busy" } });
              break;
            }
            if (behavior === "hold-overlap") {
              overlapId = id;
              text("Both prompts are in flight");
              break;
            }
            const sentBatch = behavior === "batch-responses" && waitingId !== null;
            if (sentBatch) {
              process.stdout.write([waitingId, id].map((requestId) => JSON.stringify({
                jsonrpc: "2.0", id: requestId, result: { stopReason: "end_turn" },
              })).join("\\n") + "\\n");
            } else if (waitingId !== null) {
              send({ id: waitingId, result: { stopReason: "end_turn" } });
            }
            waitingId = null;
            text("ok: " + params.prompt.map((part) => part.text || "").join(""));
            update({ sessionUpdate: "usage_update", used: 20, size: 1000 });
            setTimeout(() => {
              update({ sessionUpdate: "tool_call_update", toolCallId: "bg", status: "completed" });
              text(" background done, cancels=" + cancelCount);
              update({ sessionUpdate: "usage_update", used: 30, size: 1000 });
              if (!sentBatch) send({ id, result: { stopReason: "end_turn" } });
            }, 50);
            break;
          case "session/cancel":
            cancelCount += 1;
            if (waitingId !== null) {
              update({ sessionUpdate: "tool_call_update", toolCallId: "bg", status: "failed" });
              send({ id: waitingId, result: { stopReason: "cancelled" } });
              waitingId = null;
            }
            if (overlapId !== null) {
              send({ id: overlapId, result: { stopReason: "cancelled" } });
              overlapId = null;
            }
            break;
          case "session/close":
            send({ id, result: {} });
            break;
        }
      });
    `);
    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: supportsOverlap
        ? ["prompt.message", "prompt.steer", "prompt.steer_ambiguous"]
        : ["prompt.message", "prompt.steer"],
    });
    expect(connection.capabilities.includes("prompt.steer_ambiguous")).toBe(supportsOverlap);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-bg",
      sessionId: "test-bg",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: "session.ready", sessionId: "test-bg" }));
    await connection.send({
      type: "session.prompt",
      sessionId: "test-bg",
      prompt: {
        clientMessageId: "bg-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Start it" }] },
      },
    });
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: "session.usage", sessionId: "test-bg" }));
    const rowStatuses = () =>
      events.flatMap((event) =>
        event.type === "timeline.item" && event.item.type === "tool_call" && event.item.id === "bg"
          ? [event.item.status]
          : [],
      );
    const followUp = (clientMessageId = "owner-message") =>
      connection.send({
        type: "session.prompt",
        sessionId: "test-bg",
        prompt: {
          clientMessageId,
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "How is it going?" }] },
        },
      });
    return { connection, events, rowStatuses, followUp };
  }

  it.each(["command", "timer"] as const)(
    "delivers the message without cancelling the background %s",
    async (tool) => {
      const { connection, events, rowStatuses, followUp } = await waitingSession(tool);
      try {
        await followUp();
        await expect
          .poll(() => promptResult(events, "owner-message"))
          .toMatchObject({ result: { type: "steer", turnId: "acp:bg-turn" } });
        await expect
          .poll(() => events)
          .toContainEqual({
            type: "session.turn",
            sessionId: "test-bg",
            turnId: "acp:bg-turn",
            state: "completed",
          });
        // agy got the message as a new prompt, no session/cancel, and the work finished.
        expect(
          events.some(
            (event) =>
              event.type === "timeline.item" &&
              event.item.type === "assistant_message" &&
              event.item.text.includes("background done, cancels=0"),
          ),
        ).toBe(true);
        expect(rowStatuses()).not.toContain("failed");
        expect(rowStatuses().at(-1)).toBe("completed");
      } finally {
        await connection.close();
      }
    },
  );

  it("preserves command steering behavior when the host does not negotiate overlap", async () => {
    const { connection, events, rowStatuses, followUp } = await waitingSession(
      "command",
      "normal",
      false,
    );
    try {
      await followUp();
      await expect
        .poll(() => promptResult(events, "owner-message"))
        .toMatchObject({ result: { type: "failed" } });
      expect(rowStatuses()).toEqual(["running"]);
    } finally {
      await connection.close();
    }
  });

  it("reports a refused overlap and allows another follow-up while the command waits", async () => {
    const { connection, events, rowStatuses, followUp } = await waitingSession(
      "command",
      "reject-first",
    );
    try {
      await followUp("refused");
      await expect
        .poll(() => promptResult(events, "refused"))
        .toMatchObject({
          result: { type: "steer", turnId: "acp:bg-turn" },
        });
      await expect
        .poll(() => events)
        .toContainEqual(
          expect.objectContaining({
            type: "session.notice",
            notice: expect.objectContaining({
              severity: "error",
              title: "Follow-up prompt failed",
              description: "Background prompt still busy",
            }),
          }),
        );
      expect(rowStatuses()).toEqual(["running"]);

      await followUp("retry");
      await expect
        .poll(() => promptResult(events, "retry"))
        .toMatchObject({
          result: { type: "steer", turnId: "acp:bg-turn" },
        });
      await expect.poll(rowStatuses).toEqual(["running", "completed"]);
    } finally {
      await connection.close();
    }
  });

  it("settles the command after both prompt results arrive in one wire batch", async () => {
    const { connection, events, followUp } = await waitingSession("command", "batch-responses");
    try {
      await followUp();
      await expect
        .poll(() => events, { timeout: 5_000 })
        .toContainEqual({
          type: "session.turn",
          sessionId: "test-bg",
          turnId: "acp:bg-turn",
          state: "completed",
        });
    } finally {
      await connection.close();
    }
  });

  it("cancels both prompts before ending a turn stopped during the overlap", async () => {
    const { connection, events, rowStatuses, followUp } = await waitingSession(
      "command",
      "hold-overlap",
    );
    try {
      await followUp();
      await expect
        .poll(() => events)
        .toContainEqual(
          expect.objectContaining({
            type: "timeline.item",
            item: expect.objectContaining({
              type: "assistant_message",
              text: "Both prompts are in flight",
            }),
          }),
        );
      await followUp("second-owner-message");
      await expect
        .poll(() => promptResult(events, "second-owner-message"))
        .toMatchObject({ result: { type: "failed", error: { code: "steer_handoff_pending" } } });
      expect(rowStatuses()).toEqual(["running"]);

      await connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "test-bg" });
      await expect
        .poll(() => events)
        .toContainEqual({
          type: "session.turn",
          sessionId: "test-bg",
          turnId: "acp:bg-turn",
          state: "canceled",
        });
      expect(rowStatuses()).toContain("failed");
      expect(promptResult(events, "owner-message")).toMatchObject({
        result: { type: "steer", turnId: "acp:bg-turn" },
      });
    } finally {
      await connection.close();
    }
  });

  it("still cancels the waiting prompt and its background work on Stop", async () => {
    const { connection, events, rowStatuses } = await waitingSession("command");
    try {
      await connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "test-bg" });
      await expect
        .poll(() => events)
        .toContainEqual({
          type: "session.turn",
          sessionId: "test-bg",
          turnId: "acp:bg-turn",
          state: "canceled",
        });
      expect(rowStatuses()).toContain("failed");
    } finally {
      await connection.close();
    }
  });
});

it("refuses to steer before an assistant reply settles and handles schedule calls with null input", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let pendingPromptId = null;
    let cancelCount = 0;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-session", update } });
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes: {
            currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
          } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/prompt":
          pendingPromptId = id;
          // Emit schedule with rawInput: null and an immediate step-end usage_update without
          // any assistant reply text, simulating active model generation between tool steps.
          update({
            sessionUpdate: "tool_call", toolCallId: "sched-null", name: "schedule",
            status: "in_progress", kind: "other", title: "Schedule timer", rawInput: null,
          });
          update({ sessionUpdate: "usage_update", used: 12915, size: 1048576 });
          setTimeout(() => {
            if (pendingPromptId === id) {
              pendingPromptId = null;
              update({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Finished normally, cancels=" + cancelCount },
              });
              send({ id, result: { stopReason: "end_turn" } });
            }
          }, 150);
          break;
        case "session/cancel":
          cancelCount += 1;
          if (pendingPromptId !== null) {
            const canceledId = pendingPromptId;
            pendingPromptId = null;
            send({ id: canceledId, result: { stopReason: "cancelled" } });
          }
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "prompt.steer"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open-active",
      sessionId: "test-active",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: "session.ready", sessionId: "test-active" }));
    await connection.send({
      type: "session.prompt",
      sessionId: "test-active",
      prompt: {
        clientMessageId: "active-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Run schedule then reply" }] },
      },
    });
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: "session.usage", sessionId: "test-active" }));

    // Steer arriving before any assistant reply chunk must be refused without cancelling the turn.
    await connection.send({
      type: "session.prompt",
      sessionId: "test-active",
      prompt: {
        clientMessageId: "early-steer",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Do not cancel active step" }] },
      },
    });
    await expect
      .poll(() => events)
      .toContainEqual(
        expect.objectContaining({
          type: "session.prompt_result",
          sessionId: "test-active",
          clientMessageId: "early-steer",
          result: expect.objectContaining({ type: "failed" }),
        }),
      );
    await expect
      .poll(() => events)
      .toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({
            type: "assistant_message",
            text: "Finished normally, cancels=0",
          }),
        }),
      );
    await expect
      .poll(() => events)
      .toContainEqual({
        type: "session.turn",
        sessionId: "test-active",
        turnId: "acp:active-turn",
        state: "completed",
      });
  } finally {
    await connection.close();
  }
});

it("keeps a turn open for backgrounded run_command calls but not IsDaemon commands", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let turn = 0;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", configOptions: [
            { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
              options: [{ value: "default", name: "Default" }] },
          ] } });
          break;
        case "session/prompt":
          turn += 1;
          if (turn === 1) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "daemon-1", name: "run_command",
              title: "Dev server", status: "in_progress", rawInput: { CommandLine: "npm run dev", IsDaemon: true },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "bg-1", name: "run_command",
              title: "Background build", status: "in_progress", rawInput: { CommandLine: "sleep 1" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
            setTimeout(() => {
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "completed",
              } } });
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Build finished." },
              } } });
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "usage_update", used: 50, size: 1000,
              } } });
            }, 80);
          }
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const provider = createAntigravityProvider();
  const connection = await provider.connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "agy-test",
      history: "skip",
      config: {
        cwd: directory,
        env: {},
        mcpServers: {},
        settings: {},
        persist: false,
      },
    });
    await expect
      .poll(() => events.find((event) => event.type === "session.ready"), { timeout: 3_000 })
      .toBeDefined();

    // Turn 1: IsDaemon: true completes immediately on end_turn.
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-test",
      prompt: {
        clientMessageId: "daemon-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "start dev server" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:daemon-turn" &&
              event.state === "completed",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();

    // Turn 2: non-daemon background command keeps turn open until completion + reply + usage_update.
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-test",
      prompt: {
        clientMessageId: "bg-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "run build" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "timeline.item" &&
              event.item.type === "tool_call" &&
              event.item.id === "bg-1" &&
              event.item.status === "running",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();
    expect(
      events.some(
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:bg-turn" &&
          event.state === "completed",
      ),
    ).toBe(false);
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:bg-turn" &&
              event.state === "completed",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        item: expect.objectContaining({ type: "assistant_message", text: "Build finished." }),
      }),
    );
  } finally {
    await connection.close();
  }
});

it("runs a wrapped session as [...wrap, agy, acp] with the session env", async () => {
  const { directory, launch: fixture } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
      if (method === "session/new") {
        send({ id, result: { sessionId: "native", configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }] } });
        send({ method: "session/update", params: { sessionId: "native", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
      }
    });
  `);
  // Records what it was started with, then runs the rest: the provider's own launch.
  const launcher = path.join(directory, "launcher.cjs");
  const record = path.join(directory, "launch.json");
  await writeFile(
    launcher,
    `const { writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const [log, command, ...args] = process.argv.slice(2);
writeFileSync(log, JSON.stringify({ argv: process.argv.slice(2), hook: process.env.HOOK_ENV ?? null }));
const child = spawn(command, args, { stdio: "inherit" });
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("exit", (code) => process.exit(code ?? 1));
`,
  );
  const provider = createAntigravityProvider();
  expect(provider.launchWrap).toBe(true);
  // The daemon resolves the registration's executable and passes its arguments as declared;
  // Node running the fake agent stands in for the resolved `agy`.
  const [executable, ...declaredArgs] = provider.command!;
  expect(executable).toBe("agy");
  const agentScript = fixture.args[0]!;
  const launch = { ...fixture, args: [agentScript, ...declaredArgs] };
  const connection = await provider.connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "session.launch_wrap"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "new",
      sessionId: "test",
      history: "skip",
      config: {
        cwd: directory,
        env: { HOOK_ENV: "final" },
        mcpServers: {},
        settings: {},
        persist: false,
        wrap: [process.execPath, launcher, record],
      },
    });
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.ready" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "session.ready" });
    const launched = JSON.parse(await readFile(record, "utf8"));
    expect(launched).toEqual({
      argv: [record, process.execPath, agentScript, "acp"],
      hook: "final",
    });
  } finally {
    await connection.close();
  }
});

describe("AntigravityUsage", () => {
  async function writeUsageFakeAgy(): Promise<string> {
    const directory = await mkdtemp(path.join(tmpdir(), "antigravity-usage-fake-"));
    directories.push(directory);
    const signedOutFixture = path.resolve(
      import.meta.dirname,
      "../test/fixtures/usage-signed-out.stderr.ndjson",
    );
    const script = path.join(directory, "fake-agy.cjs");
    await writeFile(
      script,
      `const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("1.5.18\\n");
  process.exit(0);
}
if (args.includes("acp")) {
  process.stderr.write("unexpected acp subcommand in usage query\\n");
  process.exit(2);
}
if (args.includes("-p") && args.includes("/usage")) {
  const signedOut = fs.readFileSync(${JSON.stringify(signedOutFixture)}, "utf8").trim() + "\\n";
  if (process.env.AGY_TEST_USAGE === "no-quota") {
    process.stderr.write("No account quota for GEMINI_API_KEY\\n");
    process.exit(2);
  }
  if (process.env.AGY_TEST_USAGE === "signed-out") {
    process.stderr.write(signedOut);
    process.exit(1);
  }
  if (process.env.AGY_TEST_USAGE === "not-logged-into") {
    process.stderr.write("You are not logged into Antigravity.\\n");
    process.exit(1);
  }
  if (process.env.AGY_TEST_USAGE === "network-error") {
    process.stderr.write("network failure while refreshing login\\n");
    process.exit(1);
  }
  if (process.env.AGY_TEST_USAGE === "unknown-flag") {
    process.stderr.write("flag provided but not defined: -log-file\\n");
    process.exit(2);
  }
  if (process.env.AGY_TEST_USAGE === "signed-out-hang") {
    process.stderr.write(signedOut);
    setInterval(() => {}, 1000);
  } else {
    process.stdout.write(
      JSON.stringify({
        conversation_id: "",
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-weekly",
                    name: "Weekly Limit Remaining",
                    window: "weekly",
                    remaining_fraction: 0.92,
                    reset_time: "2026-12-04T20:39:17Z",
                  },
                  {
                    id: "gemini-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: 0.85,
                    reset_time: "2026-11-28T01:39:17Z",
                  },
                ],
              },
            ],
          },
        },
      }) + "\\n",
    );
    process.exit(0);
  }
}
`,
    );
    return script;
  }

  it("discovers remembered ACP launches, strips acp, and fetches quota windows via agy -p /usage", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "antigravity-usage-test-"));
    directories.push(cwd);
    const fake = await writeUsageFakeAgy();
    const usage = new AntigravityUsage();
    const withUsage = createAntigravityProvider(usage);
    const env = { ANTIGRAVITY_APP_DATA_DIR: cwd };
    const launch = { command: process.execPath, args: [fake, "acp"], env };

    expect(await withUsage.status!({ launch })).toMatchObject({ available: true });
    const source = usage.registration();
    const accounts = await source.discover({ kind: "global" });
    expect(accounts).toHaveLength(1);
    expect(await source.discover({ kind: "session", provider: "antigravity", env })).toEqual(
      accounts,
    );

    const report = await source.fetch(accounts[0]!.input);
    expect(report).toMatchObject({
      status: "available",
      windows: [
        expect.objectContaining({
          id: "gemini-5h",
          label: "5-hour",
          shortLabel: "5h",
          summary: true,
          remainingPct: 85,
          resetsAt: "2026-11-28T01:39:17.000Z",
        }),
        expect.objectContaining({
          id: "gemini-weekly",
          label: "Weekly",
          shortLabel: "wk",
          summary: true,
          remainingPct: 92,
          resetsAt: "2026-12-04T20:39:17.000Z",
        }),
      ],
    });
  });

  it("strips only the trailing acp subcommand including after boolean flags without truncating wrapper prefixes or agy value flags", () => {
    expect(stripAcpSubcommand(["acp"])).toEqual([]);
    expect(stripAcpSubcommand(["acp", "--app-data-dir", "acp"])).toEqual([]);
    expect(stripAcpSubcommand(["script.cjs", "acp", "--app-data-dir", "acp"])).toEqual([
      "script.cjs",
    ]);
    expect(stripAcpSubcommand(["script.cjs", "acp", "--debug"])).toEqual(["script.cjs"]);
    expect(stripAcpSubcommand(["script.cjs", "acp", "--log-file", "/tmp/a.log"])).toEqual([
      "script.cjs",
    ]);
    expect(stripAcpSubcommand(["script.cjs", "acp", "--log-file=/tmp/a.log"])).toEqual([
      "script.cjs",
    ]);
    expect(stripAcpSubcommand(["--sandbox", "acp"])).toEqual(["--sandbox"]);
    expect(stripAcpSubcommand(["--verbose", "acp"])).toEqual(["--verbose"]);
    expect(stripAcpSubcommand(["--log-file", "acp", "acp"])).toEqual(["--log-file", "acp"]);
    expect(stripAcpSubcommand(["--log-file", "--model", "acp"])).toEqual(["--log-file", "--model"]);
    expect(stripAcpSubcommand(["--log-file", "--model", "acp", "--app-data-dir", "acp"])).toEqual([
      "--log-file",
      "--model",
    ]);
    expect(stripAcpSubcommand(["--", "acp"])).toEqual(["--", "acp"]);
    expect(stripAcpSubcommand(["--profile", "acp", "agy", "acp"])).toEqual([
      "--profile",
      "acp",
      "agy",
    ]);
    expect(stripAcpSubcommand(["--profile", "acp", "agy"])).toEqual(["--profile", "acp", "agy"]);
    expect(stripAcpSubcommand(["--profile", "acp", "--verbose", "agy"])).toEqual([
      "--profile",
      "acp",
      "--verbose",
      "agy",
    ]);
    expect(stripAcpSubcommand(["--profile", "acp", "--log-file=/tmp/a.log", "agy"])).toEqual([
      "--profile",
      "acp",
      "--log-file=/tmp/a.log",
      "agy",
    ]);
    expect(stripAcpSubcommand(["--project", "acp"])).toEqual(["--project", "acp"]);
  });

  it("reports no_quota when agy exits with code 2", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "antigravity-usage-noquota-"));
    directories.push(cwd);
    const fake = await writeUsageFakeAgy();
    const usage = new AntigravityUsage();
    const { account } = usage.remember({
      command: process.execPath,
      args: [fake, "acp"],
      env: { ANTIGRAVITY_APP_DATA_DIR: cwd, AGY_TEST_USAGE: "no-quota" },
    });
    const report = await usage.registration().fetch({ account });
    expect(report).toEqual({
      status: "unavailable",
      problem: { kind: "no_quota", detail: "No usage quota reported" },
    });
  });

  it("classifies real signed-out agy output as rejected without hiding network errors", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "antigravity-usage-auth-"));
    directories.push(cwd);
    const fake = await writeUsageFakeAgy();

    const signedOut = new AntigravityUsage();
    const { account: signedOutAccount } = signedOut.remember({
      command: process.execPath,
      args: [fake, "acp"],
      env: { ANTIGRAVITY_APP_DATA_DIR: cwd, AGY_TEST_USAGE: "signed-out" },
    });
    expect(await signedOut.registration().fetch({ account: signedOutAccount })).toEqual({
      status: "unavailable",
      problem: { kind: "rejected", status: 401, refreshedBy: "agy" },
    });

    const notLoggedInto = new AntigravityUsage();
    const { account: notLoggedIntoAccount } = notLoggedInto.remember({
      command: process.execPath,
      args: [fake, "acp"],
      env: { ANTIGRAVITY_APP_DATA_DIR: cwd, AGY_TEST_USAGE: "not-logged-into" },
    });
    expect(await notLoggedInto.registration().fetch({ account: notLoggedIntoAccount })).toEqual({
      status: "unavailable",
      problem: { kind: "rejected", status: 401, refreshedBy: "agy" },
    });

    const networkError = new AntigravityUsage();
    const { account: networkErrorAccount } = networkError.remember({
      command: process.execPath,
      args: [fake, "acp"],
      env: { ANTIGRAVITY_APP_DATA_DIR: cwd, AGY_TEST_USAGE: "network-error" },
    });
    expect(await networkError.registration().fetch({ account: networkErrorAccount })).toEqual({
      status: "error",
      error: "Antigravity usage check failed (exit code 1)",
    });

    const unknownFlag = new AntigravityUsage();
    const { account: unknownFlagAccount } = unknownFlag.remember({
      command: process.execPath,
      args: [fake, "acp"],
      env: { ANTIGRAVITY_APP_DATA_DIR: cwd, AGY_TEST_USAGE: "unknown-flag" },
    });
    expect(await unknownFlag.registration().fetch({ account: unknownFlagAccount })).toEqual({
      status: "error",
      error: "Antigravity usage check failed (exit code 2)",
    });

    const signedOutHang = new AntigravityUsage();
    const { account: signedOutHangAccount } = signedOutHang.remember({
      command: process.execPath,
      args: [fake, "acp"],
      env: { ANTIGRAVITY_APP_DATA_DIR: cwd, AGY_TEST_USAGE: "signed-out-hang" },
    });
    const started = Date.now();
    expect(await signedOutHang.registration().fetch({ account: signedOutHangAccount })).toEqual({
      status: "unavailable",
      problem: { kind: "rejected", status: 401, refreshedBy: "agy" },
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

it("adds legacy thinking aliases during discovery only for non-empty legacy levels without shadowing existing model IDs", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const levels = (...values) => values.map((value) => ({ value, name: value }));
    const thinking = {
      "gemini-4-neon": { currentValue: "high", options: levels("low", "medium", "high", "custom") },
      "claude-opus-5-5": { currentValue: "medium", options: levels("low", "medium", "high") },
    };
    const configOptions = () => [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-neon-medium", name: "Gemini 4 Neon Medium" },
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ] },
      ...((model) =>
        thinking[model] ? [{ id: "thought_level", name: "Thinking", category: "thought_level", type: "select", ...thinking[model] }] : [])("gemini-4-neon"),
    ];
    let currentModel = "gemini-4-neon";
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      if (method === "session/new") {
        currentModel = "gemini-4-neon";
        send({ id, result: { sessionId: "native", configOptions: configOptions() } });
      }
      if (method === "session/set_config_option") {
        if (params.configId === "model") currentModel = params.value;
        const modelThinking = thinking[currentModel];
        send({
          id,
          result: {
            configOptions: [
              { id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel, options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "gemini-4-neon-medium", name: "Gemini 4 Neon Medium" },
                { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
                { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
              ] },
              ...(modelThinking ? [{ id: "thought_level", name: "Thinking", category: "thought_level", type: "select", ...modelThinking }] : []),
            ],
          },
        });
      }
      if (method === "session/close") send({ id, result: {} });
    });
  `);
  const provider = createAntigravityProvider();
  expect(await provider.getCatalogCacheKey?.({ scope: "global", launch })).toMatch(
    /:antigravity\/2$/,
  );

  const connection = await provider.connect({
    launch,
    versions: [1],
    capabilities: ["session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({ type: "catalog", requestId: "catalog", cwd: directory });
    await expect
      .poll(() =>
        events.find((event) => event.type === "catalog" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "catalog" });
    const catalog = events.find((event) => event.type === "catalog");
    if (catalog?.type !== "catalog") throw new Error("Expected a catalog");
    const aliasesByModel = Object.fromEntries(
      catalog.catalog.models.map((model) => [model.id, model.aliases]),
    );
    expect(aliasesByModel).toEqual({
      "gemini-4-neon": ["gemini-4-neon-low", "gemini-4-neon-high"],
      "gemini-4-neon-medium": undefined,
      "gemini-pro-orchestrator-neon": undefined,
      "claude-opus-5-5": ["claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high"],
    });
  } finally {
    await connection.close();
  }
});

describe("antigravity quota classification", () => {
  it("parses relative reset durations and classifies quota refusals", () => {
    const now = Date.parse("2026-11-30T11:45:00.000Z");
    const expectedMs = ((104 * 60 + 56) * 60 + 6) * 1000;
    expect(parseAntigravityResetDurationMs("Resets in 104h56m6s.")).toBe(expectedMs);
    expect(parseAntigravityResetDurationMs("Resets in 1d 2h 3m 4s")).toBe(
      (((1 * 24 + 2) * 60 + 3) * 60 + 4) * 1000,
    );
    expect(parseAntigravityResetDurationMs("Resets in soon")).toBeNull();
    expect(parseAntigravityResetDurationMs("Resets in 0s")).toBeNull();

    expect(
      classifyAntigravityQuotaMessage(
        "⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 104h56m6s.",
        now,
      ),
    ).toEqual({
      message:
        "⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 104h56m6s.",
      resetsAt: new Date(now + expectedMs).toISOString(),
    });
  });

  it("promotes an unproductive Individual quota reached end_turn to quota_exhausted failure", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
        if (method === "session/new") {
          send({
            id,
            result: {
              sessionId: "native",
              modes: {
                currentModeId: "default",
                availableModes: [{ id: "default", name: "Default" }],
              },
            },
          });
          send({
            method: "session/update",
            params: {
              sessionId: "native",
              update: { sessionUpdate: "available_commands_update", availableCommands: [] },
            },
          });
        }
        if (method === "session/prompt") {
          const text = params.prompt.map((part) => part.text ?? "").join("");
          if (text.includes("capacity")) {
            send({ method: "session/update", params: { sessionId: "native", update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "⚠ Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-neon-high on the server)" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
            return;
          }
          if (text.includes("explain")) {
            send({ method: "session/update", params: { sessionId: "native", update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "The screenshot shows Individual quota reached.\\n\\nHere is why that happens." },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
            return;
          }
          if (text.includes("after-tool")) {
            send({ method: "session/update", params: { sessionId: "native", update: {
              sessionUpdate: "tool_call", toolCallId: "t1", name: "read", title: "Read", status: "completed", kind: "read",
            } } });
            send({ method: "session/update", params: { sessionId: "native", update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "⚠️ Individual quota reached. Resets in 1h0m0s." },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
            return;
          }
          if (text.includes("rpc-quota-with-text")) {
            send({ method: "session/update", params: { sessionId: "native", update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Individual quota reached. Resets in 2h0m0s." },
            } } });
            send({
              id,
              error: {
                code: -32603,
                message: "Individual quota reached. Resets in 2h0m0s.",
              },
            });
            return;
          }
          send({ method: "session/update", params: { sessionId: "native", update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 104h56m6s.",
            },
          } } });
          send({ id, result: { stopReason: "end_turn" } });
        }
        if (method === "session/close") send({ id, result: {} });
      });
    `);
    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "s1",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      const findReady = () =>
        events.find((event) => event.type === "session.ready" || event.type === "request.failed");
      const findFailed = () =>
        events.find((event) => event.type === "session.turn" && event.state === "failed");
      const findCompleted = () =>
        events.filter((event) => event.type === "session.turn" && event.state === "completed");

      await expect.poll(findReady, { timeout: 3_000 }).toMatchObject({ type: "session.ready" });

      const beforeMs = Date.now();
      await connection.send({
        type: "session.prompt",
        sessionId: "s1",
        prompt: {
          clientMessageId: "m1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "trigger quota" }] },
        },
      });
      await expect.poll(findFailed).toMatchObject({
        type: "session.turn",
        state: "failed",
        error: {
          code: "quota_exhausted",
          message: expect.stringContaining("Individual quota reached"),
          usageLimit: {
            unproductive: true,
            resetsAt: expect.any(String),
          },
        },
      });
      const failedEvent = events.find(
        (event): event is Extract<ProviderEvent, { type: "session.turn" }> =>
          event.type === "session.turn" && event.state === "failed",
      )!;
      const resetMs = Date.parse(failedEvent.error!.usageLimit!.resetsAt!);
      const expectedDurationMs = ((104 * 60 + 56) * 60 + 6) * 1000;
      expect(resetMs).toBeGreaterThanOrEqual(beforeMs + expectedDurationMs - 1000);
      expect(resetMs).toBeLessThanOrEqual(Date.now() + expectedDurationMs + 1000);

      // Normal multi-paragraph explanation mentioning quota stays completed.
      await connection.send({
        type: "session.prompt",
        sessionId: "s1",
        prompt: {
          clientMessageId: "m2",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "explain this" }] },
        },
      });
      await expect.poll(findCompleted).toHaveLength(1);

      // Turn that already ran tools stays completed.
      await connection.send({
        type: "session.prompt",
        sessionId: "s1",
        prompt: {
          clientMessageId: "m3",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "after-tool" }] },
        },
      });
      await expect.poll(findCompleted).toHaveLength(2);

      // RPC error after streamed single-paragraph quota text remains unproductive.
      await connection.send({
        type: "session.prompt",
        sessionId: "s1",
        prompt: {
          clientMessageId: "m4",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "rpc-quota-with-text" }] },
        },
      });
      const failedTurns = () =>
        events.filter((event) => event.type === "session.turn" && event.state === "failed");
      await expect.poll(failedTurns).toHaveLength(2);
      expect(failedTurns()[1]).toMatchObject({
        type: "session.turn",
        state: "failed",
        error: {
          code: "quota_exhausted",
          usageLimit: { unproductive: true },
        },
      });

      await connection.send({
        type: "session.prompt",
        sessionId: "s1",
        prompt: {
          clientMessageId: "m5",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "trigger capacity" }] },
        },
      });
      await expect.poll(failedTurns).toHaveLength(3);
      expect(failedTurns()[2]).toMatchObject({
        state: "failed",
        error: { code: "provider_unavailable" },
      });
    } finally {
      await connection.close();
    }
  });

  it("classifies a completed quota refusal after waking a sleeping schedule timer without marking the turn unproductive", async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      let pendingPromptId = null;
      let promptCount = 0;
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        const update = (update) => send({ method: "session/update", params: { sessionId: "agy-session", update } });
        switch (method) {
          case "initialize":
            send({ id, result: { protocolVersion: 1 } });
            break;
          case "session/new":
            send({ id, result: { sessionId: "agy-session", modes: {
              currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
            } } });
            update({ sessionUpdate: "available_commands_update", availableCommands: [] });
            break;
          case "session/prompt":
            promptCount += 1;
            if (promptCount === 1) {
              pendingPromptId = id;
              const args = { DurationSeconds: 14400, Prompt: "Check PR status", TimerCondition: "any" };
              update({
                sessionUpdate: "tool_call", toolCallId: "sleep-timer", name: "schedule",
                args, status: "in_progress", kind: "other", title: "Schedule timer", rawInput: args,
              });
              update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking back in 4 hours." } });
              update({ sessionUpdate: "usage_update", used: 12915, size: 1048576 });
            } else {
              // A new prompt ends the sleeping one, as agy 1.5.18 does (trace, 10 December 2026).
              if (pendingPromptId !== null) send({ id: pendingPromptId, result: { stopReason: "end_turn" } });
              pendingPromptId = null;
              update({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Individual quota reached. Resets in 2h15m." },
              });
              send({ id, result: { stopReason: "end_turn" } });
            }
            break;
          case "session/cancel":
            if (pendingPromptId !== null) {
              const canceledId = pendingPromptId;
              pendingPromptId = null;
              update({ sessionUpdate: "tool_call_update", toolCallId: "sleep-timer", status: "failed" });
              send({ id: canceledId, result: { stopReason: "cancelled" } });
            }
            break;
          case "session/close":
            send({ id, result: {} });
            break;
        }
      });
    `);
    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open-sleep-quota",
        sessionId: "s-sleep-quota",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      await expect
        .poll(() => events)
        .toContainEqual(
          expect.objectContaining({ type: "session.ready", sessionId: "s-sleep-quota" }),
        );
      await connection.send({
        type: "session.prompt",
        sessionId: "s-sleep-quota",
        prompt: {
          clientMessageId: "sleep-quota-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Wait 4 hours" }] },
        },
      });
      await expect
        .poll(() => events)
        .toContainEqual(
          expect.objectContaining({ type: "session.usage", sessionId: "s-sleep-quota" }),
        );
      await connection.send({
        type: "session.prompt",
        sessionId: "s-sleep-quota",
        prompt: {
          clientMessageId: "wake-steer",
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text: "Wrap up for restart." }] },
        },
      });
      await expect
        .poll(() => events)
        .toContainEqual(
          expect.objectContaining({
            type: "session.turn",
            sessionId: "s-sleep-quota",
            turnId: "acp:sleep-quota-turn",
            state: "failed",
            error: expect.objectContaining({
              code: "quota_exhausted",
              usageLimit: expect.objectContaining({
                unproductive: false,
                resetsAt: expect.any(String),
              }),
            }),
          }),
        );
    } finally {
      await connection.close();
    }
  });
});
