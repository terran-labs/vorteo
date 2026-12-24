import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
import type { AgentProfileLaunch } from "@getpaseo/protocol/messages";

/** null is an explicit uncapped policy, never an omitted/default limit. */
export function managedWorkerLimit(profile: AgentProfile): number | null {
  return profile.uncappedWorkers === true ? null : (profile.maxWorkers ?? 2);
}

/**
 * The worker profiles a thread is held to, or undefined when it chooses freely. A thread frozen
 * with an empty list before 2026-12-23 chooses freely too. COMPAT(workerFreeChoice).
 */
export function linkedWorkers<T>(
  launch: { workers?: readonly T[] | null } | null | undefined,
): readonly T[] | undefined {
  return launch?.workers?.length ? launch.workers : undefined;
}

/** Whether the thread's frozen profile switches delegation off. Links never do. */
export function launchDelegationOff(
  launch: { profile?: { delegation?: string } | null } | null | undefined,
): boolean {
  return launch?.profile?.delegation === "off";
}

export function hasManagedWorkers(
  launch: AgentProfileLaunch | null | undefined,
): launch is AgentProfileLaunch {
  return Boolean(launch?.worker || launch?.workers?.length);
}
