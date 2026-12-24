/** @vitest-environment jsdom */
import React, { type ReactNode } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import type { WorkspaceArchiveLoss } from "@/workspace/archive-loss";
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
  getHostRuntimeStore().acceptWorkspaceSnapshots(SERVER_ID, [WORKSPACE]);
  return policies;
}

async function pressArchive(): Promise<void> {
  const { result } = renderHook(
    () =>
      useWorkspaceArchive({
        serverId: SERVER_ID,
        workspaceId: WORKSPACE.id,
        workspaceKind: "worktree",
        name: WORKSPACE.name,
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
});
