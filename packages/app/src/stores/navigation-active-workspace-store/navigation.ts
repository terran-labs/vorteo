import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import { pickAttentionAgent } from "@/utils/agent-attention";
import {
  buildHostWorkspaceRoute,
  decodeWorkspaceIdFromPathSegment,
  parseHostWorkspaceRouteFromPathname,
} from "@/utils/host-routes";
import {
  normalizeWorkspaceOpaqueId,
  resolveWorkspaceMapKeyByIdentity,
} from "@/utils/workspace-identity";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { prepareWorkspaceTab, type PrepareWorkspaceTabDeps } from "@/utils/prepare-workspace-tab";
import type { OpenWorkspaceTabInput } from "@/stores/workspace-layout-store";
import type { WorkspaceTabPlacement } from "@/stores/workspace-layout-actions";
import type { WorkspaceTabSlot } from "@/workspace-tabs/navigation-slot";

export interface RouteSelectionInput {
  pathname: string;
  params: {
    serverId?: string | string[];
    workspaceId?: string | string[];
  };
}

export interface NavigateToWorkspaceInput {
  serverId: string;
  workspaceId: string;
  target?: WorkspaceTabTarget;
  pin?: boolean;
  placement?: WorkspaceTabPlacement;
  /** Set by "go to thread" navigation so the thread replaces the one shown before. */
  slot?: WorkspaceTabSlot;
}

export interface NavigateToWorkspaceDeps extends PrepareWorkspaceTabDeps {
  getSessionWorkspaces: (serverId: string) => Map<string, WorkspaceDescriptor> | null | undefined;
  getSessionAgents: (serverId: string) => Iterable<Agent>;
  isWorkspaceLayoutHydrated: () => boolean;
  deferOpenTab: (input: OpenWorkspaceTabInput) => null;
  rememberLastWorkspace: (selection: ActiveWorkspaceSelection) => void;
  navigateToRoute: (route: string) => void;
  revealTab: (workspaceKey: string, tabId: string | null) => void;
  revealWorkspace: () => void;
}

export interface NavigateToLastWorkspaceDeps extends NavigateToWorkspaceDeps {
  getLastWorkspaceSelection: () => ActiveWorkspaceSelection | null;
}

function getParamValue(value: string | string[] | undefined): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value)) {
    const firstValue = value[0];
    return typeof firstValue === "string" ? firstValue.trim() : "";
  }
  return "";
}

function parseWorkspaceSelectionFromRouteParams(params: {
  serverId?: string | string[];
  workspaceId?: string | string[];
}): ActiveWorkspaceSelection | null {
  const serverId = getParamValue(params.serverId);
  const workspaceValue = getParamValue(params.workspaceId);
  const workspaceId = workspaceValue ? decodeWorkspaceIdFromPathSegment(workspaceValue) : null;
  if (!serverId || !workspaceId) {
    return null;
  }
  return { serverId, workspaceId };
}

export function parseActiveWorkspaceSelection(
  input: RouteSelectionInput,
): ActiveWorkspaceSelection | null {
  const routeSelection = parseHostWorkspaceRouteFromPathname(input.pathname);
  if (routeSelection) {
    return routeSelection;
  }

  if (input.pathname !== "/" && input.pathname !== "") {
    return null;
  }

  return parseWorkspaceSelectionFromRouteParams(input.params);
}

type ResolveWorkspaceDeps = Pick<
  NavigateToWorkspaceDeps,
  "getSessionWorkspaces" | "isWorkspaceLayoutHydrated"
>;

/**
 * Where the input's tab belongs: another environment's workspace keeps its tabs in the workspace
 * that owns it. The open has to wait while the workspace or the saved layout is still loading.
 */
function resolveWorkspaceInput(
  requested: NavigateToWorkspaceInput,
  deps: ResolveWorkspaceDeps,
): {
  input: NavigateToWorkspaceInput;
  resolvedWorkspaceId: string | null;
  shouldDeferOpen: boolean;
} {
  let input = requested;
  const originalWorkspace = deps.getSessionWorkspaces(input.serverId)?.get(input.workspaceId);
  const owner = originalWorkspace?.projectMembership?.environmentOwner;
  if (owner && deps.getSessionWorkspaces(owner.serverId)?.has(owner.workspaceId)) {
    const target = input.target
      ? {
          ...input.target,
          environment: { serverId: input.serverId, workspaceId: input.workspaceId },
        }
      : undefined;
    input = { ...input, ...owner, target };
  }
  const resolvedWorkspaceId = resolveWorkspaceMapKeyByIdentity({
    workspaces: deps.getSessionWorkspaces(input.serverId),
    workspaceId: input.workspaceId,
  });
  return {
    input,
    resolvedWorkspaceId,
    shouldDeferOpen: !resolvedWorkspaceId || !deps.isWorkspaceLayoutHydrated(),
  };
}

/**
 * Opens a tab in a workspace the user is not looking at, for work that finished after they moved
 * on. The workspace shows it on their next visit; the route and the phone's panels stay put.
 */
export function openWorkspaceTabWithoutNavigating(
  requested: NavigateToWorkspaceInput & { target: WorkspaceTabTarget },
  deps: ResolveWorkspaceDeps & Pick<NavigateToWorkspaceDeps, "openTab" | "deferOpenTab">,
): void {
  const { input, shouldDeferOpen } = resolveWorkspaceInput(requested, deps);
  prepareWorkspaceTab(
    { ...input, target: input.target ?? requested.target },
    { openTab: shouldDeferOpen ? deps.deferOpenTab : deps.openTab },
  );
}

export function navigateToWorkspace(
  requested: NavigateToWorkspaceInput,
  deps: NavigateToWorkspaceDeps,
): string {
  const { input, resolvedWorkspaceId, shouldDeferOpen } = resolveWorkspaceInput(requested, deps);
  const openTab: NavigateToWorkspaceDeps["openTab"] = (request) => {
    if (shouldDeferOpen) return deps.deferOpenTab(request);
    const tabId = deps.openTab(request);
    deps.revealTab(request.workspaceKey, tabId);
    return tabId;
  };
  if (input.target) {
    prepareWorkspaceTab({ ...input, target: input.target }, { openTab });
  } else {
    const workspaceAgents = resolvedWorkspaceId
      ? Array.from(deps.getSessionAgents(input.serverId)).filter(
          (agent) => normalizeWorkspaceOpaqueId(agent.workspaceId) === resolvedWorkspaceId,
        )
      : [];
    const attentionAgentId = pickAttentionAgent(workspaceAgents);
    if (attentionAgentId && resolvedWorkspaceId) {
      openTab({
        workspaceKey: `${input.serverId}:${resolvedWorkspaceId}`,
        target: { kind: "agent", agentId: attentionAgentId },
        intent: "reveal",
        slot: "navigation",
      });
    } else {
      deps.revealWorkspace();
    }
  }

  const route = buildHostWorkspaceRoute(input.serverId, input.workspaceId);
  deps.rememberLastWorkspace({ serverId: input.serverId, workspaceId: input.workspaceId });
  deps.navigateToRoute(route);
  return route;
}

export function navigateToLastWorkspace(deps: NavigateToLastWorkspaceDeps): boolean {
  const selection = deps.getLastWorkspaceSelection();
  if (!selection) {
    return false;
  }
  navigateToWorkspace(selection, deps);
  return true;
}
