import type { Agent } from "@/stores/session-store";

/**
 * When a thread entered the state it is listed in, which is what orders it within that state.
 *
 * The daemon does not send that time, and `updatedAt` moves with every line a working thread
 * writes, so a list ordered by it reshuffles its working threads every few seconds. The app keeps
 * the time itself: it is set when a thread is first seen and again only when its state changes.
 * Output, a new title or a token count inside one state moves nothing.
 *
 * No clock is read, so the same agents give the same order:
 * - First seen while working: the owner's last message, else its creation. Both hold still for the
 *   whole turn, so a reload lists the working threads as it did before.
 * - First seen in any other state: the attention time, else `updatedAt`, which rests once the
 *   thread does.
 * - On a change of state: the same times read at that moment, when `updatedAt` is the change.
 *
 * A thread that leaves a state and is back within `FLAP_MS` (idle for a moment between two turns)
 * takes its old time again, so it returns to the place it left instead of the top of its state.
 */
export const FLAP_MS = 15_000;

type StateTimes = Pick<
  Agent,
  "createdAt" | "updatedAt" | "lastUserMessageAt" | "attentionTimestamp"
>;

interface Entry {
  state: string;
  enteredAt: Date;
  /** The state it was in before, when it entered that one and when it left. */
  left: { state: string; enteredAt: Date; atMs: number } | null;
}

export interface ThreadStateEntryTracker {
  /** When the thread entered `state`. Call it once per look at the thread. */
  enteredAt(agentId: string, state: string, agent: StateTimes): Date;
}

function restingTime(agent: StateTimes): Date {
  return agent.attentionTimestamp ?? agent.updatedAt;
}

function firstSeenTime(state: string, agent: StateTimes): Date {
  if (state !== "running") return restingTime(agent);
  return agent.lastUserMessageAt ?? agent.createdAt ?? agent.updatedAt;
}

/**
 * One tracker per list of states: two lists that name a thread's state differently would each read
 * the other's word as a change.
 */
export function createThreadStateEntryTracker(): ThreadStateEntryTracker {
  const entries = new Map<string, Entry>();
  return {
    enteredAt(agentId, state, agent) {
      const known = entries.get(agentId);
      if (!known) {
        const enteredAt = firstSeenTime(state, agent);
        entries.set(agentId, { state, enteredAt, left: null });
        return enteredAt;
      }
      if (known.state === state) return known.enteredAt;
      const changedAt = state === "running" ? agent.updatedAt : restingTime(agent);
      const back =
        known.left?.state === state && changedAt.getTime() - known.left.atMs <= FLAP_MS
          ? known.left.enteredAt
          : null;
      const enteredAt = back ?? changedAt;
      entries.set(agentId, {
        state,
        enteredAt,
        left: { state: known.state, enteredAt: known.enteredAt, atMs: changedAt.getTime() },
      });
      return enteredAt;
    },
  };
}
