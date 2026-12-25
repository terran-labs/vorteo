/** @vitest-environment jsdom */
import React, { type ReactNode } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { parentAddressLabels, THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { treeFolderIdForSpace, type TreeFolder } from "@/folders-view/model/tree-wire";
import { waitingQuestionsWarning } from "@/open-questions/archive-questions";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import { normalizeAgentSnapshot, projectAgentSnapshot } from "@/utils/agent-snapshots";
import type { WorkspaceArchiveLoss } from "@/workspace/archive-loss";
import { readSpaceArchiveThreads } from "@/workspace/archive-threads";
import { useWorkspaceArchive } from "@/workspace/use-workspace-archive";

const SERVER_ID = "archive-loss-host";
const IGNORED_ENV: WorkspaceArchiveLoss = {
  changedFiles: [],
  changedFileCount: 0,
  ignoredFiles: [".env"],
  ignoredFileCount: 1,
  detachedCommitCount: 0,
  incomplete: false,
};
const WORKSPACE: WorkspaceDescriptor = {
  createdAt: null,
  lastUserMessageAt: null,
  id: "kitchen",
  projectId: "homes",
  projectDisplayName: "Homes",
  projectRootPath: "/repo/homes",
  workspaceDirectory: "/repo/homes/kitchen",
  projectKind: "git",
  workspaceKind: "worktree",
  name: "kitchen",
  status: "done",
  archivingAt: null,
  statusEnteredAt: null,
  diffStat: null,
  scripts: [],
};

const LOCAL_SPACE: WorkspaceDescriptor = {
  ...WORKSPACE,
  id: "garden",
  name: "garden",
  workspaceDirectory: "/repo/homes/garden",
  workspaceKind: "local_checkout",
};
const SPACE_FOLDER = treeFolderIdForSpace(SERVER_ID, LOCAL_SPACE.id);

function folder(id: string, parentId: string | null): TreeFolder {
  return { id, name: id, parentId, createdAt: "2026-12-01T00:00:00.000Z" };
}

function thread(id: string, input: Partial<Agent> = {}): Agent {
  const at = new Date("2026-12-20T10:00:00.000Z");
  const agent: Agent = {
    serverId: SERVER_ID,
    id,
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: at,
    updatedAt: at,
    lastUserMessageAt: null,
    lastActivityAt: at,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: id,
    cwd: LOCAL_SPACE.workspaceDirectory,
    workspaceId: LOCAL_SPACE.id,
    model: null,
    lastError: null,
    archivedAt: null,
    parentAgentId: null,
    labels: {},
    ...input,
  };
  return {
    ...normalizeAgentSnapshot(projectAgentSnapshot(agent), SERVER_ID),
    projectPlacement: null,
  };
}

const toast = { show: () => () => {}, copied: () => {}, error: () => {} };
function Providers({ children }: { children: ReactNode }) {
  return <ToastApiProvider api={toast}>{children}</ToastApiProvider>;
}

// A clean and pushed worktree, so only what the Host answers can open the dialog.
function connectHost(loss: WorkspaceArchiveLoss | null | "no answer") {
  const policies: unknown[] = [];
  const client = {
    inspectWorkspaceArchive: async () => {
      if (loss === "no answer") {
        throw new Error("Timed out");
      }
      return { requestId: "inspect", loss };
    },
    scheduleList: async () => ({ schedules: [], error: null, requestId: "schedules" }),
    archiveWorkspace: async (
      workspaceId: string,
      _requestId?: string,
      options?: { worktreeFiles?: string },
    ) => {
      policies.push(options?.worktreeFiles);
      return { requestId: "archive", workspaceId, archivedAt: null, error: null };
    },
  } as unknown as DaemonClient;
  seedSessionHosts([SERVER_ID]);
  Object.assign(getHostRuntimeStore().getSnapshot(SERVER_ID) ?? {}, { client });
  const sessions = useSessionStore.getState();
  sessions.initializeSession(SERVER_ID, client);
  sessions.updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: null,
    version: null,
    features: { archiveLossCheck: true },
  });
  getHostRuntimeStore().acceptWorkspaceSnapshots(SERVER_ID, [WORKSPACE, LOCAL_SPACE]);
  sessions.setHasHydratedAgents(SERVER_ID, true);
  return policies;
}

function seedThreads(threads: readonly Agent[]): void {
  useSessionStore
    .getState()
    .setAgents(SERVER_ID, new Map(threads.map((agent) => [agent.id, agent])));
}

