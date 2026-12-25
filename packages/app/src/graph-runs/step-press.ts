import { useMemo } from "react";
import type { GraphRunDetail, GraphRunNode } from "@getpaseo/protocol/graph-runs";
import { useAgentProfiles } from "@/agent-profiles";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { openRunQuestion } from "./open-question";
import type { NamedProfile } from "./words";

/** What a step needs from around it to say who does it and to open what is behind it. */
export interface RunPlace {
  serverId: string;
  /** The thread the run asks its questions in. */
  askedIn: string | undefined;
  /** The Host's profiles, which a step names by id. */
  profiles: readonly NamedProfile[];
}

const NO_PROFILES: readonly NamedProfile[] = [];

export function useRunPlace(serverId: string, run: GraphRunDetail): RunPlace {
  const profiles = useAgentProfiles(serverId).profiles ?? NO_PROFILES;
  return useMemo(
    () => ({ serverId, askedIn: run.startedByAgentId, profiles }),
    [profiles, run.startedByAgentId, serverId],
  );
}

export type StepPress =
  | { kind: "question" }
  | { kind: "thread"; threadId: string }
  | { kind: "text" };

/** What a press on a step opens: what waits for the owner comes first, then its thread. */
export function stepPress(node: GraphRunNode, place: RunPlace): StepPress | null {
  if (node.needsInput && place.askedIn) return { kind: "question" };
  if (node.threadId) return { kind: "thread", threadId: node.threadId };
  return node.resultText ? { kind: "text" } : null;
}

/** Opens the question or the thread of a step. False when its press shows its text instead. */
export function openStep(node: GraphRunNode, place: RunPlace): boolean {
  const press = stepPress(node, place);
  const { askedIn, serverId } = place;
  if (press?.kind === "question" && askedIn) {
    openRunQuestion({ serverId, agentId: askedIn, questionId: node.questionId });
    return true;
  }
  if (press?.kind !== "thread") return false;
  navigateToAgent({ serverId, agentId: press.threadId });
  return true;
}
