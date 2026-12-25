/**
 * What choosing a profile does. Drafts take the profile directly; legacy hosts can
 * only reconfigure the running provider. Launch-capable hosts start a successor task,
 * unless they can switch the thread's account in place. Choosing the profile a thread
 * already runs only refreshes its saved model and reasoning.
 */
export type AgentProfileApplyAction = "draft" | "model" | "config" | "successor" | "switch";

export function agentProfileApplyAction(input: {
  target: "draft" | "agent";
  supportsLaunch: boolean;
  supportsSwitch: boolean;
  /** The thread already runs this profile on this account. */
  alreadyRunning?: boolean;
  /** Take the profile's saved permissions too, which a running thread keeps from its launch. */
  recreate?: boolean;
}): AgentProfileApplyAction {
  if (input.target === "draft") return "draft";
  if (input.alreadyRunning && !input.recreate) return "model";
  if (!input.supportsLaunch) return "config";
  return input.supportsSwitch ? "switch" : "successor";
}
