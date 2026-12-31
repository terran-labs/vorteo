import type { Logger } from "pino";
import type { IdleSessionObservation, ManagedAgent } from "./agent-manager.js";

/**
 * How long a loaded agent stays idle before its provider process (a Codex app-server, a Claude
 * CLI) is released. Reads such as timeline fetches load an agent without giving it work, so
 * without a release every agent a client ever opened would keep a process until the next restart.
 */
export const DEFAULT_IDLE_SESSION_RELEASE_MS = 30 * 60_000;
const DEFAULT_IDLE_SESSION_CHECK_MS = 60_000;
// Give a newly opened transcript time to settle. Beyond this grace period,
// keep at most another closed-cache worth of recoverable idle history warm.
const IDLE_TIMELINE_GRACE_MS = 5 * 60_000;
const IDLE_TIMELINE_ROWS = 100_000;

export type IdleCandidate = Pick<ManagedAgent, "id" | "lifecycle" | "updatedAt" | "session">;

export interface IdleSessionReleaseManager {
  listAgents(): IdleCandidate[];
  releasableTimelineRows(agentId: string): number;
  releaseIdleSession(agentId: string, expected: IdleSessionObservation): Promise<boolean>;
}

export interface IdleSessionReleaseOptions {
  manager: IdleSessionReleaseManager;
  logger: Logger;
  idleMs?: number;
  intervalMs?: number;
  now?: () => number;
}

export interface IdleSessionRelease {
  /** One pass: the ids whose sessions were released. */
  runOnce(): Promise<string[]>;
  stop(): void;
}

interface IdleObservation {
  since: number;
  updatedAt: number;
  session: unknown;
}

interface ReleaseCandidate {
  id: string;
  expected: IdleSessionObservation;
  idleFor: number;
  rows: number;
}

/**
 * Releases the provider sessions of agents that have stayed idle and unchanged for idleMs. The
 * idle period starts at the later of the agent's last update and the first pass that saw it
 * idle, so an agent resumed only to be read counts from when it was loaded, not from its last
 * turn weeks ago. The manager makes the final decision and keeps anything a live session serves.
 */
export function startIdleSessionRelease(options: IdleSessionReleaseOptions): IdleSessionRelease {
  const idleMs = options.idleMs ?? DEFAULT_IDLE_SESSION_RELEASE_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_IDLE_SESSION_CHECK_MS;
  const now = options.now ?? Date.now;
  const observations = new Map<string, IdleObservation>();
  let running: Promise<string[]> | null = null;

  function dueAgents(at: number): ReleaseCandidate[] {
    const due: ReleaseCandidate[] = [];
    const loaded = new Set<string>();
    for (const agent of options.manager.listAgents()) {
      loaded.add(agent.id);
      const updatedAt = agent.updatedAt.getTime();
      const seen = observations.get(agent.id);
      if (agent.lifecycle !== "idle") {
        observations.delete(agent.id);
      } else if (!seen || seen.updatedAt !== updatedAt || seen.session !== agent.session) {
        observations.set(agent.id, { since: at, updatedAt, session: agent.session });
      } else {
        const idleFor = at - Math.max(seen.since, updatedAt);
        if (idleFor < Math.min(idleMs, IDLE_TIMELINE_GRACE_MS)) continue;
        const rows = options.manager.releasableTimelineRows(agent.id);
        if (!rows && idleFor < idleMs) continue;
        // The manager refuses if the agent changed after this sample, for example while an
        // earlier release in the same pass was still closing.
        due.push({ id: agent.id, expected: { updatedAt, session: agent.session }, idleFor, rows });
      }
    }
    for (const id of observations.keys()) if (!loaded.has(id)) observations.delete(id);
    return due.sort((a, b) => b.idleFor - a.idleFor);
  }

  async function runOnce(): Promise<string[]> {
    const released: string[] = [];
    const earlyReleases: { agentId: string; rows: number }[] = [];
    const candidates = dueAgents(now());
    let retained = candidates.reduce((sum, candidate) => sum + candidate.rows, 0);
    for (const { id: agentId, expected, idleFor, rows } of candidates) {
      if (idleFor < idleMs && retained <= IDLE_TIMELINE_ROWS) break;
      try {
        if (!(await options.manager.releaseIdleSession(agentId, expected))) continue;
        retained -= rows;
        observations.delete(agentId);
        released.push(agentId);
        if (idleFor < idleMs) earlyReleases.push({ agentId, rows });
      } catch (error) {
        options.logger.warn({ err: error, agentId }, "Could not release an idle agent session");
      }
    }
    if (released.length)
      options.logger.info(
        { count: released.length, agentIds: released, earlyReleases },
        "Released idle agent sessions; they reopen on demand",
      );
    return released;
  }

  const timer =
    intervalMs > 0
      ? setInterval(() => {
          if (running) return;
          running = runOnce()
            .catch((error: unknown) => {
              options.logger.warn({ err: error }, "Idle agent session release failed");
              return [];
            })
            .finally(() => {
              running = null;
            });
        }, intervalMs)
      : null;
  timer?.unref();

  return {
    runOnce,
    stop() {
      if (timer) clearInterval(timer);
    },
  };
}
