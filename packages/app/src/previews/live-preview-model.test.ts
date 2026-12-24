import type { PreviewVersion } from "@getpaseo/protocol/previews";
import { describe, expect, it } from "vitest";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import {
  collectGlobalLivePreviews,
  collectHostLivePreviews,
  collectWorkspaceLivePreviews,
  filterDismissedStoppedPreviews,
  filterLivePreviews,
  isLivePreviewAnswering,
  isLivePreviewRowOpenable,
  isLivePreviewRunning,
  isLivePreviewStopped,
  LIVE_PREVIEW_STALE_MS,
  livePreviewRowCaption,
  managedPreviewCleanupKey,
  previewStoppedSignature,
  resolveLivePreviewLastUsedAt,
  resolveLivePreviewRowState,
  selectStaleRunningLivePreviews,
  selectStoppedLivePreviews,
  sortLivePreviews,
  type HostPreviewEntry,
  type LivePreviewRowItem,
} from "./live-preview-model";

function makeWorkspace({
  id,
  name,
  projectDisplayName,
  origin,
  scriptName = "preview",
}: {
  id: string;
  name: string;
  projectDisplayName: string;
  origin?: string;
  scriptName?: string;
}): WorkspaceDescriptor {
  return {
    id,
    name,
    title: name,
    projectDisplayName,
    scripts: origin
      ? [
          {
            scriptName,
            type: "service",
            lifecycle: "running",
            preview: {
              state: "ready",
              origin,
            },
          },
        ]
      : [],
  } as unknown as WorkspaceDescriptor;
}

function makeUrlVersion({
  id,
  workspaceId,
  lineage,
  title,
  liveUrl,
  description,
  hasThumbnail = false,
  number = 1,
  createdAt = "2026-12-06T01:00:00.000Z",
}: {
  id: string;
  workspaceId?: string;
  lineage: string;
  title: string;
  liveUrl: string;
  description?: string;
  hasThumbnail?: boolean;
  number?: number;
  createdAt?: string;
}): PreviewVersion {
  return {
    id,
    lineage,
    number,
    kind: "url",
    title,
    description,
    liveUrl,
    hasThumbnail,
    workspaceId,
    agentId: "agent-1",
    createdAt,
    annotations: [],
  } as unknown as PreviewVersion;
}

