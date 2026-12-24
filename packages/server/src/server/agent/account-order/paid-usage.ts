import {
  paidUsageAllowedByDefault,
  type DaemonPaidUsage,
} from "@getpaseo/protocol/installation-settings";
import type { MutableDaemonConfig, ProviderUsage } from "@getpaseo/protocol/messages";

import { hasCreditsBalance, paidModeReadable } from "@getpaseo/protocol/paid-usage";

export { hasCreditsBalance, paidModeReadable };

/** A model gateway account: every turn is paid per use. */
export function isGatewayAccount(
  providerId: string,
  settings: Pick<MutableDaemonConfig, "providers">,
): boolean {
  const override = settings.providers?.[providerId] as { gateway?: unknown } | undefined;
  return override?.gateway !== undefined || providerId.startsWith("gateway-account-");
}

// KNOWN-LIMITATION(paid-usage-codex-cli-unverified): letting a Codex account past its plan
// assumes the Codex CLI itself keeps running on credits once the plan is out; that is not checked
// on a real account (it may spend credits, so it waits for the owner's approval); accepted because
// if the CLI stops anyway the turn fails with the same usage-limit error as before, only later; to
// close: run the approved real-account check and record the result here.
/**
 * May this account go past its plan now? Only while its paid usage is readable, never for a
 * gateway, and then when the owner picked it himself for the thread (under every setting) or when
 * his "When a plan runs out" setting lets Vorteo do it by itself.
 */
export function mayGoPastPlan(input: {
  paidUsage: DaemonPaidUsage | undefined;
  providerId: string;
  providerType: string;
  gateway: boolean;
  reading: ProviderUsage | undefined;
  ownerPicked: boolean;
}): boolean {
  if (input.gateway || !paidModeReadable(input.reading, input.providerType)) return false;
  return (
    input.ownerPicked ||
    paidUsageAllowedByDefault({
      paidUsage: input.paidUsage,
      account: input.providerId,
      providerType: input.providerType,
      gateway: input.gateway,
    })
  );
}
