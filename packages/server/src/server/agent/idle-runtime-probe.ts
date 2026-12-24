import { providerAllowsStop } from "../session-host/host.js";

/** Why an idle release kept a thread's provider session loaded. */
export type IdleKeepReason =
  | "running-background-work"
  | "running-provider-child"
  | "provider-settling"
  | "provider-not-safe"
  | "stop-check-failed"
  | "stop-check-timed-out"
  | "stop-check-in-flight"
  | "stop-check-busy";

export const IDLE_RUNTIME_PROBE_TIMEOUT_MS = 10_000;
const IDLE_RUNTIME_PROBE_LIMIT = 4;

interface ProbedSession {
  canStopRuntime?(): Promise<boolean>;
  isProviderSettling?(): boolean;
}

type ProbeOutcome = "pending" | "answered" | "failed";

/**
 * Asks providers, under the session host's stop policy, whether stopping an idle runtime would
 * lose work. The timeout cannot cancel a provider's check, so a check holds its slot and its
 * runtime until it answers: unanswered checks never exceed the limit, and a full limit keeps the
 * thread for this pass instead of waiting.
 */
export class IdleRuntimeProbe {
  private running = 0;
  private readonly probing = new WeakSet<ProbedSession>();

  /** Null when the provider allows the stop or has no check to ask. */
  async keepReason(session: ProbedSession, timeoutMs: number): Promise<IdleKeepReason | null> {
    let check: (() => Promise<boolean>) | undefined;
    try {
      check = session.canStopRuntime;
      if (!check) return null;
      if (session.isProviderSettling?.()) return "provider-settling";
    } catch {
      return "stop-check-failed";
    }
    if (this.probing.has(session)) return "stop-check-in-flight";
    if (this.running >= IDLE_RUNTIME_PROBE_LIMIT) return "stop-check-busy";
    this.probing.add(session);
    this.running += 1;
    const state: { outcome: ProbeOutcome } = { outcome: "pending" };
    const answer = startCheck(check, session);
    void this.settle(answer, state, session);
    if (await providerAllowsStop(() => answer, timeoutMs)) return null;
    if (state.outcome === "pending") return "stop-check-timed-out";
    return state.outcome === "failed" ? "stop-check-failed" : "provider-not-safe";
  }

  private async settle(
    answer: Promise<boolean>,
    state: { outcome: ProbeOutcome },
    session: ProbedSession,
  ): Promise<void> {
    try {
      await answer;
      state.outcome = "answered";
    } catch {
      state.outcome = "failed";
    } finally {
      this.probing.delete(session);
      this.running -= 1;
    }
  }
}

function startCheck(check: () => Promise<boolean>, session: ProbedSession): Promise<boolean> {
  try {
    return Promise.resolve(check.call(session));
  } catch (error) {
    return Promise.reject(error);
  }
}
