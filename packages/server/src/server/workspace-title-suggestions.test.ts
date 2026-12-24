import { afterEach, describe, expect, test, vi } from "vitest";
import pino from "pino";
import { AgentManager } from "./agent/agent-manager.js";
import { generateStructuredAgentResponseWithFallback } from "./agent/agent-response-loop.js";
import {
  cleanNames,
  clipNamingSource,
  isSelfNamingMessage,
  NAMING_TIMEOUT_MS,
  WorkspaceTitleSuggestions,
} from "./workspace-title-suggestions.js";
import { resolveFirstAgentPromptTitle } from "./agent/create-agent-title.js";
import type { PersistedWorkspaceRecord } from "./workspace-registry.js";

vi.mock("./agent/agent-response-loop.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent/agent-response-loop.js")>()),
  generateStructuredAgentResponseWithFallback: vi.fn(),
}));
const titles = [
  "Fix keyboard focus",
  "Restore rename dialog focus",
  "Keep workspace navigation focused",
];
const logger = pino({ level: "silent" });
function fixture() {
  const manager = new AgentManager({ clients: {}, logger });
  const source = vi.spyOn(manager, "getFirstWorkspacePrompt").mockResolvedValue({
    sourceId: "agent:1",
    prompt: "Please fix keyboard focus after closing the workspace rename dialog.",
  });
  const generate = vi
    .mocked(generateStructuredAgentResponseWithFallback)
    .mockReset()
    .mockResolvedValue({ titles });
  const service = new WorkspaceTitleSuggestions({
    agentManager: manager,
    providerSnapshotManager: {
      getSnapshot: () => ({ cwd: "/tmp", records: [] }),
      listProviders: async () => [],
    },
    readDaemonConfig: () => ({
      metadataGeneration: { providers: [{ provider: "codex", model: "configured-model" }] },
    }),
    logger,
  });
  return { service, source, generate };
}
const input = { workspaceId: "workspace", cwd: "/tmp", regenerate: false };
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("workspace title suggestions", () => {
  test("returns three titles, shares concurrent requests, caches reopening and explicitly regenerates", async () => {
    const { service, generate } = fixture();
    expect(await Promise.all([service.suggest(input), service.suggest(input)])).toEqual([
      titles,
      titles,
    ]);
    expect(await service.suggest(input)).toEqual(titles);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        persistSession: false,
        maxRetries: 1,
        providers: [{ provider: "codex", model: "configured-model" }],
        agentConfigOverrides: { title: "Workspace title suggestions", internal: true },
      }),
    );
    await service.suggest({ ...input, regenerate: true });
    expect(generate).toHaveBeenCalledTimes(2);
  });
  test("refreshes when source identity changes", async () => {
    const { service, source, generate } = fixture();
    await service.suggest(input);
    source.mockResolvedValue({ sourceId: "replacement:1", prompt: "Fix a different problem" });
    await service.suggest(input);
    expect(generate).toHaveBeenCalledTimes(2);
  });
  test("missing first message is actionable and makes no inference request", async () => {
    const { service, source, generate } = fixture();
    source.mockResolvedValue(null);
    await expect(service.suggest(input)).rejects.toThrow("Send a message");
    expect(generate).not.toHaveBeenCalled();
  });
  test("failure releases the request for retry and never caches invalid alternatives", async () => {
    const { service, generate } = fixture();
    generate.mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(service.suggest(input)).rejects.toThrow("provider unavailable");
    generate.mockResolvedValueOnce({ titles: ["Same", "same", " "] });
    await expect(service.suggest(input)).rejects.toThrow("three distinct titles");
    expect(await service.suggest(input)).toEqual(titles);
    expect(generate).toHaveBeenCalledTimes(3);
  });
  test("bounds concurrent generation across workspaces", async () => {
    const { service, source, generate } = fixture();
    source.mockImplementation(async (workspaceId) => ({
      sourceId: `${workspaceId}:1`,
      prompt: `Please fix the keyboard focus issue in ${workspaceId}.`,
    }));
    const cached = { ...input, workspaceId: "cached" };
    await expect(service.suggest(cached)).resolves.toEqual(titles);

    let release!: (result: { titles: string[] }) => void;
    generate.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const first = service.suggest(input);
    const second = service.suggest({ ...input, workspaceId: "second" });
    try {
      await expect(service.suggest({ ...input, workspaceId: "third" })).rejects.toThrow("busy");
      await expect(service.suggest(cached)).resolves.toEqual(titles);
      expect(generate).toHaveBeenCalledTimes(3);
    } finally {
      release({ titles });
      await Promise.all([first, second]);
    }
  });
});