async function pressArchive(workspace: WorkspaceDescriptor = WORKSPACE): Promise<void> {
  const { result } = renderHook(
    () =>
      useWorkspaceArchive({
        serverId: SERVER_ID,
        workspaceId: workspace.id,
        workspaceKind: workspace.workspaceKind,
        name: workspace.name,
        isDirty: false,
        aheadOfOrigin: 0,
        onArchiveStarted: () => {},
      }),
    { wrapper: Providers },
  );
  await act(async () => {
    // A second press while the Host is being asked must not archive or ask again.
    result.current.archive();
    result.current.archive();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

describe("useWorkspaceArchive", () => {
  let questions: string[] = [];
  let answer = true;

  beforeEach(() => {
    questions = [];
    vi.stubGlobal("confirm", (message: string) => {
      questions.push(message);
      return answer;
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    seedSessionHosts([]);
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    useSidebarFolderStore.setState({ treeFolders: {} });
  });

  it("names the ignored file once and deletes it only after a yes", async () => {
    answer = true;
    const policies = connectHost(IGNORED_ENV);
    await pressArchive();
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain(".env");
    expect(policies).toEqual(["discard"]);
  });

  it("archives nothing after a no", async () => {
    answer = false;
    const policies = connectHost(IGNORED_ENV);
    await pressArchive();
    expect(questions).toHaveLength(1);
    expect(policies).toEqual([]);
  });

  it("asks when the Host does not answer, and leaves lost files to the Host's own check", async () => {
    answer = true;
    const policies = connectHost("no answer");
    await pressArchive();
    expect(questions).toHaveLength(1);
    expect(policies).toEqual([undefined]);
  });

  it("does not ask when nothing would be lost, and allows no deletion of lost files", async () => {
    const policies = connectHost(null);
    await pressArchive();
    expect(questions).toEqual([]);
    expect(policies).toEqual([undefined]);
  });

  it("names the threads of a Space that is no worktree, and archives nothing after a no", async () => {
    answer = false;
    const policies = connectHost(null);
    const fence = { serverId: SERVER_ID, agentId: "fence" };
    useSidebarFolderStore.setState({
      treeFolders: {
        [SPACE_FOLDER]: folder(SPACE_FOLDER, null),
        beds: folder("beds", SPACE_FOLDER),
        plants: folder("plants", null),
      },
    });
    seedThreads([
      thread("fence", { status: "error" }),
      thread("fence-helper", { labels: parentAddressLabels(fence), status: "running" }),
      thread("soil", { labels: { [THREAD_FOLDER_ID_LABEL]: "beds" } }),
      thread("roses", { labels: { [THREAD_FOLDER_ID_LABEL]: "plants" }, status: "running" }),
      // Its own label says home, and the sidebar draws it under the thread that started it.
      thread("roses-helper", {
        labels: parentAddressLabels({ serverId: SERVER_ID, agentId: "roses" }),
      }),
      thread("lawn", { labels: { [THREAD_FOLDER_ID_LABEL]: "" } }),
      thread("done", { archivedAt: new Date("2026-12-20T11:00:00.000Z") }),
      thread("tiles", { workspaceId: WORKSPACE.id }),
    ]);
    await pressArchive(LOCAL_SPACE);
    expect(questions).toHaveLength(1);
    const goes = readSpaceArchiveThreads({ serverId: SERVER_ID, workspaceId: LOCAL_SPACE.id });
    expect(goes).toEqual({ count: 6, elsewhere: 3, running: 2 });
    expect(policies).toEqual([]);
  });

  it("counts only what goes: a linked environment leaves the Space it is linked to", async () => {
    answer = false;
    connectHost(null);
    const linked: WorkspaceDescriptor = {
      ...LOCAL_SPACE,
      id: "shed",
      projectMembership: {
        key: "homes",
        name: "Homes",
        environmentOwner: { serverId: SERVER_ID, workspaceId: LOCAL_SPACE.id },
      },
    };
    getHostRuntimeStore().acceptWorkspaceSnapshots(SERVER_ID, [linked]);
    seedThreads([thread("fence", { workspaceId: linked.id }), thread("tiles"), thread("sink")]);
    await pressArchive(linked);
    await pressArchive(LOCAL_SPACE);
    expect(questions).toHaveLength(2);
    const counts = [linked, LOCAL_SPACE].map(({ id }) =>
      readSpaceArchiveThreads({ serverId: SERVER_ID, workspaceId: id }),
    );
    expect(counts).toMatchObject([{ count: 1 }, { count: 3 }]);
  });

  it("names the threads and the questions that wait in one question", async () => {
    answer = false;
    const policies = connectHost(null);
    const sessions = useSessionStore.getState();
    sessions.updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: null,
      version: null,
      features: { archiveLossCheck: true, agentQuestions: true },
    });
    const at = "2026-12-20T10:00:00.000Z";
    const asked = { id: "q1", text: "Which fence?", status: "open", askedAt: at } as const;
    const waiting = { ...thread("fence"), questions: [asked] } as unknown as Agent;
    seedThreads([waiting, thread("soil")]);
    await pressArchive(LOCAL_SPACE);
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain(waitingQuestionsWarning(1));
    expect(questions[0]!.replace(waitingQuestionsWarning(1)!, "").trim()).not.toBe("");
    expect(policies).toEqual([]);
  });

  it("asks while the Host has not sent its threads yet", async () => {
    answer = false;
    const policies = connectHost(null);
    useSessionStore.getState().setHasHydratedAgents(SERVER_ID, false);
    await pressArchive(LOCAL_SPACE);
    expect(questions).toHaveLength(1);
    expect(policies).toEqual([]);
  });

  it("archives an empty Space that is no worktree without asking", async () => {
    const policies = connectHost(null);
    await pressArchive(LOCAL_SPACE);
    expect(questions).toEqual([]);
    expect(policies).toEqual([undefined]);
  });
});
