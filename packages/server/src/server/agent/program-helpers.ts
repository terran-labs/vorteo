import type { AgentSessionConfig } from "./agent-sdk-types.js";
import { launchDelegationOff } from "./worker-limit.js";

/**
 * A program's own helper agents (Claude Code's Agent tool, Codex sub-agents, OpenCode's task
 * tool) run inside the parent thread, where Vorteo cannot stop, cap or cost them. A profile with
 * delegation off (its own setting, never an empty list of worker links) refuses Vorteo launches,
 * so each provider switches its own helpers off for that thread too.
 */
export function delegationDisabled(config: Pick<AgentSessionConfig, "profileLaunch">): boolean {
  return launchDelegationOff(config.profileLaunch);
}

/** Claude Code's helper tools: Agent, its older name Task, and Workflow, which launches agents. */
const CLAUDE_HELPER_TOOLS = ["Agent", "Task", "Workflow"] as const;

/** The tools Claude must not offer this thread on account of its delegation setting. */
export function claudeHelperDenials(config: Pick<AgentSessionConfig, "profileLaunch">): string[] {
  return delegationDisabled(config) ? [...CLAUDE_HELPER_TOOLS] : [];
}

/** Codex features that give a thread its own sub-agents. */
export const CODEX_HELPER_FEATURES = ["multi_agent", "multi_agent_v2"] as const;

/** Start-up arguments that switch Codex's own sub-agents off. */
export function codexHelperArgs(options: { helpersDisabled?: boolean } | undefined): string[] {
  if (!options?.helpersDisabled) return [];
  return CODEX_HELPER_FEATURES.flatMap((feature) => ["--disable", feature]);
}

/** OpenCode's permission name for its helper agents. */
export const OPENCODE_HELPER_PERMISSION = "task";
