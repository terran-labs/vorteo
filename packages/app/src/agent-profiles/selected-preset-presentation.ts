import type { AgentProfile } from "@getpaseo/protocol/messages";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { ProviderUsageView } from "@/provider-usage/types";
import { quotaReading } from "@/provider-usage/quota-reading";
import { resetCountLabel } from "@/provider-usage/reset-state";
import { presetNickname } from "./nickname";

interface SelectionInput {
  selectedProfileId?: string;
  selectedProfileName?: string;
  currentProvider?: string;
  /** Supplied only for a running conversation without a matching preset. */
  conversation?: { providerLabel?: string; modelLabel?: string; modeLabel?: string };
  selected?: { name: string; provider: string };
  definitions: AgentProfile[] | null;
  compactName?: boolean;
  entries?: Pick<ProviderSnapshotEntry, "provider" | "label">[];
  view: ProviderUsageView;
  now: number;
  /** Available limit resets per account, such as free Claude or Codex resets. */
  resetCounts?: ReadonlyMap<string, number>;
  /** The effective reasoning level for this launch, such as "Medium". */
  reasoningLabel?: string | null;
}
export function selectedPresetPresentation(input: SelectionInput) {
  const emptyLabel = "Choose profile";
  const fullName = input.selectedProfileName ?? input.selected?.name ?? emptyLabel;
  const definition = input.definitions?.find((row) => row.id === input.selectedProfileId);
  const providerId = input.currentProvider ?? input.selected?.provider ?? definition?.provider;
  const account = selectedAccountCaption(input, providerId);
  const resetLabel = selectedResetLabel(input, providerId);
  const accountLabel = account?.caption;
  const settings = input.conversation && conversationLabel(input, accountLabel);
  // The picker caps its width even in wide composers.
  const triggerLabel = input.conversation
    ? [input.conversation.modeLabel, settings].filter(Boolean).join(" · ") || emptyLabel
    : profileTriggerLabel(input, fullName, definition, accountLabel, resetLabel);
  const reading = quotaReading(input.view, providerId, input.now);
  const { remaining, statusLabel } = reading;
  const showWarning = Boolean(input.selectedProfileId) && Boolean(reading.authRecovery);
  const showRing = Boolean(input.selectedProfileId) && Boolean(reading.window);
  let accessibilityLabel = captionAccessibility(input, triggerLabel, fullName, settings, account);
  if (account && !input.conversation) accessibilityLabel += `, account ${account.name}`;
  if (resetLabel) accessibilityLabel += `, ${resetLabel} available`;
  if (showWarning) accessibilityLabel += ", account disconnected, open profiles to reconnect";
  if (showRing) accessibilityLabel += usageAccessibilityLabel(remaining, statusLabel);
  return { triggerLabel, showWarning, showRing, remaining, statusLabel, accessibilityLabel };
}

function captionAccessibility(
  input: SelectionInput,
  triggerLabel: string,
  fullName: string,
  settings: string | undefined,
  account: ReturnType<typeof selectedAccountCaption>,
) {
  if (input.conversation) {
    const configuration = [settings, input.conversation.modeLabel].filter(Boolean).join(" · ");
    if (!configuration) return "Choose profile";
    const detail = account && account.name !== account.caption ? `, account ${account.name}` : "";
    return `Choose profile, current configuration: ${configuration}${detail}`;
  }
  return input.selectedProfileId ? `Profile (${fullName}, ${triggerLabel})` : "Choose profile";
}

function profileTriggerLabel(
  input: SelectionInput,
  fullName: string,
  definition: AgentProfile | undefined,
  account?: string,
  reset?: string | null,
) {
  const profileLabel =
    input.compactName !== false && input.selectedProfileId
      ? presetNickname({ name: fullName, nickname: definition?.nickname })
      : fullName;
  return [
    account ? `${account} ${profileLabel}` : profileLabel,
    selectedReasoningLabel(input),
    reset,
  ]
    .filter(Boolean)
    .join(" · ");
}

function conversationLabel(input: SelectionInput, account?: string) {
  return [
    account ?? input.currentProvider ?? input.conversation?.providerLabel,
    input.conversation?.modelLabel,
    input.reasoningLabel,
  ]
    .filter(Boolean)
    .join(" · ");
}

function selectedAccountCaption(input: SelectionInput, providerId: string | undefined) {
  if (!input.selectedProfileId && !input.conversation) return null;
  const name = input.entries?.find((entry) => entry.provider === providerId)?.label;
  if (!name) return null;
  const numberedCodex = name.match(/^Codex\s+(\d+)\b/i);
  const caption = numberedCodex ? `C${numberedCodex[1]}` : name;
  return { name, caption };
}

function selectedReasoningLabel(input: SelectionInput) {
  return input.selectedProfileId ? input.reasoningLabel : null;
}

function selectedResetLabel(input: SelectionInput, providerId: string | undefined) {
  if (!input.selectedProfileId || !providerId) return null;
  const count = input.resetCounts?.get(providerId);
  return count ? resetCountLabel(count) : null;
}

function usageAccessibilityLabel(remaining: number | null, statusLabel: string | null) {
  const remainingLabel =
    remaining === null ? ", usage unavailable" : `, ${Math.round(remaining)} percent remaining`;
  return remainingLabel + (statusLabel ? `, ${statusLabel}` : "");
}
