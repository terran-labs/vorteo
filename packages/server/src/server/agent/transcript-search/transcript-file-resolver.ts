import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { claudeConfigDir } from "../providers/claude/project-dir.js";
import { CLAUDE_PROVIDER_FAMILY, resolveClaudeTranscriptFile } from "./claude-transcript-source.js";
import type { TranscriptFile, TranscriptFileResolver } from "./transcript-text-index.js";

export interface TranscriptFileResolverOptions {
  /** Root of a provider's `extends` chain, such as "claude" for a `claude-account-*` account. */
  providerFamily(provider: AgentProvider): AgentProvider | null;
  /** The environment that provider's sessions launch with, which names the account's own home. */
  providerConfiguredEnv(provider: AgentProvider): Record<string, string>;
}

/**
 * Picks the transcript reader for a session's provider family, in that provider's own home.
 *
 * Each connected account launches with its own `CLAUDE_CONFIG_DIR`, so a session's transcript
 * is under that account's home rather than the daemon's. Reading the daemon's home would find
 * nothing for every account session, which is almost all of them.
 *
 * Only Claude Code is covered so far. Another provider yields null, and the search reports those
 * sessions as unsearchable rather than quietly returning no matches for them.
 */
export function createTranscriptFileResolver(
  options: TranscriptFileResolverOptions,
): TranscriptFileResolver {
  return async (agent: AgentSnapshotPayload): Promise<TranscriptFile | null> => {
    const provider = agent.persistence?.provider ?? agent.provider;
    if (!isClaudeFamily(provider, options.providerFamily)) return null;
    return resolveClaudeTranscriptFile(agent, {
      configDir: claudeConfigDir({
        CLAUDE_CONFIG_DIR:
          options.providerConfiguredEnv(provider).CLAUDE_CONFIG_DIR ??
          process.env.CLAUDE_CONFIG_DIR,
      }),
    });
  };
}

export function isClaudeFamily(
  provider: AgentProvider,
  providerFamily: TranscriptFileResolverOptions["providerFamily"],
): boolean {
  const family = providerFamily(provider);
  if (family) return family === CLAUDE_PROVIDER_FAMILY;
  // A removed account has no reliable transcript root. Never read it from another home.
  return provider === CLAUDE_PROVIDER_FAMILY;
}
