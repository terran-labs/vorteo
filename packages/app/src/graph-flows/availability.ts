/// <reference types="expo/types/metro-require" />
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { DaemonServerInfo } from "@/stores/session-store";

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

/** The protocol's feature type gains `graphRuns` with the daemon that advertises it. */
function advertisesGraphRuns(info: DaemonServerInfo): boolean {
  const features: object = info.features ?? {};
  return "graphRuns" in features && features.graphRuns === true;
}

export type GraphFlowsAvailability = "available" | "unavailable" | "unknown";

/** Unknown until the Host has said what it supports. */
export function useGraphFlowsAvailability(
  serverId: string | null | undefined,
): GraphFlowsAvailability {
  const advertised = useSessionStore((state): GraphFlowsAvailability => {
    const info = state.sessions[serverId?.trim() ?? ""]?.serverInfo;
    if (!info) return "unknown";
    return advertisesGraphRuns(info) ? "available" : "unavailable";
  });
  return switchedOnHere() ? "available" : advertised;
}

/** Links to the flow screens and the task board show only when this is true. */
export function useGraphFlowsAvailable(serverId: string | null | undefined): boolean {
  return useGraphFlowsAvailability(serverId) === "available";
}

/** The Host whose flows the app's navigation opens, or null while none runs graphs. */
export function useGraphFlowsServerId(): string | null {
  const hosts = useHosts();
  const advertised = useSessionStore((state) => {
    const host = hosts.find(({ serverId }) => {
      const info = state.sessions[serverId]?.serverInfo;
      return info ? advertisesGraphRuns(info) : false;
    });
    return host?.serverId ?? null;
  });
  return advertised ?? (switchedOnHere() ? (hosts[0]?.serverId ?? null) : null);
}
