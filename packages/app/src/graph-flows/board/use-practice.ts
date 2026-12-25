import { useCallback, useEffect, useMemo } from "react";
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { GraphPracticeProject } from "@getpaseo/protocol/graph-practice";
import { refetchAfterPush } from "@/data/push-router";
import { useFetchQuery } from "@/data/query";
import { i18n } from "@/i18n/i18next";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { clientOf } from "../use-flows";
import { standsAsAsked, type PracticeChoice } from "./practice-model";

/** Every step of an issue is a change, and Factory's look at a project finds several at once. */
const GATHER_MS = 500;
const NO_PROJECTS: readonly GraphPracticeProject[] = [];

function practiceKey(serverId: string, ...graphId: string[]) {
  return ["graph-practice", serverId, ...graphId] as const;
}

/** The Host's answer was no, so asking again changes nothing. */
class PracticeRefusedError extends Error {
  override readonly name = "PracticeRefusedError";
}

/** Throws unless the Host did as asked. */
function checkAnswer({ code, error }: { code: string | null; error: string | null }): void {
  if (code === null && error === null) return;
  if (code === "changed") {
    throw new PracticeRefusedError(i18n.t("flowBoard.practice.changedMeanwhile"));
  }
  const reason = error || i18n.t("graphRuns.stop.noReason");
  throw code === "failed" ? new Error(reason) : new PracticeRefusedError(reason);
}

/** Asks again for every report of a Host once it says that one changed. */
function followPractice(serverId: string, queryClient: QueryClient): () => void {
  let gathering: ReturnType<typeof setTimeout> | null = null;
  const refetch = () => refetchAfterPush(queryClient, practiceKey(serverId));
  const observation = clientOf(serverId).observeEvents(["graph.practice.changed"]);
  const stopFollowing = observation.subscribe({
    // Also after a reconnect: what changed meanwhile was not pushed.
    snapshot: refetch,
    update: () => {
      gathering ??= setTimeout(() => {
        gathering = null;
        refetch();
      }, GATHER_MS);
    },
  });
  return () => {
    if (gathering !== null) clearTimeout(gathering);
    stopFollowing();
    void observation.release().catch(() => undefined);
  };
}

export interface PracticeRead {
  /** Every project that could practice with the flow. Null until they were read once. */
  projects: readonly GraphPracticeProject[] | null;
  /** The Host can be asked now. */
  connected: boolean;
  message: string | null;
  retry: () => void;
}

/** Which projects practice with a flow, kept as the Host says it is while the page is in front. */
export function usePractice(serverId: string, graphId: string, active: boolean): PracticeRead {
  const queryClient = useQueryClient();
  const connected = useHostRuntimeIsConnected(serverId);
  const follows = active && connected;
  useEffect(
    () => (follows ? followPractice(serverId, queryClient) : undefined),
    [follows, queryClient, serverId],
  );
  const { data, error, refetch } = useFetchQuery({
    queryKey: practiceKey(serverId, graphId),
    enabled: follows,
    dataShape: "value",
    staleTimeMs: 0,
    retry: (failures, reason) => !(reason instanceof PracticeRefusedError) && failures < 3,
    queryFn: async () => {
      const answer = await clientOf(serverId).getGraphPractice(graphId);
      checkAnswer(answer);
      return answer.projects;
    },
  });
  const retry = useCallback(() => void refetch(), [refetch]);
  // Who is refused is shown nothing, not even what was read before.
  const projects = error instanceof PracticeRefusedError ? NO_PROJECTS : (data ?? null);
  const message = error?.message ?? null;
  return useMemo(
    () => ({ projects, connected, message, retry }),
    [connected, message, projects, retry],
  );
}

/** Turns practice mode on or off for one project. The Host has the last word on both. */
export function useSetPractice(serverId: string, projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (choice: PracticeChoice) => {
      const answer = await clientOf(serverId).setGraphPractice(projectId, choice);
      const { project } = answer;
      // A Host that refuses may say as well how the project stands now.
      if (project) {
        queryClient.setQueryData<GraphPracticeProject[]>(
          practiceKey(serverId, choice.graphId),
          (before) =>
            before?.map((each) => (each.projectId === project.projectId ? project : each)),
        );
      }
      if (answer.code === "changed" && project && standsAsAsked(project, choice)) return;
      checkAnswer(answer);
    },
    // After a refusal too: the page may have been older than what the Host has.
    onSettled: () => refetchAfterPush(queryClient, practiceKey(serverId)),
  });
}
