import { basename } from "node:path";
import { z } from "zod";
import { readInstallationClientConfig } from "../settings/admission.js";

export const ClaudeOAuthRecoveryRequestSchema = z.strictObject({
  providerId: z.string().min(1).max(512),
  configDir: z.string().min(1).max(4096),
});
export type ClaudeOAuthRecoveryRequest = z.infer<typeof ClaudeOAuthRecoveryRequestSchema>;

const Support = z.object({ available: z.boolean() });
const Reply = z.object({
  completed: z.boolean(),
  hostGrantExpiresAt: z.int().optional(),
});

interface RecoveryOptions {
  config?: ReturnType<typeof readInstallationClientConfig>;
  request?: typeof fetch;
}

/** Only positive confirmation can extend the cached diagnosis to a missing usage read. */
export async function claudeHostSignedIn(
  providerId: string,
  overrides: RecoveryOptions = {},
): Promise<boolean | undefined> {
  try {
    const config =
      overrides.config === undefined
        ? readInstallationClientConfig(process.env.VORTEO_INSTALLATION_CLIENT_CONFIG)
        : overrides.config;
    if (config?.kind !== "host-agent") return;
    const url = new URL("/api/installation/claude/oauth/recovery", config.origin);
    url.searchParams.set("providerId", providerId);
    const response = await (overrides.request ?? fetch)(url, {
      headers: { Authorization: `Bearer ${config.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(2_000),
    });
    if (response.ok)
      return z.object({ signedIn: z.boolean() }).parse(await response.json()).signedIn;
  } catch {
    // Transport failures and older replies prove neither sign-in nor sign-out.
    return;
  }
}

/** Ask the existing Host writer; neither this transport nor Dev can rotate credentials. */
export async function recoverClaudeOAuthGrant(
  configDir: string,
  overrides: RecoveryOptions = {},
): Promise<number | void> {
  const config =
    overrides.config === undefined
      ? readInstallationClientConfig(process.env.VORTEO_INSTALLATION_CLIENT_CONFIG)
      : overrides.config;
  const request = overrides.request ?? fetch;
  if (!config) return;
  const url = new URL("/api/installation/claude/oauth/recovery", config.origin);
  const options = {
    headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
    redirect: "error" as const,
    signal: AbortSignal.timeout(75_000),
  };
  // Older coordinators have no route. Detect support before requesting recovery.
  const support = await request(url, options);
  if (!support.ok || !Support.parse(await support.json()).available) return;
  const response = await request(url, {
    ...options,
    method: "POST",
    body: JSON.stringify({ providerId: basename(configDir), configDir }),
  });
  if (!response.ok) throw new Error("Account recovery is unavailable.");
  const reply = Reply.parse(await response.json());
  if (!reply.completed) throw new Error("Account recovery is unavailable.");
  if (config.kind === "host-agent") return reply.hostGrantExpiresAt;
}