describe("live-preview-model", () => {
  it("keeps both same-origin artifact lineages once alongside a managed service in workspace list", () => {
    const workspace = makeWorkspace({
      id: "wks_a",
      name: "Alpha",
      projectDisplayName: "Project Alpha",
      origin: "https://lab.example.ts.net:44444",
      scriptName: "web-dev",
    });
    const urlVersions = [
      makeUrlVersion({
        id: "ver_root",
        workspaceId: "wks_a",
        lineage: "live-root",
        title: "Alpha App",
        description: "Primary landing page",
        liveUrl: "https://lab.example.ts.net:44444/",
        createdAt: "2026-12-06T01:00:00.000Z",
      }),
      makeUrlVersion({
        id: "ver_settings",
        workspaceId: "wks_a",
        lineage: "live-settings",
        title: "Alpha Settings",
        description: "Settings preview route",
        liveUrl: "https://lab.example.ts.net:44444/settings/general",
        createdAt: "2026-12-06T01:05:00.000Z",
      }),
    ];

    const rows = collectWorkspaceLivePreviews({
      serverId: "srv_1",
      workspace,
      urlVersions,
    });

    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.url)).toEqual([
      "https://lab.example.ts.net:44444/",
      "https://lab.example.ts.net:44444/settings/general",
    ]);
    expect(rows[0]).toMatchObject({
      title: "Alpha App",
      description: "Primary landing page",
      artifactLineage: "live-root",
      workspaceId: "wks_a",
    });
    expect(rows[0]?.script?.scriptName).toBe("web-dev");
    expect(rows[1]).toMatchObject({
      title: "Alpha Settings",
      description: "Settings preview route",
      artifactLineage: "live-settings",
      script: null,
    });
  });

  it("lists one service with distinct links and leaves unrelated URLs in Artifacts", () => {
    const wksA = makeWorkspace({
      id: "wks_a",
      name: "Alpha",
      projectDisplayName: "Project Alpha",
      origin: "https://lab.example.ts.net:44444",
      scriptName: "web-dev",
    });
    const wksB = makeWorkspace({
      id: "wks_b",
      name: "Beta",
      projectDisplayName: "Project Beta",
    });
    const entry: HostPreviewEntry = {
      serverId: "srv_1",
      workspaces: new Map([
        [wksA.id, wksA],
        [wksB.id, wksB],
      ]),
      artifactsV2: true,
    };
    const metaVersions = [
      makeUrlVersion({
        id: "ver_a_root",
        workspaceId: "wks_a",
        lineage: "live-root",
        title: "Alpha Home",
        liveUrl: "https://lab.example.ts.net:44444/",
        createdAt: "2026-12-06T01:00:00.000Z",
      }),
      makeUrlVersion({
        id: "ver_a_docs",
        workspaceId: "wks_a",
        lineage: "live-docs",
        title: "Alpha Docs",
        description: "Updated docs",
        hasThumbnail: true,
        liveUrl: "https://lab.example.ts.net:44444/docs",
        createdAt: "2026-12-06T01:02:00.000Z",
      }),
      makeUrlVersion({
        id: "ver_b_admin",
        workspaceId: "wks_b",
        lineage: "beta-admin",
        title: "Beta Admin",
        description: "Belongs strictly to Beta",
        liveUrl: "https://lab.example.ts.net:44444/admin",
        createdAt: "2026-12-06T01:10:00.000Z",
      }),
    ];

    metaVersions.push(
      {
        ...metaVersions[0]!,
        id: "old-root",
        agentId: "agent-2",
        lineage: "previous-home",
        title: "Old home",
        createdAt: "2026-12-05T00:00:00.000Z",
      },
      {
        ...metaVersions[1]!,
        id: "old-docs",
        agentId: "agent-3",
        lineage: "previous-docs",
        title: "Old docs",
        description: "Stale",
        hasThumbnail: false,
        createdAt: "2026-12-05T00:00:00.000Z",
      },
    );
    metaVersions.push({
      ...metaVersions[0]!,
      id: "first-root",
      createdAt: "2026-12-04T00:00:00.000Z",
    });
    const grouped = collectGlobalLivePreviews(
      [entry],
      new Map(),
      new Map([[entry.serverId, metaVersions]]),
    );
    expect(grouped).toHaveLength(1);
    const running = filterLivePreviews(grouped, "running");
    expect(running).toHaveLength(1);
    expect(running[0]?.publications?.map((version) => version.id)).toEqual([
      "ver_a_docs",
      "ver_a_root",
      "old-root",
      "old-docs",
      "first-root",
    ]);
    expect(new Set(running[0]?.publications?.map((version) => version.agentId)).size).toBe(3);
    const restarted = {
      ...wksA,
      scripts: wksA.scripts.map((script) => ({ ...script, terminalId: "replacement" })),
    };
    const after = collectHostLivePreviews(
      { ...entry, workspaces: new Map([[wksA.id, restarted]]) },
      "Host",
      metaVersions,
    );
    expect(after.map((row) => row.key)).toEqual(running.map((row) => row.key));
    expect(after[0]?.publications).toEqual(running[0]?.publications);
    expect(running[0]).toMatchObject({
      title: "Alpha Home",
      destinations: [
        {
          title: "Alpha Docs",
          description: "Updated docs",
          hasThumbnail: true,
          artifactVersionId: "ver_a_docs",
        },
      ],
    });
    const artifacts = collectWorkspaceLivePreviews({
      serverId: entry.serverId,
      workspace: wksB,
      urlVersions: metaVersions.filter((v) => v.workspaceId === wksB.id),
    });
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({ title: "Beta Admin", script: null });
  });

  it("never borrows metadata from a different workspace when a managed service has no own-workspace artifact", () => {
    const wksA = makeWorkspace({
      id: "wks_a",
      name: "Alpha",
      projectDisplayName: "Project Alpha",
      origin: "https://lab.example.ts.net:44444",
      scriptName: "alpha-preview",
    });
    const wksB = makeWorkspace({
      id: "wks_b",
      name: "Beta",
      projectDisplayName: "Project Beta",
    });
    const entry: HostPreviewEntry = {
      serverId: "srv_1",
      workspaces: new Map([
        [wksA.id, wksA],
        [wksB.id, wksB],
      ]),
      artifactsV2: true,
    };
    const metaVersions = [
      makeUrlVersion({
        id: "ver_b_root",
        workspaceId: "wks_b",
        lineage: "beta-root",
        title: "Beta Dashboard",
        description: "Beta's own link",
        liveUrl: "https://lab.example.ts.net:44444/",
      }),
    ];

    const globalRows = collectGlobalLivePreviews(
      [entry],
      new Map([["srv_1", "Lab Host"]]),
      new Map([["srv_1", metaVersions]]),
    );

    expect(globalRows).toHaveLength(1);
    const managedRow = globalRows.find((r) => r.script !== null);
    expect(managedRow).toMatchObject({
      workspaceId: "wks_a",
      projectLabel: "Project Alpha",
      title: "alpha-preview",
      description: null,
      artifactVersionId: undefined,
    });
    expect(managedRow?.destinations).toBeUndefined();
  });

  it("collapses multiple versions of the same lineage so older versions do not duplicate", () => {
    const workspace = makeWorkspace({
      id: "wks_a",
      name: "Alpha",
      projectDisplayName: "Project Alpha",
      origin: "https://lab.example.ts.net:44444",
      scriptName: "web",
    });
    const urlVersions = [
      makeUrlVersion({
        id: "ver_1",
        workspaceId: "wks_a",
        lineage: "live-app",
        number: 1,
        title: "Alpha v1",
        liveUrl: "https://lab.example.ts.net:44444/",
        createdAt: "2026-12-06T01:00:00.000Z",
      }),
      makeUrlVersion({
        id: "ver_2",
        workspaceId: "wks_a",
        lineage: "live-app",
        number: 2,
        title: "Alpha v2",
        liveUrl: "https://lab.example.ts.net:44444/",
        createdAt: "2026-12-06T01:10:00.000Z",
      }),
      makeUrlVersion({
        id: "ver_sibling",
        workspaceId: "wks_a",
        lineage: "live-storybook",
        number: 1,
        title: "Storybook",
        liveUrl: "https://lab.example.ts.net:44444/storybook",
        createdAt: "2026-12-06T01:05:00.000Z",
      }),
    ];

    const rows = collectWorkspaceLivePreviews({
      serverId: "srv_1",
      workspace,
      urlVersions,
    });

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ title: "Alpha v2", artifactVersionId: "ver_2" });
    expect(rows[1]).toMatchObject({ title: "Storybook", artifactVersionId: "ver_sibling" });
  });

  it("propagates hasThumbnail for managed and standalone live preview rows", () => {
    const workspace = makeWorkspace({
      id: "wks_a",
      name: "Alpha",
      projectDisplayName: "Project Alpha",
      origin: "https://lab.example.ts.net:44444",
      scriptName: "web",
    });
    const urlVersions = [
      makeUrlVersion({
        id: "ver_managed",
        workspaceId: "wks_a",
        lineage: "live-app",
        title: "Alpha App",
        liveUrl: "https://lab.example.ts.net:44444/",
        hasThumbnail: true,
      }),
      makeUrlVersion({
        id: "ver_standalone",
        workspaceId: "wks_a",
        lineage: "live-docs",
        title: "Alpha Docs",
        liveUrl: "https://lab.example.ts.net:44444/docs",
        hasThumbnail: true,
      }),
    ];

    const rows = collectWorkspaceLivePreviews({
      serverId: "srv_1",
      workspace,
      urlVersions,
    });

    expect(rows[0]).toMatchObject({ artifactVersionId: "ver_managed", hasThumbnail: true });
    expect(rows[1]).toMatchObject({ artifactVersionId: "ver_standalone", hasThumbnail: true });
  });

  it("classifies stopped previews, dismisses them by stop signature, and restores them when restarted or re-stopped", () => {
    const stoppedWorkspace = {
      id: "wks_stopped",
      name: "Stopped App",
      title: "Stopped App",
      projectDisplayName: "Project Alpha",
      scripts: [
        {
          scriptName: "web",
          type: "service",
          lifecycle: "stopped",
          preview: {
            state: "stopped",
            stopReason: "stopped",
            stoppedAt: "2026-12-07T10:00:00.000Z",
            origin: "https://lab.example.ts.net:32781",
          },
        },
      ],
    } as unknown as WorkspaceDescriptor;
    const shuttingDownWorkspace = {
      id: "wks_stopping",
      name: "Stopping App",
      title: "Stopping App",
      projectDisplayName: "Project Alpha",
      scripts: [
        {
          scriptName: "web",
          type: "service",
          lifecycle: "running",
          preview: {
            state: "ready",
            origin: "https://lab.example.ts.net:32782",
            restart: { status: "stopping", mode: "stop", at: "2026-12-07T12:00:00.000Z" },
          },
        },
      ],
    } as unknown as WorkspaceDescriptor;

    const entry: HostPreviewEntry = {
      serverId: "srv_1",
      workspaces: new Map([
        [stoppedWorkspace.id, stoppedWorkspace],
        [shuttingDownWorkspace.id, shuttingDownWorkspace],
      ]),
      artifactsV2: true,
    };

    const rows = collectHostLivePreviews(entry, "Host", []);
    const stopped = selectStoppedLivePreviews(rows);
    expect(stopped.map((item) => item.workspaceId)).toEqual(["wks_stopped"]);
    expect(isLivePreviewStopped(rows[0]!)).toBe(true);
    expect(isLivePreviewStopped(rows[1]!)).toBe(false);
    expect(isLivePreviewRunning(rows[1]!)).toBe(false);

    const dismissedKey = managedPreviewCleanupKey(stopped[0]!)!;
    const dismissed = { [dismissedKey]: previewStoppedSignature(stopped[0]!) };
    expect(filterDismissedStoppedPreviews(rows, dismissed).map((r) => r.workspaceId)).toEqual([
      "wks_stopping",
    ]);

    // A later stop at a newer timestamp makes the row visible again.
    const newerStoppedRow: LivePreviewRowItem = {
      ...stopped[0]!,
      script: {
        ...stopped[0]!.script!,
        preview: {
          ...stopped[0]!.script!.preview!,
          stoppedAt: "2026-12-07T14:00:00.000Z",
        },
      },
    };
    expect(filterDismissedStoppedPreviews([newerStoppedRow], dismissed)).toHaveLength(1);
  });

  it("selects running previews unused for at least 24 hours while preserving recently used or undated previews", () => {
    const nowMs = Date.parse("2026-12-07T20:00:00.000Z");
    const staleDate = new Date(nowMs - LIVE_PREVIEW_STALE_MS - 60_000);
    const freshDate = new Date(nowMs - LIVE_PREVIEW_STALE_MS + 60_000);

    const staleWorkspace = {
      ...makeWorkspace({
        id: "wks_stale",
        name: "Stale",
        projectDisplayName: "Proj",
        origin: "https://lab.example.ts.net:32791",
      }),
      lastUserMessageAt: staleDate,
      createdAt: staleDate,
    } as unknown as WorkspaceDescriptor;
    const activeWorkspace = {
      ...makeWorkspace({
        id: "wks_active",
        name: "Active",
        projectDisplayName: "Proj",
        origin: "https://lab.example.ts.net:32792",
      }),
      lastUserMessageAt: staleDate,
      createdAt: staleDate,
    } as unknown as WorkspaceDescriptor;
    const openedWorkspace = {
      ...makeWorkspace({
        id: "wks_opened",
        name: "Opened",
        projectDisplayName: "Proj",
        origin: "https://lab.example.ts.net:32793",
      }),
      lastUserMessageAt: staleDate,
      createdAt: staleDate,
    } as unknown as WorkspaceDescriptor;
    const undatedWorkspace = makeWorkspace({
      id: "wks_undated",
      name: "Undated",
      projectDisplayName: "Proj",
      origin: "https://lab.example.ts.net:32794",
    });

    const entry: HostPreviewEntry = {
      serverId: "srv_1",
      workspaces: new Map([
        [staleWorkspace.id, staleWorkspace],
        [activeWorkspace.id, activeWorkspace],
        [openedWorkspace.id, openedWorkspace],
        [undatedWorkspace.id, undatedWorkspace],
      ]),
      artifactsV2: true,
      workspaceLastActivity: new Map([[activeWorkspace.id, freshDate.getTime()]]),
    };

    const rows = collectHostLivePreviews(entry, "Host", []);
    const recordedUsage = {
      "https://lab.example.ts.net:32793": freshDate.getTime(),
    };

    const openedRow = rows.find((item) => item.workspaceId === "wks_opened")!;
    expect(resolveLivePreviewLastUsedAt(openedRow, recordedUsage)).toBe(freshDate.getTime());

    const staleRunning = selectStaleRunningLivePreviews(rows, recordedUsage, nowMs);
    expect(staleRunning.map((item) => item.workspaceId)).toEqual(["wks_stale"]);
  });

  it("defaults global previews to newest created and supports alphabetical, recent, status sorting and status filtering", () => {
    const oldestWorkspace = {
      ...makeWorkspace({
        id: "wks_oldest",
        name: "Alpha Oldest",
        projectDisplayName: "Proj",
        origin: "https://lab.example.ts.net:32801",
        scriptName: "alpha",
      }),
      createdAt: new Date("2026-12-01T10:00:00.000Z"),
      lastUserMessageAt: new Date("2026-12-07T18:00:00.000Z"),
    } as unknown as WorkspaceDescriptor;
    const newestStoppedWorkspace = {
      id: "wks_newest_stopped",
      name: "Zeta Newest Stopped",
      title: "Zeta Newest Stopped",
      projectDisplayName: "Proj",
      createdAt: new Date("2026-12-07T15:00:00.000Z"),
      lastUserMessageAt: new Date("2026-12-07T15:00:00.000Z"),
      scripts: [
        {
          scriptName: "zeta",
          type: "service",
          lifecycle: "stopped",
          preview: {
            state: "stopped",
            stopReason: "stopped",
            stoppedAt: "2026-12-07T15:05:00.000Z",
            origin: "https://lab.example.ts.net:32802",
          },
        },
      ],
    } as unknown as WorkspaceDescriptor;
    const middleWorkspace = {
      ...makeWorkspace({
        id: "wks_middle",
        name: "Middle",
        projectDisplayName: "Proj",
        origin: "https://lab.example.ts.net:32803",
        scriptName: "middle",
      }),
      createdAt: new Date("2026-12-05T10:00:00.000Z"),
      lastUserMessageAt: new Date("2026-12-05T10:00:00.000Z"),
    } as unknown as WorkspaceDescriptor;

    const entry: HostPreviewEntry = {
      serverId: "srv_1",
      workspaces: new Map([
        [oldestWorkspace.id, oldestWorkspace],
        [newestStoppedWorkspace.id, newestStoppedWorkspace],
        [middleWorkspace.id, middleWorkspace],
      ]),
      artifactsV2: true,
    };

    // Default global collection puts newest created first, even if stopped.
    const defaultOrdered = collectGlobalLivePreviews(
      [entry],
      new Map([["srv_1", "Host"]]),
      new Map(),
    );
    expect(defaultOrdered.map((item) => item.title)).toEqual(["zeta", "middle", "alpha"]);

    // Alphabetical (A-Z)
    expect(sortLivePreviews(defaultOrdered, "alphabetical").map((item) => item.title)).toEqual([
      "alpha",
      "middle",
      "zeta",
    ]);

    // Recently used (alpha had latest user message)
    expect(sortLivePreviews(defaultOrdered, "recent").map((item) => item.title)).toEqual([
      "alpha",
      "zeta",
      "middle",
    ]);

    // Status (running first, then newest created within same status)
    expect(sortLivePreviews(defaultOrdered, "status").map((item) => item.title)).toEqual([
      "middle",
      "alpha",
      "zeta",
    ]);

    // Status filtering
    expect(filterLivePreviews(defaultOrdered, "running").map((item) => item.title)).toEqual([
      "middle",
      "alpha",
    ]);
    expect(filterLivePreviews(defaultOrdered, "stopped").map((item) => item.title)).toEqual([
      "zeta",
    ]);
  });

  it("includes orphaned broker reservations for archived workspaces without duplicating active ones", () => {
    const activeWorkspace = makeWorkspace({
      id: "wks_active",
      name: "Active",
      projectDisplayName: "Proj",
      origin: "https://lab.example.ts.net:32810",
    });
    const entry: HostPreviewEntry = {
      serverId: "srv_1",
      workspaces: new Map([[activeWorkspace.id, activeWorkspace]]),
      artifactsV2: true,
    };
    const rows = collectHostLivePreviews(
      entry,
      "Host",
      [],
      [
        {
          workspaceId: "wks_active",
          service: "web",
          origin: "https://lab.example.ts.net:32810",
          state: "ready",
        },
        {
          workspaceId: "wks_archived",
          service: "old-preview",
          origin: "https://lab.example.ts.net:32811",
          state: "stopped",
          stopReason: "workspace_unavailable",
          stoppedAt: "2026-12-10T10:00:00.000Z",
        },
      ],
    );
    const orphan = rows.find((item) => item.workspaceId === "wks_archived");
    expect(orphan).toMatchObject({
      isOrphaned: true,
      title: "old-preview",
      url: "https://lab.example.ts.net:32811",
    });
    expect(isLivePreviewStopped(orphan!)).toBe(true);
    expect(rows.filter((item) => item.workspaceId === "wks_active")).toHaveLength(1);
  });
});

