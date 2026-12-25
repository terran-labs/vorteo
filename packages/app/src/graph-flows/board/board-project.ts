import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useMemo } from "react";
import { useFetchQuery } from "@/data/query";
import { useFactoryPlugin } from "@/screens/factory/availability";
import {
  boundedFactoryRead,
  factoryListQueryKey,
  loadFactoryList,
} from "@/screens/factory/factory-reads";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { ProjectFactoryList } from "../../../../../plugins/factory/shared/project";
import { SAMPLE_PROJECT } from "./routes";

export type ListedFactory = ProjectFactoryList["projects"][number];

/**
 * This Host's Factory projects, from the one list the Host keeps. It is read when `wanted` and
 * never polled: it only fills the picker and decides whose tasks show first.
 */
export function useFactoryList(
  serverId: string,
  wanted: boolean,
): { projects: ListedFactory[]; loading: boolean; failed: boolean } {
  const { plugin, availability } = useFactoryPlugin(serverId);
  const invoke = plugin?.invoke;
  const connected = useHostRuntimeIsConnected(serverId);
  const { data, error } = useFetchQuery({
    dataShape: "value",
    queryKey: factoryListQueryKey(serverId),
    staleTimeMs: 30_000,
    enabled: wanted && !!invoke,
    refetchOnWindowFocus: false,
    queryFn: () => boundedFactoryRead(() => loadFactoryList(invoke!)),
  });
  const projects = useMemo(
    () => (data?.projects ?? []).filter(({ state, drain }) => state !== "off" || drain !== null),
    [data],
  );
  // A host that cannot be reached keeps trying to connect, and has nothing worth waiting for.
  const answering = !!invoke || (connected && availability === "loading");
  const loading = !data && !error && answering;
  return { projects, loading, failed: !data && !loading };
}

export interface BoardProject {
  /** Null until the Host's list says whose tasks to show first. */
  chosen: { kind: "sample" } | { kind: "project"; projectId: string } | null;
  choose: (project: string) => void;
}

/**
 * Whose tasks the Factory flow shows. The route names the project, so a choice can be linked and
 * the sections of one page agree. Without one it is the first Factory at work, or the sample.
 */
export function useBoardProject(serverId: string, active: boolean): BoardProject {
  const router = useRouter();
  const { project } = useLocalSearchParams<{ project?: string }>();
  const { projects, loading } = useFactoryList(serverId, active && !project);
  const choose = useCallback((next: string) => router.setParams({ project: next }), [router]);
  const working = projects.find(({ state, drain }) => state === "on" && !drain)?.projectId;
  const chosen = useMemo<BoardProject["chosen"]>(() => {
    if (project === SAMPLE_PROJECT) return { kind: "sample" };
    const projectId = project ?? working;
    if (projectId) return { kind: "project", projectId };
    return loading ? null : { kind: "sample" };
  }, [loading, project, working]);
  return { chosen, choose };
}
