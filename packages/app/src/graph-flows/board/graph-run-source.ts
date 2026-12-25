import type { FlowTaskList } from "./tasks";

const NONE: FlowTaskList = {
  status: "ready",
  tasks: [],
  waitingKnown: true,
  message: null,
  updatedAt: null,
  retry: () => undefined,
};

/** Tasks of a flow that the graph engine runs. Empty until the Host can list graph runs. */
export function useGraphRunTasks(_flowId: string): FlowTaskList {
  return NONE;
}
