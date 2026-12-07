import { StatusKey } from "@/components/sidebar/status-key";
import type { SubagentRow } from "./select";
import { subagentRowState } from "./track-presentation";

/** The key to the status marks, under a worker's details. A provider's own sub-agent has none. */
export function SubagentRowStatusKey({ row }: { row: SubagentRow }) {
  const state = subagentRowState(row);
  return state ? <StatusKey current={state} /> : null;
}
