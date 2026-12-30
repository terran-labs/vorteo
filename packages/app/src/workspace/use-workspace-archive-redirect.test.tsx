/** @vitest-environment jsdom */
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { useWorkspaceArchiveRedirect } from "@/workspace/use-workspace-archive-redirect";

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }));
const router = { replace };
vi.mock("expo-router", () => ({ useRouter: () => router }));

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

type Input = Parameters<typeof useWorkspaceArchiveRedirect>[0];

const LIVE: Input = {
  serverId: "host",
  workspaceId: WORKSPACE.id,
  workspace: WORKSPACE,
  isRouteFocused: true,
  isConnected: true,
  hasHydratedWorkspaces: true,
};

function open(initial: Partial<Input>) {
  const view = renderHook((input: Input) => useWorkspaceArchiveRedirect(input), {
    initialProps: { ...LIVE, ...initial },
  });
  return (next: Partial<Input>) => view.rerender({ ...LIVE, ...next });
}

describe("useWorkspaceArchiveRedirect", () => {
  beforeEach(() => replace.mockReset());
  afterEach(cleanup);

  it("leaves a thread that is archived while it is open", () => {
    const update = open({});
    update({ workspace: null });
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it("leaves a thread archived elsewhere while this device was offline", () => {
    const update = open({});
    update({ isConnected: false });
    update({ isConnected: false, hasHydratedWorkspaces: false });
    update({ workspace: null });
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it("stays put when only a saved copy still listed the archived thread", () => {
    const update = open({ isConnected: false, hasHydratedWorkspaces: false });
    update({ hasHydratedWorkspaces: false });
    update({ workspace: null });
    expect(replace).not.toHaveBeenCalled();
  });
});
