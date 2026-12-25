/// <reference types="expo/types/metro-require" />
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { DaemonServerInfo } from "@/stores/session-store";
import type { Keeper } from "./model/flow-store";

/**
 * Whether this checkout shows the flow screens before its Host advertises graph runs. The
 * gitignored `graph-flows.local.json` beside this file, holding `{ "enabled": true }`, switches
 * them on. Builds and tests never have it; see `utils/live-revision.ts` for the pattern.
 */
function switchedOnHere(): boolean {
  try {
    if (typeof require !== "function" || typeof require.context !== "function") return false;
    const context = require.context("./", false, /^\.\/graph-flows\.local\.json$/);
    const [key] = context.keys();
    const record: unknown = key ? context(key) : null;
    return (
      typeof record === "object" &&
      record !== null &&
      "enabled" in record &&
      record.enabled === true
    );
  } catch {
    return false;
  }
}

export type GraphFlowsAvailability = "available" | "unavailable" | "unknown";

function infoOf(serverId: string | null | undefined) {
  return (state: { sessions: Record<string, { serverInfo: DaemonServerInfo | null }> }) =>
    state.sessions[serverId?.trim() ?? ""]?.serverInfo ?? null;
}

/** Unknown until the Host has said what it supports. */
export function useGraphFlowsAvailability(
  serverId: string | null | undefined,
): GraphFlowsAvailability {
  const advertised = useSessionStore((state): GraphFlowsAvailability => {
    const info = infoOf(serverId)(state);
    if (!info) return "unknown";
    return info.features?.graphRuns === true ? "available" : "unavailable";
  });
  return advertised === "unavailable" && switchedOnHere() ? "available" : advertised;
}

/** Links to the flow screens and the task board show only when this is true. */
export function useGraphFlowsAvailable(serverId: string | null | undefined): boolean {
  return useGraphFlowsAvailability(serverId) === "available";
}

/**
 * Who keeps the saved flows of a Host: the Host itself, or this device for one that cannot. Null
 * until the Host has said so. What it said last holds while it is disconnected.
 */
export function useFlowKeeper(serverId: string): Keeper | null {
  return useSessionStore((state) => {
    const info = infoOf(serverId)(state);
    // COMPAT(savedGraphs): added 2026-12-24; retain gate through 2027-06-24.
    if (!info) return null;
    return info.features?.savedGraphs === true ? "host" : "device";
  });
}

/** Whether a Host lets this app see and choose which Factory projects practice with a flow. */
export function useGraphPracticeOffered(serverId: string): boolean {
  // COMPAT(graphPractice): added 2026-12-25. Stays for the same reason as the gate of graph runs.
  return useSessionStore((state) => infoOf(serverId)(state)?.features?.graphPractice === true);
}

/** The Host whose flows the app's navigation opens, or null while none runs graphs. */
export function useGraphFlowsServerId(): string | null {
  const hosts = useHosts();
  const advertised = useSessionStore(
    (state) =>
      hosts.find(({ serverId }) => infoOf(serverId)(state)?.features?.graphRuns === true)
        ?.serverId ?? null,
  );
  return advertised ?? (switchedOnHere() ? (hosts[0]?.serverId ?? null) : null);
}
