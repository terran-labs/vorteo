import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import type { ProviderUsage } from "./types";

export function providerConnectionAction(input: {
  providerId: string;
  providers: MutableDaemonConfig["providers"] | undefined;
  usage: ProviderUsage | undefined;
  snapshot?: Pick<
    ProviderSnapshotEntry,
    "provider" | "status" | "enabled" | "hostCredentialUnavailable" | "hostGrantExpiresAt"
  >;
}): "Connect" | "Reconnect" | null {
  if (input.usage?.authRecovery) return "Reconnect";
  const provider = input.providers?.[input.providerId];
  const accountProvider = accountProviderKind(input.providerId, input.providers);
  if (!accountProvider || provider?.enabled === false || input.usage?.status === "available")
    return null;
  // Claude readiness includes the CLI's account-scoped auth status check. Quota
  // access can still be unavailable, notably for credentials kept in macOS Keychain.
  const snapshot = input.snapshot;
  if (accountProvider === "claude" && snapshot?.provider === input.providerId && snapshot.enabled) {
    if (snapshot.status === "ready") return null;
    if (currentHostCredentialError(snapshot, input.usage?.credentialsMissing === true)) return null;
  }
  return "Connect";
}

/** A daemon-confirmed sign-out wins even if the client clock is behind. */
export function currentHostCredentialError(
  snapshot: Pick<ProviderSnapshotEntry, "hostCredentialUnavailable" | "hostGrantExpiresAt">,
  signedOut: boolean,
): boolean {
  return (
    !signedOut &&
    snapshot.hostCredentialUnavailable === true &&
    snapshot.hostGrantExpiresAt !== undefined &&
    snapshot.hostGrantExpiresAt > Date.now()
  );
}

export function accountProviderKind(
  providerId: string,
  providers: MutableDaemonConfig["providers"] | undefined,
): "claude" | "codex" | null {
  const base = providers?.[providerId]?.extends ?? providerId;
  return base === "claude" || base === "codex" ? base : null;
}

/**
 * Picks the dialog recovery mode for a provider connection. Only Claude and Codex accounts use
 * the interactive OAuth/device-code login panel; other providers (such as Antigravity) stay on
 * manual recovery naming their own instructions and snapshot check.
 */
export function resolveReconnectRecovery(input: {
  accountKind: "claude" | "codex" | null;
  authRecovery: ProviderUsage["authRecovery"] | undefined;
  fallbackInstructions: string;
}): NonNullable<ProviderUsage["authRecovery"]> {
  if (input.authRecovery) return input.authRecovery;
  if (input.accountKind) return { method: "device_code", instructions: "" };
  return { instructions: input.fallbackInstructions };
}
