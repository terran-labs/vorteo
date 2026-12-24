import { classifyAntigravityQuotaMessage } from "../../../../../../plugins/antigravity-provider/server/provider.js";
import { describe, expect, it, vi } from "vitest";
import type { ProviderUsage } from "@getpaseo/protocol/messages";
import { UsageLimitHoldSchema, type UsageLimitHold } from "@getpaseo/protocol/usage-limit";
import type { ProviderUsageListResult } from "../../../services/quota-fetcher/service.js";
import {
  AccountQuotaGate,
  FORCE_REFRESH_COOLDOWN_MS,
  quotaBucketKey,
  USAGE_LIMIT_GRACE_MS,
  USAGE_LIMIT_UNKNOWN_RESET_MS,
} from "./account-quota-gate.js";
import { modelRecoveredSince } from "./early-reset.js";

const MINUTE = 60_000;
const T0 = Date.parse("2026-11-30T10:00:00.000Z");

function makeUsage(
  providerId: string,
  windows: ProviderUsage["windows"],
  status: ProviderUsage["status"] = "available",
): ProviderUsage {
  return {
    providerId,
    providerLabel: providerId,
    status,
    windows,
    fetchedAt: new Date(T0).toISOString(),
  } as ProviderUsage;
}

describe("AccountQuotaGate", () => {
  it("blocks on live stops until expiry or clearLiveStop", async () => {
    let now = T0;
    const gate = new AccountQuotaGate({
      readCachedUsage: async () => ({ fetchedAt: new Date(now).toISOString(), providers: [] }),
      readHeldThreads: async () => [],
      resolveProviderType: (provider) => provider,
      now: () => now,
    });

    const reset = new Date(T0 + 30 * MINUTE).toISOString();
    gate.recordLiveStop("claude", { usageLimit: { resetsAt: reset } }, "claude-opus");
    expect(await gate.check("claude", "claude-sonnet")).toEqual({
      allowed: false,
      source: "live_stop",
      resetsAt: reset,
    });

    // Clearing releases immediately.
    gate.clearLiveStop("claude");
    expect(await gate.check("claude", "claude-sonnet")).toEqual({ allowed: true });

    // Unknown reset expires after USAGE_LIMIT_UNKNOWN_RESET_MS.
    gate.recordLiveStop("codex", {});
    expect(await gate.check("codex")).toEqual({ allowed: false, source: "live_stop" });
    now += USAGE_LIMIT_UNKNOWN_RESET_MS;
    expect(await gate.check("codex")).toEqual({ allowed: true });
  });

  it("blocks on persisted unreleased holds and ignores released or expired holds", async () => {
    const now = T0;
    const futureReset = new Date(T0 + 45 * MINUTE).toISOString();
    const pastReset = new Date(T0 - 3 * MINUTE).toISOString();
    const holds: Array<{ model?: string; hold: UsageLimitHold }> = [
      {
        hold: {
          stoppedAt: new Date(T0 - 5 * MINUTE).toISOString(),
          resetsAt: pastReset,
          attempts: 0,
        },
      },
      {
        hold: {
          stoppedAt: new Date(T0 - 5 * MINUTE).toISOString(),
          resetsAt: futureReset,
          attempts: 0,
          releasedAt: new Date(T0 - MINUTE).toISOString(),
        },
      },
    ];
    const gate = new AccountQuotaGate({
      readCachedUsage: async () => ({ fetchedAt: new Date(now).toISOString(), providers: [] }),
      readHeldThreads: async () => holds,
      resolveProviderType: () => "claude",
      now: () => now,
    });

    expect(await gate.check("claude")).toEqual({ allowed: true });

    holds.push({
      hold: {
        stoppedAt: new Date(T0 - 2 * MINUTE).toISOString(),
        resetsAt: futureReset,
        attempts: 0,
      },
    });
    expect(await gate.check("claude")).toEqual({
      allowed: false,
      source: "usage_hold",
      resetsAt: futureReset,
    });
  });

  it.each<{
    reading: string;
    /** Minutes from the stop to the reading. */
    after: number;
    weekly: number;
    fable: number | null;
    clears: boolean;
  }>([
    { reading: "shows the account was reset", after: 50, weekly: 0, fable: 0, clears: true },
    { reading: "is too close to the stop", after: 9, weekly: 0, fable: 0, clears: false },
    { reading: "only lags the refusal", after: 50, weekly: 70, fable: 97, clears: false },
    { reading: "leaves out the refused window", after: 50, weekly: 0, fable: null, clears: false },
  ])("a later reading that $reading ends a live stop: $clears", async (row) => {
    let now = T0;
    const resetsAt = new Date(T0 + 4 * 24 * 60 * MINUTE).toISOString();
    const gate = new AccountQuotaGate({
      readCachedUsage: async () => ({ fetchedAt: new Date(now).toISOString(), providers: [] }),
      readHeldThreads: async () => [],
      resolveProviderType: () => "claude",
      now: () => now,
    });
    gate.recordLiveStop(
      "claude-work",
      {
        usageLimit: {
          resetsAt,
          window: "seven_day_overage_included",
          claudeModelFamily: "fable",
        },
      },
      "claude-fable-5-2",
    );
    now += row.after * MINUTE;
    const reading = {
      ...makeUsage("claude-work", [
        { id: "weekly", label: "Weekly", usedPct: row.weekly, resetsAt },
        ...(row.fable === null
          ? []
          : [
              {
                id: "weekly_model_fable",
                label: "Fable",
                usedPct: row.fable,
                resetsAt,
                claudeModelFamily: "fable" as const,
              },
            ]),
      ]),
      fetchedAt: new Date(now).toISOString(),
    };
    expect(gate.clearStopsEndedEarly({ ...reading, providerId: "claude-other" })).toBe(false);
    expect(gate.clearStopsEndedEarly(reading)).toBe(row.clears);
    expect((await gate.check("claude-work", "claude-fable-5-2")).allowed).toBe(row.clears);
  });

  // A turn already running can be refused on the session after the weekly stop was recorded.
  it("keeps a weekly stop when a later session stop on the same account ends early", async () => {
    let now = T0;
    const gate = new AccountQuotaGate({
      readCachedUsage: async () => ({ fetchedAt: new Date(now).toISOString(), providers: [] }),
      readHeldThreads: async () => [],
      resolveProviderType: () => "claude",
      now: () => now,
    });
    const stop = (window: string, minutes: number) =>
      gate.recordLiveStop(
        "claude-work",
        { usageLimit: { resetsAt: new Date(T0 + minutes * MINUTE).toISOString(), window } },
        "claude-opus-5-6",
      );
    stop("seven_day", 4 * 24 * 60);
    // Repeats of the session stop must not push the weekly one out.
    for (let repeat = 0; repeat < 8; repeat += 1) stop("five_hour", 3 * 60);
    now += 15 * MINUTE;
    const reading = (ids: string[]) => ({
      ...makeUsage(
        "claude-work",
        ids.map((id) => ({ id, label: id, usedPct: 0 })),
      ),
      fetchedAt: new Date(now).toISOString(),
    });
    expect(gate.clearStopsEndedEarly(reading(["five_hour"]))).toBe(false);
    expect((await gate.check("claude-work", "claude-opus-5-6")).allowed).toBe(false);
    expect(gate.clearStopsEndedEarly(reading(["five_hour", "weekly"]))).toBe(true);

    // A stop that names no limit is never shown to end early, so it counts only for its own hour.
    // A weekly repeat without a reset time keeps the wait the first one announced.
    stop("seven_day", 4 * 24 * 60);
    gate.recordLiveStop("claude-work", { usageLimit: { window: "seven_day" } }, "claude-opus-5-6");
    gate.recordLiveStop("claude-work", { usageLimit: {} }, "claude-opus-5-6");
    now += 15 * MINUTE;
    expect(gate.clearStopsEndedEarly(reading(["five_hour", "weekly"]))).toBe(false);
    now += 50 * MINUTE;
    expect(gate.clearStopsEndedEarly(reading(["five_hour"]))).toBe(false);
    expect(gate.clearStopsEndedEarly(reading(["five_hour", "weekly"]))).toBe(true);
  });

  // The one rule's remaining terms, for a thread's return to an account it left.
  it("asks a return for both of Claude's windows, room in each, and ten minutes unless a reset is known", () => {
    const leftAt = T0;
    const reading = (minutesAfter: number, session: number | null, weekly = 0) => ({
      ...makeUsage("claude-work", [
        { id: "weekly", label: "Weekly", usedPct: weekly },
        ...(session === null ? [] : [{ id: "five_hour", label: "Session", usedPct: session }]),
      ]),
      fetchedAt: new Date(leftAt + minutesAfter * MINUTE).toISOString(),
    });
    const returns = (usage: ProviderUsage, knownResetAtMs: number | null = null) =>
      modelRecoveredSince(usage, {
        providerType: "claude",
        model: "claude-opus-5-6",
        sinceMs: leftAt,
        knownResetAtMs,
      });
    expect(returns(reading(11, 0))).toBe(true);
    // Under ten minutes proves nothing, unless Vorteo knows of a reset between the two.
    expect(returns(reading(3, 0))).toBe(false);
    expect(returns(reading(3, 0), leftAt + 2 * MINUTE)).toBe(true);
    // A reset from before the thread left, or a reading from before the reset, waives nothing.
    expect(returns(reading(3, 0), leftAt - MINUTE)).toBe(false);
    expect(returns(reading(3, 0), leftAt + 5 * MINUTE)).toBe(false);
    // A reading without the session window, or with under 10 percent left in either, is no proof.
    expect(returns(reading(11, null))).toBe(false);
    expect(returns(reading(11, 91))).toBe(false);
    expect(returns(reading(11, 0, 91))).toBe(false);
    expect(returns(reading(0, 0), leftAt)).toBe(false);
    // Standing in after a reset of the weekly limit alone, the session value is still the old one.
    const [weekly, session] = reading(3, 0).windows;
    const marked = (window: ProviderUsage["windows"][number]) => ({ ...window, updating: true });
    const standIn = (windows: ProviderUsage["windows"]) =>
      returns(
        { ...reading(3, 0), resetAppliedAt: reading(3, 0).fetchedAt, windows },
        leftAt + 2 * MINUTE,
      );
    expect(standIn([session, marked(weekly)])).toBe(false);
    expect(standIn([marked(session), marked(weekly)])).toBe(true);
    const cap = { id: "opus", label: "Opus", usedPct: 95, claudeModelFamily: "opus" as const };
    expect(standIn([marked(session), marked(weekly), cap])).toBe(false);
    // A plan that lists its windows must show each: session room says nothing about the week.
    const codex = (windows: string[]) =>
      modelRecoveredSince(
        {
          ...makeUsage(
            "codex-work",
            windows.map((id) => ({ id, label: id, usedPct: 0 })),
          ),
          reserveWindowIds: ["session", "weekly"],
          fetchedAt: new Date(leftAt + 11 * MINUTE).toISOString(),
        },
        { providerType: "codex", model: "gpt-test", sinceMs: leftAt },
      );
    expect(codex(["session", "weekly"])).toBe(true);
    expect(codex(["session"])).toBe(false);
  });

  it("ends a hold at once after a known reset, and keeps the grace for a later stop", async () => {
    const resetAt = T0 - 5_000;
    const stoppedAt = (ms: number) => new Date(ms).toISOString();
    let hold: UsageLimitHold = {
      stoppedAt: stoppedAt(T0 - 5 * MINUTE),
      resetsAt: stoppedAt(resetAt),
      attempts: 0,
    };
    const gate = new AccountQuotaGate({
      readCachedUsage: async () => ({ fetchedAt: stoppedAt(T0), providers: [] }),
      readHeldThreads: async () => [{ hold }],
      resolveProviderType: () => "claude",
      knownResetAt: () => resetAt,
      now: () => T0,
    });
    expect(await gate.check("claude")).toEqual({ allowed: true });
    hold = { ...hold, stoppedAt: stoppedAt(T0 - 1_000) };
    expect(await gate.check("claude")).toMatchObject({ allowed: false, source: "usage_hold" });
  });

  it("blocks on exhausted 0% telemetry windows including missing resetsAt and allows past resetsAt", async () => {
    const now = T0;
    const futureReset = new Date(T0 + 20 * MINUTE).toISOString();
    const pastReset = new Date(T0 - 3 * MINUTE).toISOString();
    let usage: ProviderUsage = makeUsage("codex", [
      { id: "5h", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: futureReset },
    ]);
    const gate = new AccountQuotaGate({
      readCachedUsage: async () => ({
        fetchedAt: new Date(now).toISOString(),
        providers: [usage],
      }),
      readHeldThreads: async () => [],
      resolveProviderType: () => "codex",
      now: () => now,
    });

    expect(await gate.check("codex")).toEqual({
      allowed: false,
      source: "usage_telemetry",
      resetsAt: futureReset,
    });

    // Window at 0% with no resetsAt still blocks.
    usage = makeUsage("codex", [{ id: "5h", label: "5h", remainingPct: 0, resetsAt: null }]);
    expect(await gate.check("codex")).toEqual({
      allowed: false,
      source: "usage_telemetry",
    });

    // Past resetsAt is treated as stale/recovered even if cached remainingPct is 0.
    usage = makeUsage("codex", [{ id: "5h", label: "5h", remainingPct: 0, resetsAt: pastReset }]);
    expect(await gate.check("codex")).toEqual({ allowed: true });

    // After a reset, a limit it cleared admits work and one it may not have cleared does not.
    const updating = { id: "5h", label: "5h", resetsAt: futureReset, updating: true };
    usage = makeUsage("codex", [{ ...updating, usedPct: 0, remainingPct: 100 }]);
    expect(await gate.check("codex")).toEqual({ allowed: true });
    usage = makeUsage("codex", [{ ...updating, usedPct: null, remainingPct: null }]);
    expect(await gate.check("codex")).toMatchObject({ allowed: false });
  });

  it("scopes Antigravity gemini vs third_party buckets while holding orchestrator conservatively", async () => {
    const now = T0;
    const futureReset = new Date(T0 + 60 * MINUTE).toISOString();
    const usage = makeUsage("antigravity", [
      {
        id: "gemini",
        label: "Gemini",
        remainingPct: 100,
        usedPct: 0,
        antigravityModelGroup: "gemini",
      },
      {
        id: "third-party",
        label: "Claude / GPT",
        remainingPct: 0,
        usedPct: 100,
        resetsAt: futureReset,
        antigravityModelGroup: "third_party",
      },
    ]);
    const gate = new AccountQuotaGate({
      readCachedUsage: async () => ({
        fetchedAt: new Date(now).toISOString(),
        providers: [usage],
      }),
      readHeldThreads: async () => [],
      resolveProviderType: () => "antigravity",
      now: () => now,
    });

    expect(quotaBucketKey("antigravity", "gemini-2.5-pro")).toBe("gemini");
    expect(quotaBucketKey("antigravity", "gemini_2_5_pro")).toBe("gemini");
    expect(quotaBucketKey("antigravity", "claude-opus-4-6")).toBe("third_party");
    expect(quotaBucketKey("antigravity", "claude_opus_4")).toBe("third_party");
    expect(quotaBucketKey("antigravity", "o3-mini")).toBe("third_party");
    expect(quotaBucketKey("antigravity", "o4-mini")).toBe("third_party");
    expect(quotaBucketKey("antigravity", "gemini-pro-orchestrator-neon")).toBe("*");

    // Gemini model passes even when third_party is exhausted.
    expect(await gate.check("antigravity", "gemini-2.5-pro")).toEqual({ allowed: true });
    // Claude/GPT is blocked.
    expect(await gate.check("antigravity", "claude-opus-4-6")).toEqual({
      allowed: false,
      source: "usage_telemetry",
      resetsAt: futureReset,
    });
    // Orchestrator checks all buckets conservatively.
    expect(await gate.check("antigravity", "gemini-pro-orchestrator-neon")).toEqual({
      allowed: false,
      source: "usage_telemetry",
      resetsAt: futureReset,
    });

    // Live stop on third_party does not block gemini, and vice versa.
    const cleanGate = new AccountQuotaGate({
      readCachedUsage: async () => ({ fetchedAt: new Date(now).toISOString(), providers: [] }),
      readHeldThreads: async () => [],
      resolveProviderType: () => "antigravity",
      now: () => now,
    });
    cleanGate.recordLiveStop("antigravity", { usageLimit: { resetsAt: futureReset } }, "claude-4");
    expect(await cleanGate.check("antigravity", "gemini-2.5-pro")).toEqual({ allowed: true });
    expect(await cleanGate.check("antigravity", "claude-4")).toEqual({
      allowed: false,
      source: "live_stop",
      resetsAt: futureReset,
    });
    expect(await cleanGate.check("antigravity", "gemini-pro-orchestrator-neon")).toEqual({
      allowed: false,
      source: "live_stop",
      resetsAt: futureReset,
    });
  });

  it("keeps the reported third-party window and reset when a Google thread changes model", async () => {
    const report = classifyAntigravityQuotaMessage(
      "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 159h18m24s.",
      T0,
    );
    const hold = UsageLimitHoldSchema.parse({
      ...report,
      stoppedAt: new Date(T0).toISOString(),
      attempts: 0,
    });
    const resetsAt = "2026-12-07T01:18:24.000Z";
    expect(hold).toMatchObject({ window: "3p-weekly", resetsAt });
    const gate = new AccountQuotaGate({
      readCachedUsage: async () => ({ fetchedAt: hold.stoppedAt, providers: [] }),
      readHeldThreads: async () => [{ model: "gemini-2.5-pro", hold }],
      resolveProviderType: () => "antigravity",
      now: () => T0,
    });
    expect(await gate.check("antigravity", "claude-4")).toEqual({
      allowed: false,
      source: "usage_hold",
      resetsAt,
    });
    gate.recordLiveStop(
      "antigravity",
      { usageLimit: { resetsAt, window: hold.window } },
      "gemini-2.5-pro",
    );
    expect(await gate.check("antigravity", "gemini-2.5-pro")).toEqual({ allowed: true });
    expect(await gate.check("antigravity", "claude-4")).toEqual({
      allowed: false,
      source: "live_stop",
      resetsAt,
    });
  });

  it("scopes a Claude stop or hold that names its thread's model family to that family", async () => {
    let now = T0;
    const reset = new Date(T0 + 60 * MINUTE).toISOString();
    const holds: Array<{ model?: string; hold: UsageLimitHold }> = [];
    const gate = new AccountQuotaGate({
      readCachedUsage: async () => ({ fetchedAt: new Date(T0).toISOString(), providers: [] }),
      readHeldThreads: async () => holds,
      resolveProviderType: () => "claude",
      now: () => now,
    });
    const blocked = (source: "live_stop" | "usage_hold") => ({
      allowed: false,
      source,
      resetsAt: reset,
    });
    const fableLimit = { usageLimit: { resetsAt: reset, claudeModelFamily: "fable" as const } };

    // A Fable limit leaves Opus free; another Fable model, or an unknown model, stays held.
    gate.recordLiveStop("claude-personal", fableLimit, "claude-fable-5-2");
    expect(await gate.check("claude-personal", "claude-opus-5-5")).toEqual({ allowed: true });
    expect(await gate.check("claude-personal", "claude-fable-5-1")).toEqual(blocked("live_stop"));
    expect(await gate.check("claude-personal", undefined)).toEqual(blocked("live_stop"));
    // A completed Opus turn says nothing about Fable.
    gate.clearLiveStop("claude-personal", "claude-opus-5-5", { recordCompletion: true });
    expect(await gate.check("claude-personal", "claude-fable-5-2")).toEqual(blocked("live_stop"));

    // An account-wide stop on the same account still blocks both families.
    gate.recordLiveStop("claude-personal", { usageLimit: { resetsAt: reset } }, "claude-opus-5-5");
    expect(await gate.check("claude-personal", "claude-opus-5-5")).toEqual(blocked("live_stop"));
    expect(await gate.check("claude-personal", "claude-fable-5-2")).toEqual(blocked("live_stop"));
    gate.clearLiveStop("claude-personal", "claude-opus-5-5", { recordCompletion: true });
    expect(await gate.check("claude-personal", "claude-opus-5-5")).toEqual({ allowed: true });
    expect(await gate.check("claude-personal", "claude-fable-5-2")).toEqual(blocked("live_stop"));

    // A completion without a known model does not prove Fable recovered.
    gate.clearLiveStop("claude-personal", undefined, { recordCompletion: true });
    expect(await gate.check("claude-personal", "claude-fable-5-2")).toEqual(blocked("live_stop"));

    // An unknown or mismatched model cannot establish a family scope.
    gate.recordLiveStop("claude-other", fableLimit, "claude-opus-5-5");
    gate.recordLiveStop("claude-unknown", fableLimit, "claude-unknown");
    for (const account of ["claude-other", "claude-unknown"]) {
      expect(await gate.check(account, "claude-opus-5-5")).toEqual(blocked("live_stop"));
      expect(await gate.check(account, "claude-fable-5-2")).toEqual(blocked("live_stop"));
    }

    // The reverse arrival order still blocks both families until the shared window resets.
    const sharedReset = new Date(T0 + 5 * MINUTE).toISOString();
    gate.recordLiveStop(
      "claude-reverse",
      { usageLimit: { resetsAt: sharedReset } },
      "claude-opus-5-5",
    );
    gate.recordLiveStop("claude-reverse", fableLimit, "claude-fable-5-2");
    expect(await gate.check("claude-reverse", "claude-opus-5-5")).toEqual({
      allowed: false,
      source: "live_stop",
      resetsAt: sharedReset,
    });
    expect(await gate.check("claude-reverse", "claude-fable-5-2")).toEqual(blocked("live_stop"));
    now = T0 + 10 * MINUTE;
    expect(await gate.check("claude-reverse", "claude-opus-5-5")).toEqual({ allowed: true });
    expect(await gate.check("claude-reverse", "claude-fable-5-2")).toEqual(blocked("live_stop"));

    // Stored holds follow the same rule.
    const hold = { stoppedAt: new Date(T0 - MINUTE).toISOString(), resetsAt: reset, attempts: 0 };
    holds.push({ model: "claude-fable-5-2", hold: { ...hold, claudeModelFamily: "fable" } });
    expect(await gate.check("claude-held", "claude-opus-5-5")).toEqual({ allowed: true });
    expect(await gate.check("claude-held", "claude-fable-5-2")).toEqual(blocked("usage_hold"));
    gate.clearLiveStop("claude-held", "claude-unknown", { recordCompletion: true });
    expect(await gate.check("claude-held", "claude-fable-5-2")).toEqual(blocked("usage_hold"));
    // A newer account-wide hold still blocks known models after the unknown completion.
    now += MINUTE;
    const newerHold = { ...hold, stoppedAt: new Date(now).toISOString() };
    holds.push({ model: "claude-fable-5-2", hold: { ...newerHold, claudeModelFamily: "saga" } });
    expect(await gate.check("claude-held", "claude-opus-5-5")).toEqual(blocked("usage_hold"));
    holds.pop();
    holds.push({ model: "claude-fable-5-2", hold: newerHold });
    expect(await gate.check("claude-held", "claude-opus-5-5")).toEqual(blocked("usage_hold"));

    // A fresh Fable stop must not resurrect an older account-wide hold that already cleared.
    gate.clearLiveStop("claude-held", "claude-fable-5-2", { recordCompletion: true });
    gate.recordLiveStop("claude-held", fableLimit, "claude-fable-5-2");
    expect(await gate.check("claude-held", "claude-opus-5-5")).toEqual({ allowed: true });
    expect(await gate.check("claude-held", "claude-fable-5-2")).toEqual(blocked("live_stop"));
  });

  it("scopes a saved Claude hold without a family only when a later reading shows one model's cap", async () => {
    const reset = "2026-12-25T16:00:00.000Z";
    const stoppedAt = new Date(T0 - 10 * MINUTE).toISOString();
    // A record saved before holds carried a family still loads.
    const hold = UsageLimitHoldSchema.parse({ stoppedAt, resetsAt: reset, attempts: 0 });
    const windows = (weeklyUsedPct: number): ProviderUsage["windows"] => [
      { id: "weekly", label: "Weekly", usedPct: weeklyUsedPct, resetsAt: reset },
      {
        id: "weekly_model_fable",
        label: "Weekly \u00b7 Fable",
        usedPct: 100,
        resetsAt: "2026-12-25T16:00:00.412Z",
        claudeModelFamily: "fable",
      },
    ];
    let providers: ProviderUsage[] = [];
    const gate = new AccountQuotaGate({
      readCachedUsage: async () => ({ fetchedAt: new Date(T0).toISOString(), providers }),
      readHeldThreads: async () => [{ model: "claude-fable-5-2", hold }],
      resolveProviderType: () => "claude",
      now: () => T0,
    });
    const held = { allowed: false, source: "usage_hold", resetsAt: reset };

    // No reading, or one from before the stop: the hold covers the account, as it always has.
    expect(await gate.check("claude-m2", "claude-opus-5-6")).toEqual(held);
    providers = [{ ...makeUsage("claude-m2", windows(75)), fetchedAt: "2026-11-30T09:00:00.000Z" }];
    expect(await gate.check("claude-m2", "claude-opus-5-6")).toEqual(held);

    // Read after the stop: the week has room and only Fable is used up, so only Fable waits.
    providers = [makeUsage("claude-m2", windows(75))];
    expect(await gate.check("claude-m2", "claude-opus-5-6")).toEqual({ allowed: true });
    expect(await gate.check("claude-m2", "claude-sonnet-5-6")).toEqual({ allowed: true });
    expect(await gate.check("claude-m2", "claude-fable-5-2")).toEqual(held);

    // A used-up week as well is an account limit.
    providers = [makeUsage("claude-m2", windows(100))];
    expect(await gate.check("claude-m2", "claude-opus-5-6")).toEqual(held);
  });

  it("fails open when usage telemetry is unavailable, errored, or throws", async () => {
    let mode: "unavailable" | "error" | "throw" = "unavailable";
    const gate = new AccountQuotaGate({
      readCachedUsage: async (): Promise<ProviderUsageListResult> => {
        if (mode === "throw") throw new Error("fetch crashed");
        return {
          fetchedAt: new Date(T0).toISOString(),
          providers: [makeUsage("claude", [{ id: "5h", label: "5h", remainingPct: 0 }], mode)],
        };
      },
      readHeldThreads: async () => [],
      resolveProviderType: () => "claude",
      now: () => T0,
    });

    expect(await gate.check("claude")).toEqual({ allowed: true });
    mode = "error";
    expect(await gate.check("claude")).toEqual({ allowed: true });
    mode = "throw";
    expect(await gate.check("claude")).toEqual({ allowed: true });
  });

  it("wakes waiting telemetry-paused agents when quota recovers and refreshes once on expired reset", async () => {
    let now = T0;
    let remainingPct = 0;
    const resetAt = new Date(T0 + 10 * MINUTE).toISOString();
    const readCachedUsage = vi.fn(
      async (): Promise<ProviderUsageListResult> => ({
        fetchedAt: new Date(now).toISOString(),
        providers: [
          makeUsage("antigravity", [
            {
              id: "third-party",
              label: "Claude",
              remainingPct,
              usedPct: 100 - remainingPct,
              resetsAt: resetAt,
              antigravityModelGroup: "third_party",
            },
          ]),
        ],
      }),
    );
    const woken: string[] = [];
    const recovered: string[] = [];

    const gate = new AccountQuotaGate({
      readCachedUsage,
      readHeldThreads: async () => [],
      resolveProviderType: () => "antigravity",
      onQueueWake: (agentId) => woken.push(agentId),
      onProviderRecovered: (provider) => recovered.push(provider),
      now: () => now,
    });

    gate.registerWaitingAgent("agent-1", "antigravity", "claude-opus-4-6", resetAt);
    gate.registerWaitingAgent("agent-2", "antigravity", "claude-sonnet-4-5", resetAt);

    // Before recovery & inside the 2-minute grace window: still blocked, no forceRefresh yet.
    await gate.recheckWaitingAgents();
    expect(woken).toEqual([]);
    expect(readCachedUsage).toHaveBeenCalledWith({ forceRefresh: false });

    now = T0 + 10 * MINUTE + 30_000;
    readCachedUsage.mockClear();
    await gate.recheckWaitingAgents();
    expect(woken).toEqual([]);
    expect(readCachedUsage).toHaveBeenCalledWith({ forceRefresh: false });

    // After reset + grace window passes, forceRefresh runs once per provider cooldown.
    now = T0 + 10 * MINUTE + USAGE_LIMIT_GRACE_MS;
    remainingPct = 100;
    readCachedUsage.mockClear();

    await gate.recheckWaitingAgents();
    expect(readCachedUsage.mock.calls).toEqual([
      [{ forceRefresh: true }],
      [{ forceRefresh: false }],
    ]);
    expect(woken).toEqual(["agent-1", "agent-2"]);
    expect(recovered).toEqual(["antigravity"]);

    // Subsequent recheck has nothing left waiting.
    readCachedUsage.mockClear();
    await gate.recheckWaitingAgents();
    expect(readCachedUsage).not.toHaveBeenCalled();
  });

  it("ignores past resetsAt in recordLiveStop, clears older unknown peer holds on completion, and throttles forceRefresh", async () => {
    let now = T0;
    let remainingPct = 100;
    const heldThreads: Array<{ model?: string; hold: UsageLimitHold }> = [];
    const readCachedUsage = vi.fn(
      async (): Promise<ProviderUsageListResult> => ({
        fetchedAt: new Date(now).toISOString(),
        providers: [
          makeUsage("codex", [
            {
              id: "5h",
              label: "5h",
              remainingPct,
              usedPct: 100 - remainingPct,
              resetsAt: null,
            },
          ]),
        ],
      }),
    );
    const gate = new AccountQuotaGate({
      readCachedUsage,
      readHeldThreads: async () => heldThreads,
      resolveProviderType: () => "codex",
      now: () => now,
    });

    // Past resetsAt (past grace window) is ignored instead of registering a 1-hour fallback stop.
    gate.recordLiveStop("codex", {
      usageLimit: { resetsAt: new Date(T0 - 5 * MINUTE).toISOString() },
    });
    expect(await gate.check("codex")).toEqual({ allowed: true });

    // Unknown-reset peer hold is superseded by a later turn completion on the same account.
    heldThreads.push({
      hold: { stoppedAt: new Date(T0 - MINUTE).toISOString(), attempts: 3, gaveUp: true },
    });
    expect(await gate.check("codex")).toMatchObject({ allowed: false, source: "usage_hold" });
    gate.clearLiveStop("codex", undefined, { recordCompletion: true });
    expect(await gate.check("codex")).toEqual({ allowed: true });

    // forceRefresh throttles repeated checks within FORCE_REFRESH_COOLDOWN_MS when still at 0%.
    heldThreads.length = 0;
    remainingPct = 0;
    readCachedUsage.mockClear();
    const expiredReset = new Date(T0 - 3 * MINUTE).toISOString();
    gate.registerWaitingAgent("w1", "codex", undefined, expiredReset);
    await gate.recheckWaitingAgents();
    expect(readCachedUsage).toHaveBeenCalledWith({ forceRefresh: true });

    readCachedUsage.mockClear();
    now += 60_000;
    await gate.recheckWaitingAgents();
    expect(readCachedUsage).toHaveBeenCalledWith({ forceRefresh: false });

    readCachedUsage.mockClear();
    now += FORCE_REFRESH_COOLDOWN_MS;
    await gate.recheckWaitingAgents();
    expect(readCachedUsage).toHaveBeenCalledWith({ forceRefresh: true });
  });

  it("wakes a queue held on an exhausted account when the account order has a move for it", async () => {
    const now = T0;
    const resetAt = new Date(T0 + 5 * 60 * MINUTE).toISOString();
    const woken: string[] = [];
    const recovered: string[] = [];
    const gate = new AccountQuotaGate({
      // Home stays out; only another account in the order has recovered.
      readCachedUsage: async () => ({
        fetchedAt: new Date(now).toISOString(),
        providers: [
          makeUsage("claude-home", [
            { id: "weekly", label: "Weekly", remainingPct: 0, usedPct: 100, resetsAt: resetAt },
          ]),
        ],
      }),
      readHeldThreads: async () => [],
      resolveProviderType: () => "claude",
      onQueueWake: (agentId) => woken.push(agentId),
      onProviderRecovered: (provider) => recovered.push(provider),
      now: () => now,
    });
    const movable = new Set<string>();
    gate.setAccountOrderMoveCheck(async (agentId) => movable.has(agentId));
    gate.registerWaitingAgent("thread-1", "claude-home", "claude-opus-4-6", resetAt);

    await gate.recheckWaitingAgents();
    expect(woken).toEqual([]);

    // Studio recovers first: the order now has a move for the thread, so its queue wakes and
    // delivery moves it. Home itself has not recovered, so nothing reports that it did.
    movable.add("thread-1");
    await gate.recheckWaitingAgents();
    expect(woken).toEqual(["thread-1"]);
    expect(recovered).toEqual([]);
  });

  it("wakes a queue the account order holds only once the order admits its turn, not on quota", async () => {
    const now = T0;
    const woken: string[] = [];
    const gate = new AccountQuotaGate({
      // Studio has plenty of quota; the order holds the thread because Studio would bill.
      readCachedUsage: async () => ({
        fetchedAt: new Date(now).toISOString(),
        providers: [
          makeUsage("claude-studio", [
            { id: "weekly", label: "Weekly", remainingPct: 70, usedPct: 30, resetsAt: null },
          ]),
        ],
      }),
      readHeldThreads: async () => [],
      resolveProviderType: () => "claude",
      onQueueWake: (agentId) => woken.push(agentId),
      now: () => now,
    });
    let admits = false;
    gate.setAccountOrderAdmissionCheck(async () => admits);
    gate.registerWaitingAgent("thread-1", "claude-studio", "claude-opus-4-6", undefined, {
      accountOrder: true,
    });

    await gate.recheckWaitingAgents();
    expect(woken).toEqual([]);

    admits = true;
    await gate.recheckWaitingAgents();
    expect(woken).toEqual(["thread-1"]);
  });

  // A dead sign-in fails every turn, so it holds work whatever the usage reading says.
  it("holds a signed-out account even with quota to spare", async () => {
    const now = T0;
    let signedOut = true;
    const gate = new AccountQuotaGate({
      readCachedUsage: async () => ({
        fetchedAt: new Date(now).toISOString(),
        providers: [
          makeUsage("claude", [
            { id: "weekly", label: "Weekly", remainingPct: 70, usedPct: 30, resetsAt: null },
          ]),
        ],
      }),
      readHeldThreads: async () => [],
      resolveProviderType: (provider) => provider,
      isSignedOut: () => signedOut,
      now: () => now,
    });

    expect(await gate.check("claude", "claude-sonnet")).toEqual({
      allowed: false,
      source: "signed_out",
    });
    signedOut = false;
    expect((await gate.check("claude", "claude-sonnet")).allowed).toBe(true);
  });
});
