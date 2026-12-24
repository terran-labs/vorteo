import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useMemo } from "react";
import type { FactoryScopeEntry } from "@/screens/factory/all-factories-model";
import { useAllFactories } from "@/screens/factory/overview-sources";
import { SAMPLE_PROJECT } from "./routes";

export interface BoardProject {
  /** Null while this Host's Factories are still being read. */
  chosen: { kind: "sample" } | { kind: "project"; projectId: string } | null;
  /** This Host's Factory projects. */
  projects: FactoryScopeEntry[];
  choose: (project: string) => void;
}

/** A Factory that is running and, as far as the app has read, has issues. */
function hasWork(entry: FactoryScopeEntry): boolean {
  return entry.status === "on" && !entry.drain && entry.issues?.length !== 0;
}

/**
 * Whose tasks the Factory flow shows. The route names the project, so a choice can be linked and
 * the sections of one page agree. Without one it is the first working Factory, or the sample.
 */
export function useBoardProject(serverId: string, active: boolean): BoardProject {
  const router = useRouter();
  const { project } = useLocalSearchParams<{ project?: string }>();
  const { entries, loading } = useAllFactories(active);
  const projects = useMemo(
    () => entries.filter((entry) => entry.serverId === serverId),
    [entries, serverId],
  );
  const choose = useCallback((next: string) => router.setParams({ project: next }), [router]);
  const working = projects.find(hasWork)?.projectId ?? null;
  const chosen = useMemo<BoardProject["chosen"]>(() => {
    if (project === SAMPLE_PROJECT) return { kind: "sample" };
    const projectId = project ?? working;
    if (projectId) return { kind: "project", projectId };
    return loading ? null : { kind: "sample" };
  }, [loading, project, working]);
  return { chosen, projects, choose };
}
