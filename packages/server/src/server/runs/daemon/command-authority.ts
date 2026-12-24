import type { ManagedAgent } from "../../agent/agent-manager.js";
import {
  effectiveFeatureValues,
  liveModeId,
  modeAuthority,
  withProviderType,
} from "../../agent/access-ceiling/admit.js";
import { resolveSupervisorTier } from "../../agent/access-ceiling/levels.js";

type Ancestry = Parameters<typeof withProviderType>[1];
/** The daemon's provider settings. Null when they cannot be read. */
export type CommandProviders = Readonly<
  Record<string, Ancestry[string] & { disallowedTools?: readonly string[] }>
> | null;

/**
 * Whether tools are taken away from the account, or from any account it is made from. The
 * provider adds each one's list to the thread's when it builds the session. A loop in the
 * accounts counts as yes.
 */
function accountNarrowsTools(account: string, providers: NonNullable<CommandProviders>): boolean {
  const seen = new Set<string>();
  for (let id: string | undefined = account; id !== undefined; id = providers[id]?.extends) {
    if (seen.has(id)) return true;
    seen.add(id);
    if (providers[id]?.disallowedTools !== undefined) return true;
  }
  return false;
}

/**
 * Whether a thread already runs any command without asking anybody. A command step of a run is
 * a shell as the daemon's user, so a run with one may start only for such a thread.
 *
 * Certain or no: the access table must place the thread's live mode as unattended, the mode must
 * be the one really applied, and nothing may narrow its tools, on the thread or on its account. A
 * provider the table does not know gets no, and so does a thread whose account settings cannot
 * be read.
 */
export function runsCommandsFreely(thread: ManagedAgent, providers: CommandProviders): boolean {
  if (providers === null) return false;
  if (accountNarrowsTools(thread.provider, providers)) return false;
  const record = withProviderType(thread, providers);
  if (modeAuthority(record) !== "authoritative") return false;
  const { config } = record;
  if (config.toolAccess === "none") return false;
  // The mode's authority does not look at tools taken away from a Claude thread.
  if (config.providerOptions?.disallowedTools !== undefined) return false;
  const resolved = resolveSupervisorTier(
    {
      provider: record.provider,
      modeId: liveModeId(record),
      featureValues: effectiveFeatureValues(record),
      environment: { kind: "host", id: "self" },
      directory: record.cwd,
    },
    { supervisorModeAuthoritative: true },
  );
  return "tier" in resolved && resolved.tier === "unattended";
}