describe("live preview row states (2026-12-24 report)", () => {
  type Preview = NonNullable<NonNullable<LivePreviewRowItem["script"]>["preview"]>;
  const now = new Date("2026-12-24T09:35:00Z");

  function row(preview: Partial<Preview>, lifecycle: "running" | "stopped" = "running") {
    const script = {
      scriptName: "web",
      type: "service",
      lifecycle,
      preview: { state: "ready", origin: "https://lab.example.ts.net:32807", ...preview },
    } as unknown as NonNullable<LivePreviewRowItem["script"]>;
    const item = {
      key: "k",
      serverId: "srv_1",
      workspaceId: "wks_1",
      script,
    } as LivePreviewRowItem;
    const state = resolveLivePreviewRowState(script, null);
    return {
      state,
      caption: livePreviewRowCaption(state, script, now),
      openable: isLivePreviewRowOpenable(state, script),
      listed: filterLivePreviews([item], "running").length === 1,
      counted: isLivePreviewAnswering(item),
    };
  }

  it.each([
    // A slow check with the link kept: up, clickable, counted, and says what is known.
    [
      "checks slow, link kept",
      row({
        state: "not_responding",
        linkCheck: "unverified",
        verifiedAt: "2026-12-24T09:23:00Z",
      }),
      {
        state: "slow",
        caption: "Slow to answer · last good check 12m ago",
        openable: true,
        listed: true,
        counted: true,
      },
    ],
    // A failed check never blocks the click, and is not counted as running.
    [
      "link withdrawn",
      row({ state: "not_responding", linkCheck: "withdrawn" }),
      {
        state: "dead",
        caption: "Link paused · checks timing out",
        openable: true,
        listed: true,
        counted: false,
      },
    ],
    [
      "not responding",
      row({ state: "not_responding" }),
      { state: "dead", caption: "Not responding", openable: true, listed: true, counted: false },
    ],
    // Restart keeps the row in the Running list instead of emptying it.
    [
      "restarting",
      row(
        {
          state: "starting",
          restart: { status: "starting", mode: "restart", at: "2026-12-24T09:34:00Z" },
        },
        "stopped",
      ),
      {
        state: "restarting",
        caption: "Restarting…",
        openable: true,
        listed: true,
        counted: false,
      },
    ],
    [
      "restart failed",
      row({
        state: "not_responding",
        restart: { status: "failed", mode: "restart", at: "2026-12-24T09:34:00Z" },
      }),
      { state: "dead", caption: "Restart failed", openable: true, listed: true, counted: false },
    ],
    // A preview stopped on purpose is shut down, not "not responding", and leaves the list.
    [
      "stopped on purpose",
      row({ state: "stopped", stopReason: "stopped" }, "stopped"),
      { state: "stopped", caption: "Shut down", openable: false, listed: false, counted: false },
    ],
  ])("%s", (_name, actual, expected) => {
    expect(actual).toEqual(expected);
  });

  it("keeps a stopped preview in the Stopped list while the owner's start is in flight", () => {
    const script = {
      scriptName: "web",
      type: "service",
      lifecycle: "stopped",
      preview: {
        state: "starting",
        restart: { status: "starting", mode: "start", at: "2026-12-24T09:34:00Z" },
      },
    } as unknown as NonNullable<LivePreviewRowItem["script"]>;
    const item = {
      key: "k",
      serverId: "srv_1",
      workspaceId: "wks_1",
      script,
    } as LivePreviewRowItem;
    expect(filterLivePreviews([item], "stopped")).toHaveLength(1);
  });
});
