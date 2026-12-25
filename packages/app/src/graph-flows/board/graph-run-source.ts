import { useMemo } from "react";
import {
  useGraphRunDetails,
  useGraphRunsOfHost,
  type GraphRunRead,
} from "@/graph-runs/use-graph-runs";
import { hasSteps, runsOfFlow, runTasks } from "./run-tasks";
import type { FlowTaskList } from "./tasks";

const TASK_STATUS = {
  loading: "loading",
  ready: "ready",
  failed: "failed",
  offline: "failed",
  unavailable: "failed",
} as const satisfies Record<GraphRunRead, FlowTaskList["status"]>;

/** A flow's runs on its Host, as tasks. It only reads. */
export function useGraphRunTasks(input: { serverId: string; flowId: string; active: boolean }): {
  list: FlowTaskList;
  read: GraphRunRead;
} {
  const { serverId, flowId, active } = input;
  const { status: read, runs, truncated, message, retry } = useGraphRunsOfHost(serverId, active);
  const { open, ended } = useMemo(() => runsOfFlow(runs, flowId), [flowId, runs]);
  const runIds = useMemo(() => open.filter(hasSteps).map(({ runId }) => runId), [open]);
  const answers = useGraphRunDetails(serverId, runIds, active);
  const list = useMemo<FlowTaskList>(() => {
    const details = new Map(runIds.map((runId, index) => [runId, answers[index]]));
    const { tasks, reading, moreFinished } = runTasks({ open, ended, details, truncated });
    return {
      status: read === "ready" && reading ? "loading" : TASK_STATUS[read],
      tasks,
      waitingKnown: true,
      moreFinished,
      message,
      updatedAt: null,
      retry,
    };
  }, [answers, ended, message, open, read, retry, runIds, truncated]);
  return { list, read };
}
