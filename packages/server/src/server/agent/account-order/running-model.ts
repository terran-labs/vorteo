import type { ProviderOverride, ProviderOverrides } from "@getpaseo/protocol/provider-config";
import {
  findAgentModel,
  withoutReleaseDate,
  type AgentModelDefinition,
} from "../agent-sdk-types.js";
import { normalizeClaudeManifestModelId } from "../providers/claude/model-manifest.js";
import { claudeSignInMode } from "../providers/claude/sign-in-mode.js";
import { isGatewayAccount } from "./paid-usage.js";

interface AccountCatalog {
  readonly provider: string;
  readonly models?: readonly Pick<AgentModelDefinition, "id" | "aliases">[];
}

/**
 * Whether a Claude thread keeps the model it already runs on another Claude account, though that
 * account does not list it. Claude Code drops older models from its list and still runs them, so
 * a model missing from both accounts' lists goes along by name. One the thread's own account
 * still lists is missing from the other account's plan, and an empty list is a catalog that has
 * not loaded: neither goes along. Never onto an account that may pay per use: a gateway, a key,
 * another address, or a sign-in that does not say. Only for the thread's own model, never a
 * chosen one. A dated name counts as listed when the undated one is.
 */
export function keepsRunningModel(input: {
  model: string;
  source: AccountCatalog | undefined;
  target: AccountCatalog;
  providers: ProviderOverrides | undefined;
}): boolean {
  const { model, source, target, providers = {} } = input;
  const lists = ({ models = [] }: AccountCatalog) =>
    Boolean(findAgentModel(models, model) ?? findAgentModel(models, withoutReleaseDate(model)));
  if (!source?.models?.length || !target.models?.length) return false;
  if (lists(source) && !lists(target)) return false;
  const gateway = [source, target].some((entry) => isGatewayAccount(entry.provider, { providers }));
  return !gateway && isDirectClaudeBinding(providers[target.provider]);
}

/** One model under two names: Claude Code reports a dated or short name by its full one. */
export function isSameModel(left: string, right: string): boolean {
  if (left === right) return true;
  const name = normalizeClaudeManifestModelId(left);
  return name !== null && name === normalizeClaudeManifestModelId(right);
}

/**
 * A Claude web sign-in with its own config folder on Anthropic's own address. Accounts connected
 * through Settings carry no `installationAccountId`; their identity is the shared definition, so
 * the binding's own sign-in is what counts.
 */
export function isDirectClaudeBinding(
  override: ProviderOverride | undefined,
): override is ProviderOverride {
  const env = override?.env;
  return Boolean(
    override &&
    !override.removed &&
    override.enabled !== false &&
    !override.command &&
    env?.CLAUDE_CONFIG_DIR &&
    claudeSignInMode(env) === "full" &&
    (!env.ANTHROPIC_BASE_URL || env.ANTHROPIC_BASE_URL === "https://api.anthropic.com"),
  );
}
