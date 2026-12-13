import { describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { AgentManager } from "./agent/agent-manager.js";
import { WorkspaceMatchSuggestions, selectReportedMatches } from "./workspace-match-suggestions.js";
import {
  lexicalWorkspaceMatch,
  rankWorkspaceMatchCandidates,
  type RankedWorkspaceMatchCandidate,
  type WorkspaceMatchCandidateSource,
} from "./workspace-match-candidates.js";

const DAY = 24 * 60 * 60_000;

function source(
  overrides: Partial<WorkspaceMatchCandidateSource> & { workspaceId: string; title: string },
): WorkspaceMatchCandidateSource {
  return {
    projectId: "prj_portal",
    projectName: "Riverside Portal",
    cwd: "/projects/portal",
    branch: null,
    labels: [],
    chatTitles: [],
    lastActivityAt: Date.now() - DAY,
    ...overrides,
  };
}

function ranked(
  overrides: Partial<RankedWorkspaceMatchCandidate> & { workspaceId: string },
): RankedWorkspaceMatchCandidate {
  return {
    ...source({ workspaceId: overrides.workspaceId, title: "Existing work" }),
    sameProject: true,
    lexicalScore: 1,
    strongTokenMatches: 2,
    ...overrides,
  };
}

describe("rankWorkspaceMatchCandidates", () => {
  it("keeps every workspace in the selected project so the model can judge subject overlap", () => {
    // "Design new-hire portal walkthrough" shares no distinctive word with this draft, but it is
    // the same initiative. Word matching must not be what decides that.
    const candidates = rankWorkspaceMatchCandidates({
      draft: "Write the onboarding runbook for employees joining the company",
      projectId: "prj_portal",
      sources: [
        source({ workspaceId: "wks_walkthrough", title: "Design new-hire portal walkthrough" }),
        source({ workspaceId: "wks_runbook", title: "Create employee onboarding runbook" }),
      ],
    });
    expect(candidates.map((candidate) => candidate.workspaceId)).toEqual([
      "wks_runbook",
      "wks_walkthrough",
    ]);
    expect(candidates[1]?.lexicalScore).toBe(0);
  });

  it("offers another project's workspace only once it shares distinctive words", () => {
    const sources = [
      source({
        workspaceId: "wks_ops_runbook",
        title: "Create new hire onboarding runbook",
        projectId: "prj_ops",
        projectName: "Ops manual",
      }),
      source({
        workspaceId: "wks_ops_payroll",
        title: "Submit certified payroll reports",
        projectId: "prj_ops",
        projectName: "Ops manual",
      }),
    ];
    const candidates = rankWorkspaceMatchCandidates({
      draft: "Draft the onboarding runbook for a new hire starting next week",
      projectId: "prj_portal",
      sources,
    });
    expect(candidates.map((candidate) => candidate.workspaceId)).toEqual(["wks_ops_runbook"]);
    expect(candidates[0]?.sameProject).toBe(false);
  });

  it("orders equal scores by recency and honours the candidate cap", () => {
    const sources = [
      source({ workspaceId: "wks_old", title: "Unrelated work", lastActivityAt: 10 * DAY }),
      source({ workspaceId: "wks_new", title: "Unrelated work", lastActivityAt: 90 * DAY }),
    ];
    const candidates = rankWorkspaceMatchCandidates({
      draft: "Add split receipt costing to the estimating portal",
      projectId: "prj_portal",
      sources,
      maxCandidates: 1,
    });
    expect(candidates.map((candidate) => candidate.workspaceId)).toEqual(["wks_new"]);
  });

  it("matches a workspace through its chat titles, not only its own name", () => {
    const candidates = rankWorkspaceMatchCandidates({
      draft: "Split the receipt across two jobs when costing it",
      projectId: "prj_portal",
      sources: [
        source({
          workspaceId: "wks_receipts",
          title: "Expenses cleanup",
          chatTitles: ["Implement split receipt costing"],
        }),
      ],
    });
    expect(candidates[0]?.strongTokenMatches).toBeGreaterThanOrEqual(2);
  });
});

describe("selectReportedMatches", () => {
  const candidates = [
    ranked({ workspaceId: "wks_same" }),
    ranked({ workspaceId: "wks_other", sameProject: false }),
  ];

  it("drops a workspace the daemon never offered", () => {
    expect(
      selectReportedMatches(
        [{ workspaceId: "wks_invented", confidence: "high", reason: "same work" }],
        candidates,
      ),
    ).toEqual([]);
  });

  it("drops a confidence it does not report and keeps the ones it does", () => {
    expect(
      selectReportedMatches(
        [
          { workspaceId: "wks_same", confidence: "low", reason: "vaguely similar" },
          { workspaceId: "wks_same", confidence: "medium", reason: "same  receipts work" },
        ],
        candidates,
      ),
    ).toEqual([{ workspaceId: "wks_same", confidence: "medium", reason: "same receipts work" }]);
  });

  it("requires high confidence before moving the chat to another project", () => {
    expect(
      selectReportedMatches(
        [{ workspaceId: "wks_other", confidence: "medium", reason: "related hiring work" }],
        candidates,
      ),
    ).toEqual([]);
    expect(
      selectReportedMatches(
        [{ workspaceId: "wks_other", confidence: "high", reason: "same hiring runbook" }],
        candidates,
      ),
    ).toEqual([{ workspaceId: "wks_other", confidence: "high", reason: "same hiring runbook" }]);
  });

  it("reports each workspace once, best first, and at most three", () => {
    const many = ["a", "b", "c", "d"].map((id) => ranked({ workspaceId: id }));
    const matches = selectReportedMatches(
      [
        { workspaceId: "a", confidence: "high", reason: "one" },
        { workspaceId: "a", confidence: "medium", reason: "duplicate" },
        { workspaceId: "b", confidence: "high", reason: "two" },
        { workspaceId: "c", confidence: "high", reason: "three" },
        { workspaceId: "d", confidence: "high", reason: "four" },
      ],
      many,
    );
    expect(matches.map((match) => match.workspaceId)).toEqual(["a", "b", "c"]);
  });
});

describe("lexicalWorkspaceMatch", () => {
  it("stays silent when the draft shares too little with any workspace", () => {
    expect(
      lexicalWorkspaceMatch([ranked({ workspaceId: "wks", strongTokenMatches: 1 })]),
    ).toBeNull();
  });

  it("never offers another project without a model to judge it", () => {
    expect(
      lexicalWorkspaceMatch([
        ranked({ workspaceId: "wks_other", sameProject: false, strongTokenMatches: 4 }),
      ]),
    ).toBeNull();
  });
});

describe("WorkspaceMatchSuggestions", () => {
  function build(options: {
    workspaces?: unknown[];
    projects?: unknown[];
    agents?: unknown[];
    manager?: AgentManager;
  }): WorkspaceMatchSuggestions {
    return new WorkspaceMatchSuggestions({
      agentManager: options.manager ?? ({} as AgentManager),
      agentStorage: { list: async () => (options.agents ?? []) as never },
      workspaceRegistry: { list: async () => (options.workspaces ?? []) as never },
      projectRegistry: { list: async () => (options.projects ?? []) as never },
      // No metadata model is available, so suggesting falls back to word matching.
      providerSnapshotManager: { listProviders: async () => [] },
      readDaemonConfig: () =>
        options.manager
          ? { metadataGeneration: { providers: [{ provider: "claude", model: "haiku" }] } }
          : {},
      logger: pino({ level: "silent" }),
    });
  }

  const workspace = {
    workspaceId: "wks_change_orders",
    projectId: "prj_portal",
    cwd: "/projects/portal",
    title: "Add change orders to employee work orders",
    displayName: "feat/change-orders",
    branch: null,
    labels: [],
    archivedAt: null,
    updatedAt: new Date().toISOString(),
  };

  it("says nothing about a draft too short to have a subject", async () => {
    expect(await build({ workspaces: [workspace] }).suggest({ draft: "fix this" })).toEqual([]);
  });

  it("falls back to word matching when no metadata model is available", async () => {
    const matches = await build({ workspaces: [workspace] }).suggest({
      draft: "Add change order requests to the work orders screen",
      projectId: "prj_portal",
    });
    expect(matches).toEqual([
      { workspaceId: "wks_change_orders", confidence: "medium", reason: null },
    ]);
  });

  it("classifies drafts without tools and omits private acceptance chat titles", async () => {
    const createAgent = vi.fn(async () => ({ id: "classifier" }));
    const runAgent = vi.fn(async () => ({ finalText: '{"matches":[]}' }));
    const manager = {
      createAgent,
      runAgent,
      getProviderAvailability: async () => ({ available: true }),
      closeAgent: async () => {},
      deleteAgentState: async () => {},
    } as unknown as AgentManager;
    const chat = {
      workspaceId: workspace.workspaceId,
      updatedAt: workspace.updatedAt,
      cwd: workspace.cwd,
      title: "Ordinary chat",
    };
    await build({
      manager,
      workspaces: [workspace],
      agents: [
        chat,
        {
          ...chat,
          title: "Private title",
          cwd: `/factory/lean/runner-workspaces/${"a".repeat(64)}/acceptance-private-1-${"b".repeat(40)}`,
        },
      ],
    }).suggest({
      draft: "Add change order requests to the work orders screen",
      projectId: "prj_portal",
    });
    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ toolAccess: "none", internal: true }),
      undefined,
      expect.objectContaining({ persistSession: false }),
    );
    expect(runAgent).toHaveBeenCalledWith("classifier", expect.stringContaining("Ordinary chat"));
    expect(runAgent).not.toHaveBeenCalledWith(
      "classifier",
      expect.stringContaining("Private title"),
    );
  });

  it("leaves out workspaces a new chat should never join", async () => {
    const matches = await build({
      workspaces: [
        { ...workspace, workspaceId: "wks_archived", archivedAt: new Date().toISOString() },
        { ...workspace, workspaceId: "wks_background", background: true },
        {
          ...workspace,
          workspaceId: "wks_pull_request",
          untrustedSource: {
            kind: "change_request",
            forge: "github",
            number: 7,
            headRepository: "someone/fork",
          },
        },
        { ...workspace, workspaceId: "wks_system", systemMembership: { role: "mechanic" } },
        {
          ...workspace,
          workspaceId: "wks_factory",
          factoryMembership: {
            installationId: "i",
            projectId: "p",
            serverId: "s",
            role: "worker",
          },
        },
      ],
    }).suggest({
      draft: "Add change order requests to the work orders screen",
      projectId: "prj_portal",
    });
    expect(matches).toEqual([]);
  });
});
