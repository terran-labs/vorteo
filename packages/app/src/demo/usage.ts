import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { demoProviderConnections } from "./installation";

type ProviderResetReadPayload = Extract<
  SessionOutboundMessage,
  { type: "provider.reset.read.response" }
>["payload"];

/**
 * Sample reset credits, so the demo shows the expiring-reset warning: one account's credit
 * expires within a day, one within the week and one later. Nothing can be redeemed.
 */
const DEMO_RESET_CREDITS: Record<string, { count: number; expiresInHours: number }> = {
  "claude-account-work": { count: 1, expiresInHours: 22.2 },
  "claude-account-personal": { count: 2, expiresInHours: 6 * 24 + 4 },
  "codex-account-team": { count: 1, expiresInHours: 9 * 24 },
};

export function demoProviderReset(
  providerId: string,
  requestId: string,
  now = Date.now(),
): ProviderResetReadPayload {
  const sample = DEMO_RESET_CREDITS[providerId];
  return {
    requestId,
    view: {
      providerId,
      fetchedAt: new Date(now).toISOString(),
      canRedeem: false,
      operation: null,
      snapshot: sample
        ? {
            status: "available",
            accountId: `demo-${providerId}`,
            accountLabel: null,
            availableCount: sample.count,
            credits: Array.from({ length: sample.count }, (_, index) => ({
              id: `demo-reset-${index + 1}`,
              title: "One full limit reset (sample)",
              description: null,
              grantedAt: Math.floor((now - 3 * 24 * HOUR_MS) / 1000),
              expiresAt: Math.floor(
                (now + (sample.expiresInHours + index * 24 * 14) * HOUR_MS) / 1000,
              ),
              status: "available",
              resetType: "full",
            })),
          }
        : { status: "unsupported", reason: "This sample account has no reset credits." },
    },
  };
}

type ProviderUsageListPayload = Extract<
  SessionOutboundMessage,
  { type: "provider.usage.list.response" }
>["payload"];

const HOUR_MS = 60 * 60 * 1000;

/**
 * Sample quota readings for the sidebar's Quotas card and the provider settings. Provider IDs
 * match the connected accounts in `installation.ts`. Every account is fictional: no
 * credentials, identities or provider requests stand behind these numbers. Times are relative
 * to the request so the readings never look stale.
 */
export function demoProviderUsage(requestId: string, now = Date.now()): ProviderUsageListPayload {
  const at = (hours: number) => new Date(now + hours * HOUR_MS).toISOString();
  const fetchedAt = at(0);
  const account = (
    providerId: string,
    displayName: string,
    planLabel: string | null,
    windows: ProviderUsageListPayload["providers"][number]["windows"],
  ) => ({
    providerId,
    displayName,
    status: "available" as "available" | "error" | "unavailable",
    planLabel,
    sourceLabel: "Simulated demo data",
    fetchedAt,
    windows,
    reserveWindowIds: windows.map((window) => window.id),
    error: null,
  });
  // Research and Archive follow their simulated sign-in: an expired account offers Reconnect,
  // a signed-out one Connect, and either reads quota once signed in from the demo dialog.
  const signInReadings = () =>
    demoProviderConnections()
      .filter((connection) =>
        ["claude-account-research", "claude-account-archive"].includes(connection.providerId),
      )
      .map((connection) => {
        const name = `${connection.label} (sample)`;
        if (connection.state === "connected")
          return account(connection.providerId, name, "Sample Pro plan", [
            fiveHour(5, 5),
            weekly(10, 150),
          ]);
        if (connection.state === "expired")
          return Object.assign(account(connection.providerId, name, "Sample Pro plan", []), {
            status: "error" as const,
            error: "Sign in again to read usage.",
            authRecovery: { instructions: "Sign in again to keep this account working." },
          });
        return Object.assign(account(connection.providerId, name, null, []), {
          status: "unavailable" as const,
          credentialsMissing: true,
        });
      });
  // Recorded readings behind now, climbing evenly to the present one: every `stepMinutes` back to
  // `hours` ago, never before the window opened. `skip` leaves a stretch with no reading, as a
  // throttled account has.
  const climb = (
    usedPct: number,
    openedHoursAgo: number,
    hours: number,
    stepMinutes: number,
    skip?: [number, number],
  ) => {
    const points: { at: string; usedPct: number }[] = [];
    // A window that has only just opened has nothing behind it.
    if (openedHoursAgo <= 0) return points;
    const steps = Math.floor((Math.min(hours, openedHoursAgo) * 60) / stepMinutes);
    for (let step = steps; step >= 0; step -= 1) {
      const ago = (step * stepMinutes) / 60;
      if (skip && ago < skip[0] && ago > skip[1]) continue;
      points.push({
        at: at(-ago),
        usedPct: Math.round(usedPct * (1 - ago / openedHoursAgo) * 10) / 10,
      });
    }
    return points;
  };
  const fiveHour = (usedPct: number, resetsInHours: number, skip?: [number, number]) => ({
    id: "five_hour",
    label: "5-hour window",
    shortLabel: "5h",
    summary: true,
    usedPct,
    remainingPct: 100 - usedPct,
    resetsAt: at(resetsInHours),
    history: climb(usedPct, 5 - resetsInHours, 3, 2, skip),
  });
  const weekly = (usedPct: number, resetsInHours: number) => ({
    id: "weekly",
    label: "Weekly",
    shortLabel: "wk",
    usedPct,
    remainingPct: 100 - usedPct,
    resetsAt: at(resetsInHours),
    history: climb(usedPct, 168 - resetsInHours, 84, 120),
  });
  return {
    requestId,
    fetchedAt,
    providers: [
      account("claude-account-work", "Claude · Work (sample)", "Sample Max plan", [
        fiveHour(70, 2),
        weekly(45, 80),
      ]),
      account("claude-account-personal", "Claude · Personal (sample)", "Sample Pro plan", [
        fiveHour(20, 4),
        weekly(30, 120),
      ]),
      account("codex-account-team", "Codex · Team (sample)", "Sample Team plan", [
        // No reading for an hour, as while a provider limits usage checks.
        fiveHour(35, 3, [1.6, 0.6]),
        { ...weekly(90, 30), summary: true, tone: "warning" as const },
      ]),
      ...signInReadings(),
    ],
    // The demo's one running worker uses the work account.
    workerActivity: { checkedAt: fetchedAt, runningByProvider: { "claude-account-work": 1 } },
  };
}
