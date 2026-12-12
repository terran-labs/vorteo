import { describe, expect, test } from "vitest";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  DirectorySyncCursorError,
  DirectorySyncService,
  isDirectorySyncPageCursor,
} from "./index.js";

function project(projectId: string, name: string) {
  return {
    projectId,
    projectDisplayName: name,
    projectRootPath: `/${projectId}`,
    projectKind: "git" as const,
  };
}

describe("DirectorySyncService", () => {
  test("owns sequencing and returns wire-ready latest project changes", () => {
    const service = new DirectorySyncService("generation");
    expect(service.synchronizeProjects([project("one", "One")], {}).sync).toMatchObject({
      mode: "snapshot",
      headSeq: 1,
    });

    service.sequenceProjectUpdate({ kind: "upsert", project: project("one", "Renamed") }, true);
    service.sequenceProjectUpdate({ kind: "upsert", project: project("one", "Latest") }, true);
    expect(
      service.synchronizeProjects([project("one", "Latest")], {
        generation: "generation",
        afterSeq: 1,
      }),
    ).toEqual({
      projects: [{ ...project("one", "Latest"), syncSeq: 3 }],
      sync: { generation: "generation", mode: "changes", headSeq: 3, removals: [] },
    });
  });

  test("sequences a hard project removal once", () => {
    const service = new DirectorySyncService("generation");
    service.synchronizeProjects([project("one", "One")], {});
    const update = { kind: "remove" as const, projectId: "one" };
    expect(service.sequenceProjectUpdate(update, true)).toEqual({
      ...update,
      generation: "generation",
      seq: 2,
    });
    expect(service.sequenceProjectUpdate(update, true)).toEqual({
      ...update,
      generation: "generation",
      seq: 2,
    });
    expect(
      service.synchronizeProjects([], { generation: "generation", afterSeq: 1 }).sync.removals,
    ).toEqual([{ id: "one", seq: 2 }]);
  });

  test("keeps one daemon-wide version for repeated observations", () => {
    const service = new DirectorySyncService("generation");
    const update = { kind: "upsert" as const, project: project("one", "One") };
    const sequenced = { ...update, generation: "generation", seq: 1 };
    expect(service.sequenceProjectUpdate(update, true)).toEqual(sequenced);
    expect(service.sequenceProjectUpdate(update, true)).toEqual(sequenced);
  });

  test("sequences only the project whose effective icon changed", () => {
    const service = new DirectorySyncService("generation");
    const one = { ...project("one", "One"), projectIconRevision: "icon-a" };
    const two = { ...project("two", "Two"), projectIconRevision: "icon-a" };
    service.synchronizeProjects([one, two], {});
    const changed = { ...one, projectIconRevision: "icon-b" };
    service.sequenceProjectUpdate({ kind: "upsert", project: changed }, true);

    expect(
      service.synchronizeProjects([changed, two], {
        generation: "generation",
        afterSeq: 2,
      }),
    ).toEqual({
      projects: [{ ...changed, syncSeq: 3 }],
      sync: { generation: "generation", mode: "changes", headSeq: 3, removals: [] },
    });
  });

  test("falls back to a snapshot when the daemon generation changes", () => {
    const service = new DirectorySyncService("new-generation");
    const read = service.synchronizeProjects([project("one", "One")], {
      generation: "old-generation",
      afterSeq: 10,
    });
    expect(read.sync).toMatchObject({
      mode: "snapshot",
      reason: "generation_changed",
      headSeq: 1,
    });
  });

  test("paginates cold agent directory sync snapshots when page is supplied", () => {
    const service = new DirectorySyncService("gen-1");
    const makeAgentEntry = (id: string) => ({
      agent: {
        id,
        provider: "codex",
        cwd: `/repo/${id}`,
        model: "gpt-5",
        createdAt: "2026-11-30T00:00:00.000Z",
        updatedAt: "2026-11-30T00:00:00.000Z",
        lastUserMessageAt: null,
        status: "idle",
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: false,
          supportsMcpServers: false,
          supportsReasoningStream: false,
          supportsToolInvocations: true,
          supportsRewindConversation: false,
          supportsRewindFiles: false,
          supportsRewindBoth: false,
        },
        currentModeId: null,
        availableModes: [],
        pendingPermissions: [],
        persistence: null,
        title: id,
        labels: {},
      } as AgentSnapshotPayload,
      project: {
        projectKey: "proj",
        projectDisplayName: "Project",
        projectRootPath: "/repo",
        projectKind: "git" as const,
        cwd: `/repo/${id}`,
      },
    });
    const entries = ["a1", "a2", "a3", "a4", "a5"].map(makeAgentEntry);

    // Without page, legacy unbounded behavior returns every entry.
    const unbounded = service.synchronizeAgents(entries, {});
    expect(unbounded.entries.map((entry) => entry.agent.id)).toEqual([
      "a1",
      "a2",
      "a3",
      "a4",
      "a5",
    ]);
    expect(unbounded.pageInfo).toEqual({ nextCursor: null, prevCursor: null, hasMore: false });

    // With page.limit, snapshot sync paginates across deterministic cursors.
    const page1 = service.synchronizeAgents(entries, {}, false, { limit: 2 });
    expect(page1.entries.map((entry) => entry.agent.id)).toEqual(["a1", "a2"]);
    expect(page1.pageInfo.hasMore).toBe(true);
    expect(isDirectorySyncPageCursor(page1.pageInfo.nextCursor ?? undefined)).toBe(true);
    expect(page1.sync).toMatchObject({ mode: "snapshot", generation: "gen-1", headSeq: 5 });

    const page2 = service.synchronizeAgents(entries, {}, false, {
      limit: 2,
      cursor: page1.pageInfo.nextCursor!,
    });
    expect(page2.entries.map((entry) => entry.agent.id)).toEqual(["a3", "a4"]);
    expect(page2.pageInfo.hasMore).toBe(true);
    expect(page2.pageInfo.prevCursor).toBe(page1.pageInfo.nextCursor);

    // Continuation also works if an older client omits sync on page 3.
    const page3 = service.synchronizeAgents(entries, undefined, false, {
      limit: 2,
      cursor: page2.pageInfo.nextCursor!,
    });
    expect(page3.entries.map((entry) => entry.agent.id)).toEqual(["a5"]);
    expect(page3.pageInfo.hasMore).toBe(false);
    expect(page3.pageInfo.nextCursor).toBeNull();

    // Paginated changes emit removals on page 1 only.
    const updatedEntries = [
      makeAgentEntry("a1"),
      { ...makeAgentEntry("a2"), agent: { ...makeAgentEntry("a2").agent, title: "a2-new" } },
      { ...makeAgentEntry("a3"), agent: { ...makeAgentEntry("a3").agent, title: "a3-new" } },
      { ...makeAgentEntry("a4"), agent: { ...makeAgentEntry("a4").agent, title: "a4-new" } },
    ];
    const deltaPage1 = service.synchronizeAgents(
      updatedEntries,
      { generation: "gen-1", afterSeq: 5 },
      false,
      { limit: 2 },
    );
    expect(deltaPage1.sync.mode).toBe("changes");
    expect(deltaPage1.entries.map((entry) => entry.agent.id)).toEqual(["a2", "a3"]);
    expect(deltaPage1.sync.removals).toEqual([{ id: "a5", seq: 9 }]);
    expect(deltaPage1.pageInfo.hasMore).toBe(true);

    const deltaPage2 = service.synchronizeAgents(
      updatedEntries,
      { generation: "gen-1", afterSeq: 5 },
      false,
      { limit: 2, cursor: deltaPage1.pageInfo.nextCursor! },
    );
    expect(deltaPage2.sync.mode).toBe("changes");
    expect(deltaPage2.entries.map((entry) => entry.agent.id)).toEqual(["a4"]);
    expect(deltaPage2.sync.removals).toEqual([]);
    expect(deltaPage2.pageInfo.hasMore).toBe(false);

    // Mid-pagination removals during a non-subscribed paginated sync are delivered on page 2
    // without duplicating page 1 removals.
    const midPaginationPage1 = service.synchronizeAgents(
      updatedEntries,
      { generation: "gen-1", afterSeq: 5 },
      false,
      { limit: 1 },
    );
    expect(midPaginationPage1.sync.removals).toEqual([{ id: "a5", seq: 9 }]);
    expect(midPaginationPage1.pageInfo.hasMore).toBe(true);
    const afterMidRemovalEntries = updatedEntries.filter((entry) => entry.agent.id !== "a1");
    const midPaginationPage2 = service.synchronizeAgents(
      afterMidRemovalEntries,
      { generation: "gen-1", afterSeq: 5 },
      false,
      { limit: 2, cursor: midPaginationPage1.pageInfo.nextCursor! },
    );
    expect(midPaginationPage2.sync.removals).toEqual([{ id: "a1", seq: 10 }]);

    // Invalid or cross-generation cursors throw DirectorySyncCursorError.
    expect(() =>
      service.synchronizeAgents(updatedEntries, {}, false, { limit: 2, cursor: "dsync1:bad" }),
    ).toThrow(DirectorySyncCursorError);
    const otherGenerationService = new DirectorySyncService("gen-2");
    expect(() =>
      otherGenerationService.synchronizeAgents(updatedEntries, {}, false, {
        limit: 2,
        cursor: page1.pageInfo.nextCursor!,
      }),
    ).toThrow(DirectorySyncCursorError);
  });
});