// Automatic thread names, added on top of the suggestions above. One call per first message
// serves the tab, an empty workspace and both Rename dialogs.
const names = ["Workspace auto-naming", "Rename suggestions", "Tab titles"];
const message = `Please make new workspaces and tabs take the first suggested name automatically. ${"Context. ".repeat(200)}TAIL`;
const OWN_ACCOUNT = "claude-account-1";

function namingFixture(
  setup: {
    text?: string;
    provider?: string;
    agentTitle?: string;
    workspaceTitle?: string | null;
    otherThread?: boolean;
    manualProviders?: Array<{ provider: string; model?: string }>;
    namingAccounts?: "thread-account" | "metadata-list";
  } = {},
) {
  const text = setup.text ?? message;
  const provisionalTitle = resolveFirstAgentPromptTitle({ prompt: text });
  const agentTitles = new Map([["agent", setup.agentTitle ?? provisionalTitle]]);
  let workspace = {
    workspaceId: "workspace",
    title: setup.workspaceTitle ?? null,
    archivedAt: null,
  } as PersistedWorkspaceRecord;
  const agentManager = {
    isPrivateFactoryAcceptance: () => false,
    supportsToolLessLaunch: (provider: string) => provider.startsWith("claude"),
    getFirstAgentPrompt: async (agentId: string) => ({
      sourceId: `${agentId}:1`,
      prompt: agentId === "agent" ? text : `${agentId} ${text}`,
    }),
    getFirstWorkspacePrompt: async () => ({ sourceId: "agent:1", prompt: text }),
    hasOtherAgentInWorkspace: async () => setup.otherThread ?? false,
    // Like the real one, replaces the title only while it is still the expected one.
    replaceTitleIfUnchanged: async (agentId: string, expected: string, next: string) => {
      if (agentTitles.get(agentId) !== expected) return false;
      agentTitles.set(agentId, next);
      return true;
    },
  } as unknown as AgentManager;
  // Like the real fallback loop, report which candidate wrote the names.
  const generate = vi
    .mocked(generateStructuredAgentResponseWithFallback)
    .mockReset()
    .mockImplementation((async (options: {
      providers: unknown[];
      onSucceeded?: (candidate: unknown) => void;
    }) => {
      options.onSucceeded?.(options.providers[0]);
      return { titles: [...names] };
    }) as never);
  const folderNames: string[] = [];
  const service = new WorkspaceTitleSuggestions({
    agentManager,
    workspaceRegistry: {
      get: async () => workspace,
      update: async (_id, mutate) => {
        workspace = mutate(workspace);
        return workspace;
      },
    },
    renameWorkspaceFolder: async (_workspace, name) => void folderNames.push(name),
    providerSnapshotManager: {
      getSnapshot: () => ({ cwd: "/tmp", records: [] }),
      listProviders: async () =>
        [OWN_ACCOUNT, "claude-account-2", "codex"].map((provider) => ({
          provider,
          enabled: true,
          status: "ready",
          models: [{ id: provider === "codex" ? "gpt-5.4-mini" : "claude-haiku", label: "" }],
        })) as never,
    },
    readDaemonConfig: () => ({ metadataGeneration: { providers: setup.manualProviders ?? [] } }),
    logger,
    namingAccounts: setup.namingAccounts,
  });
  const nameAgent = () =>
    service.nameAgent({
      agentId: "agent",
      provider: setup.provider ?? OWN_ACCOUNT,
      workspaceId: "workspace",
      cwd: "/tmp",
      text,
      provisionalTitle,
    });
  const callArgs = (index = 0) =>
    generate.mock.calls[index]?.[0] as unknown as {
      prompt: string;
      providers: unknown;
      lean: boolean;
      signal: AbortSignal;
    };
  return {
    service,
    agentManager,
    nameAgent,
    generate,
    callArgs,
    provisionalTitle,
    agentTitle: () => agentTitles.get("agent"),
    workspaceTitle: () => workspace.title,
    folderNames,
  };
}

describe("automatic thread names", () => {
  test("one call names the thread and its empty workspace, and Rename offers the same names", async () => {
    const subject = namingFixture();

    await subject.nameAgent();

    expect(subject.agentTitle()).toBe(names[0]);
    expect(subject.workspaceTitle()).toBe(names[0]);
    // The sidebar folder made for the workspace is offered the same name.
    expect(subject.folderNames).toEqual([names[0]]);
    const writer = { provider: OWN_ACCOUNT, model: "claude-haiku" };
    expect(
      await subject.service.suggestForAgent({
        agentId: "agent",
        provider: OWN_ACCOUNT,
        cwd: "/tmp",
        regenerate: false,
      }),
    ).toEqual({ titles: names, writer });
    expect(
      await subject.service.suggestForWorkspace({
        ...input,
        providerOf: async () => OWN_ACCOUNT,
      }),
    ).toEqual({ titles: names, writer });
    expect(subject.generate).toHaveBeenCalledOnce();
    expect(subject.callArgs()).toMatchObject({
      lean: true,
      providers: [{ provider: OWN_ACCOUNT, model: "claude-haiku" }],
    });
    // Only the opening of a long message is sent.
    expect(subject.callArgs().prompt).toContain("Please make new workspaces and tabs");
    expect(subject.callArgs().prompt).not.toContain("TAIL");

    const refreshed = ["Workspace title chooser", "Metadata writer selection", "Rename title menu"];
    subject.generate.mockImplementationOnce(async ({ onSucceeded }) => {
      onSucceeded?.(writer);
      return { titles: refreshed };
    });
    const thread = { agentId: "agent", provider: OWN_ACCOUNT, cwd: "/tmp", regenerate: false };
    const workspace = { ...input, providerOf: async () => OWN_ACCOUNT };
    await expect(subject.service.suggestForAgent({ ...thread, regenerate: true })).resolves.toEqual(
      {
        titles: refreshed,
        writer,
      },
    );
    await expect(subject.service.suggestForAgent(thread)).resolves.toEqual({
      titles: refreshed,
      writer,
    });
    await expect(subject.service.suggestForWorkspace(workspace)).resolves.toEqual({
      titles: refreshed,
      writer,
    });
    expect(subject.generate).toHaveBeenCalledTimes(2);
  });

  test.each([
    {
      case: "a name typed before the automatic one arrives is kept",
      setup: { agentTitle: "renaming tabs" },
      expected: { agent: "renaming tabs", workspace: names[0], folder: [names[0]] },
    },
    {
      case: "a named workspace keeps its name, and so does its folder",
      setup: { workspaceTitle: "Garden plans" },
      expected: { agent: names[0], workspace: "Garden plans", folder: [] },
    },
    {
      case: "a later thread does not name the workspace",
      setup: { otherThread: true },
      expected: { agent: names[0], workspace: null, folder: [] },
    },
  ])("$case", async ({ setup, expected }) => {
    const subject = namingFixture(setup);

    await subject.nameAgent();

    expect({
      agent: subject.agentTitle(),
      workspace: subject.workspaceTitle(),
      folder: subject.folderNames,
    }).toEqual(expected);
  });

  // Maintainer's call 1: which account may read a first message.
  test.each([
    {
      accounts: "thread-account" as const,
      claudeThread: { provider: "claude-account-2", model: "claude-haiku" },
      codexThreadNamed: false,
    },
    {
      accounts: "metadata-list" as const,
      claudeThread: { provider: OWN_ACCOUNT, model: "claude-haiku" },
      codexThreadNamed: true,
    },
  ])(
    "$accounts decides who reads a first message",
    async ({ accounts, claudeThread, codexThreadNamed }) => {
      const claude = namingFixture({ provider: "claude-account-2", namingAccounts: accounts });
      await claude.nameAgent();
      // The first candidate is the account that would read the message.
      expect((claude.callArgs().providers as unknown[])[0]).toEqual(claudeThread);

      const codex = namingFixture({ provider: "codex", namingAccounts: accounts });
      await codex.nameAgent();
      expect(codex.agentTitle()).toBe(codexThreadNamed ? names[0] : codex.provisionalTitle);
    },
  );

  test("automatic naming requires tool-less providers while explicit Rename can use the full Manual list", async () => {
    const manual = namingFixture({
      provider: "codex",
      manualProviders: [
        { provider: "codex", model: "gpt-5.4-mini" },
        { provider: "claude-account-2", model: "claude-haiku" },
      ],
    });
    await manual.nameAgent();
    expect(manual.generate).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        providers: [expect.objectContaining({ provider: "claude-account-2" })],
        agentConfigOverrides: expect.objectContaining({ toolAccess: "none" }),
      }),
    );

    await manual.service.suggestForAgent({
      agentId: "agent",
      provider: "codex",
      cwd: "/tmp",
      regenerate: true,
    });
    expect(manual.generate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        providers: [
          expect.objectContaining({ provider: "codex" }),
          expect.objectContaining({ provider: "claude-account-2" }),
        ],
        agentConfigOverrides: expect.not.objectContaining({ toolAccess: "none" }),
      }),
    );
  });

  test("threads on two accounts with the same first message are each written by their own account", async () => {
    const subject = namingFixture();
    const suggest = (provider: string) =>
      subject.service.suggestForAgent({
        agentId: "agent",
        provider,
        cwd: "/tmp",
        regenerate: false,
      });

    expect((await suggest(OWN_ACCOUNT)).writer?.provider).toBe(OWN_ACCOUNT);
    expect((await suggest("claude-account-2")).writer?.provider).toBe("claude-account-2");
    expect(subject.generate).toHaveBeenCalledTimes(2);
  });

  test("concurrent workspace renames follow the first thread's current account", async () => {
    const { service, generate } = namingFixture();
    const suggest = (provider: string) =>
      service.suggestForWorkspace({ ...input, providerOf: async () => provider });

    const [first, second] = await Promise.all([suggest(OWN_ACCOUNT), suggest("claude-account-2")]);
    expect(first.writer?.provider).toBe(OWN_ACCOUNT);
    expect(second.writer?.provider).toBe("claude-account-2");
    expect(await suggest(OWN_ACCOUNT)).toEqual(first);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  test("a message of a few words names only its tab, without a model call", async () => {
    const subject = namingFixture({ text: "continue" });

    await subject.nameAgent();

    expect(subject.generate).not.toHaveBeenCalled();
    expect(subject.agentTitle()).toBe("continue");
    // The workspace keeps its folder or branch name rather than becoming "continue".
    expect(subject.workspaceTitle()).toBeNull();
  });

  test("automatic naming and an open Rename dialog share one call", async () => {
    const subject = namingFixture();

    await Promise.all([
      subject.nameAgent(),
      subject.service.suggestForAgent({
        agentId: "agent",
        provider: OWN_ACCOUNT,
        cwd: "/tmp",
        regenerate: false,
      }),
    ]);

    expect(subject.generate).toHaveBeenCalledOnce();
  });

  test("a failed call keeps the first-line title; fewer than three distinct names still name it", async () => {
    const subject = namingFixture();
    subject.generate.mockRejectedValueOnce(new Error("provider unavailable"));

    await expect(subject.nameAgent()).rejects.toThrow("provider unavailable");
    expect(subject.agentTitle()).toBe(subject.provisionalTitle);

    // Two of these collapse into one when cleaned, so Rename would refuse the set.
    subject.generate.mockResolvedValueOnce({
      titles: ["Dark mode toggle", "dark mode toggle.", "Theme switch"],
    });
    await subject.nameAgent();
    expect(subject.agentTitle()).toBe("Dark mode toggle");
  });

  test("a stuck call is aborted after the timeout and frees its slot", async () => {
    vi.useFakeTimers();
    try {
      const subject = namingFixture();
      let finishCleanup!: () => void;
      const cleanup = new Promise<never>((_, reject) => {
        finishCleanup = () => reject(new Error("closed"));
      });
      subject.generate.mockImplementation(() => cleanup);
      const stuck = ["agent-1", "agent-2"].map((agentId) =>
        subject.service.suggestForAgent({
          agentId,
          provider: OWN_ACCOUNT,
          cwd: "/tmp",
          regenerate: false,
        }),
      );
      const settled = Promise.allSettled(stuck);
      await vi.advanceTimersByTimeAsync(NAMING_TIMEOUT_MS);
      expect((await settled).map((result) => result.status)).toEqual(["rejected", "rejected"]);
      for (const index of [0, 1]) expect(subject.callArgs(index).signal.aborted).toBe(true);

      subject.generate.mockResolvedValue({ titles: names });
      const queued = subject.service.suggestForAgent({
        agentId: "agent-3",
        provider: OWN_ACCOUNT,
        cwd: "/tmp",
        regenerate: false,
      });
      const expired = Promise.allSettled([queued]);
      await vi.advanceTimersByTimeAsync(NAMING_TIMEOUT_MS);
      finishCleanup();
      await vi.advanceTimersByTimeAsync(0);
      expect(subject.generate).toHaveBeenCalledTimes(2);
      expect(await expired).toMatchObject([{ status: "rejected" }]);
      await expect(
        subject.service.suggestForAgent({
          agentId: "agent-3",
          provider: OWN_ACCOUNT,
          cwd: "/tmp",
          regenerate: false,
        }),
      ).resolves.toMatchObject({ titles: names });
    } finally {
      vi.useRealTimers();
    }
  });

  test("an unconfirmed provider close keeps its slot and prevents fallback", async () => {
    const subject = namingFixture({
      manualProviders: [{ provider: OWN_ACCOUNT }, { provider: "codex" }],
    });
    const actual = await vi.importActual<typeof import("./agent/agent-response-loop.js")>(
      "./agent/agent-response-loop.js",
    );
    subject.generate.mockImplementation(actual.generateStructuredAgentResponseWithFallback);
    const owned = new Set<string>();
    let nextId = 0;
    let cleanupFails = true;
    const createAgent = vi.fn(async ({ provider }: { provider: string }) => {
      const id = `${provider}-${++nextId}`;
      owned.add(id);
      return { id };
    });
    const deleteAgentState = vi.fn(async () => {});
    Object.assign(subject.agentManager, {
      getProviderAvailability: async () => ({ available: true, error: null }),
      createAgent,
      getAgent: (id: string) => (owned.has(id) ? { id } : null),
      runAgent: async (id: string) => {
        if (cleanupFails && id.startsWith(OWN_ACCOUNT)) throw new Error("No response");
        return { finalText: JSON.stringify({ titles: names }) };
      },
      closeAgent: async (id: string) => {
        if (cleanupFails && id.startsWith(OWN_ACCOUNT)) throw new Error("Native exit unconfirmed");
        owned.delete(id);
      },
      deleteAgentState,
    });
    const suggest = (agentId: string) =>
      subject.service.suggestForAgent({
        agentId,
        provider: OWN_ACCOUNT,
        cwd: "/tmp",
        regenerate: false,
      });

    await expect(suggest("agent-1")).rejects.toThrow("provider cleanup failed");
    await expect(suggest("agent-2")).rejects.toThrow("provider cleanup failed");
    await expect(suggest("agent-3")).rejects.toThrow("provider cleanup failed");
    expect(createAgent.mock.calls.map(([config]) => config.provider)).toEqual([
      OWN_ACCOUNT,
      OWN_ACCOUNT,
    ]);
    expect(deleteAgentState).not.toHaveBeenCalled();

    owned.delete(`${OWN_ACCOUNT}-1`);
    cleanupFails = false;
    await expect(suggest("agent-3")).resolves.toMatchObject({ titles: names });
    expect(createAgent).toHaveBeenCalledTimes(3);
    expect(owned).toEqual(new Set([`${OWN_ACCOUNT}-2`]));
  });

  test("names are single-line, visible, unquoted, at most 40 characters and not repeated", () => {
    expect(
      cleanNames([
        '"Workspace‮ auto-naming."',
        "workspace AUTO-naming",
        "Line one\nline two",
        "A name that runs on well past the forty character limit",
        `${"x".repeat(39)}😀tail`,
      ]),
    ).toEqual([
      "Workspace auto-naming",
      "A name that runs on well past the forty",
      `${"x".repeat(39)}😀`,
    ]);
  });
  test("requests a lean tool-less launch under strict repository isolation", async () => {
    vi.stubEnv("PASEO_REPOSITORY_ISOLATION", "strict");
    const { service, generate } = fixture();
    await service.suggest(input);
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ lean: true }));
  });
});

// Lengths are counted in characters a person sees as one, never half an emoji.
test("naming counts and clips whole characters", () => {
  expect(isSelfNamingMessage("🌸".repeat(21))).toBe(true);
  const clipped = clipNamingSource(`${"a".repeat(1499)}😀${"b".repeat(10)}`);
  expect(clipped.isWellFormed()).toBe(true);
  expect(clipped).toContain("😀");
});
