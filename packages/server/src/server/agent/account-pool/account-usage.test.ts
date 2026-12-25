import { describe, expect, it } from "vitest";
import {
  MutableDaemonConfigSchema,
  type ProviderUsage,
  type ProviderUsageWindow,
} from "@getpaseo/protocol/messages";
import { summarizeAccountUsage } from "./account-usage.js";

const nowMs = Date.parse("2026-01-07T12:00:00Z");
const fetchedAt = new Date(nowMs).toISOString();
const nearReset = "2026-01-07T12:05:00.000Z";
const laterReset = "2026-01-09T12:00:00.000Z";

function reading(providerId: string, windows: ProviderUsageWindow[]): ProviderUsage {
  return { providerId, displayName: "Fixture", status: "available", planLabel: null, windows };
}

function weekly(usedPct: number, resetsAt = laterReset): ProviderUsageWindow {
  return { id: "weekly", label: "Weekly", usedPct, resetsAt };
}

describe("get_account_usage quota aggregation", () => {
  const defaultSettings = MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: true } });
  function report(provider: ProviderUsage) {
    return summarizeAccountUsage({
      accountIds: [provider.providerId],
      settings: defaultSettings,
      nowMs,
      snapshot: { fetchedAt, providers: [provider] },
    });
  }

  it("keeps Gemini usable when Claude via Google has exhausted its week", () => {
    const result = report(
      reading("antigravity", [
        { ...weekly(30), antigravityModelGroup: "gemini" },
        { ...weekly(100), antigravityModelGroup: "third_party" },
      ]),
    );
    for (const rows of [result.accounts, result.pools]) {
      expect(rows).toMatchObject([
        { modelGroup: "gemini", status: "ok", weeklyHeadroomPct: 70 },
        { modelGroup: "third_party", status: "out", weeklyHeadroomPct: 0 },
      ]);
    }
  });

  it("fails closed for unmeasured weeks on both accounts and pools", () => {
    for (const provider of [
      reading("kimi", [{ id: "5h", label: "5-hour", usedPct: 20 }]),
      reading("gateway-account-test", [weekly(1)]),
    ]) {
      const result = report(provider);
      for (const row of [...result.accounts, ...result.pools]) expect(row.status).toBe("unknown");
    }
  });

  it("reports signed-out accounts and their pools as unknown", () => {
    const signedOutReading = {
      ...reading("claude", [weekly(20)]),
      signedOutSince: fetchedAt,
      authRecovery: { instructions: "Sign in again." },
    };
    const result = report(signedOutReading);
    const signedOut = {
      status: "unknown",
      reason: "signed_out",
      weekly: null,
      weeklyHeadroomPct: null,
    };

    expect(result.accounts).toMatchObject([signedOut]);
    expect(result.pools).toMatchObject([signedOut]);
  });

  it("reports age and distinguishes stale readings from limit messages", () => {
    const stale = report({
      ...reading("codex", [weekly(1)]),
      fetchedAt: new Date(nowMs - 900_000).toISOString(),
    });
    const google = {
      ...reading("antigravity", [{ ...weekly(20), antigravityModelGroup: "gemini" }]),
      fetchedAt: new Date(nowMs - 360_000).toISOString(),
    };
    expect(report(google).accounts[0]).toMatchObject({ ageMs: 360_000, status: "ok" });
    expect(
      report({ ...google, fetchedAt: new Date(nowMs - 376_000).toISOString() }).accounts[0],
    ).toMatchObject({ reason: "stale", status: "unknown" });
    // An old reading keeps its numbers, marked stale, and still does not vouch for the account.
    expect(stale.accounts[0]).toMatchObject({
      ageMs: 900_000,
      reason: "stale",
      status: "unknown",
      stale: true,
      weeklyHeadroomPct: 99,
    });
    // A refused usage check does not age the reading before it, until that is too old itself.
    const throttled = (ageMs: number) =>
      report({
        ...reading("claude", [
          weekly(75),
          { ...weekly(100), id: "weekly_model_fable", claudeModelFamily: "fable" },
        ]),
        fetchedAt: new Date(nowMs - ageMs).toISOString(),
        details: [{ id: "claude-rate-limited", label: "Updates", value: "fixture" }],
      });
    const recent = throttled(120_000);
    for (const row of [recent.accounts[0], recent.pools[0]])
      expect(row).toMatchObject({
        status: "ok",
        stale: false,
        ageMs: 120_000,
        weeklyHeadroomPct: 25,
      });
    expect(recent.accounts[0]?.modelCaps).toMatchObject([
      { modelFamily: "fable", utilizationPct: 100 },
    ]);
    expect(throttled(900_000).accounts[0]).toMatchObject({
      status: "unknown",
      reason: "rate_limited",
      stale: true,
      weeklyHeadroomPct: 25,
    });
    const observed = report({
      ...reading("claude", [weekly(100)]),
      details: [{ id: "claude-limit-observation", label: "Source", value: "fixture" }],
    });
    expect(observed.accounts[0]).toMatchObject({ ageMs: 0, source: "from_limit_message" });
  });

  it("reports active holds alongside lagging readings and scopes Google holds", () => {
    const input = {
      accountIds: ["antigravity"],
      settings: defaultSettings,
      nowMs,
      snapshot: {
        fetchedAt,
        providers: [
          reading("antigravity", [
            { ...weekly(10), antigravityModelGroup: "gemini" },
            { ...weekly(10), antigravityModelGroup: "third_party" },
          ]),
        ],
      },
      limits: new Map([["antigravity", { thirdParty: laterReset }]]),
    };
    const result = summarizeAccountUsage(input);
    for (const rows of [result.accounts, result.pools])
      expect(rows).toMatchObject([
        { holdUntil: null, status: "ok" },
        { holdUntil: laterReset, status: "out" },
      ]);
    expect(
      summarizeAccountUsage({ ...input, limits: new Map([["antigravity", nearReset]]) }).pools[0],
    ).toMatchObject({ holdUntil: nearReset, status: "waiting" });

    // A hold on one Claude model family is that family's cap, not a hold on the account.
    const claude = summarizeAccountUsage({
      accountIds: ["claude"],
      settings: defaultSettings,
      nowMs,
      snapshot: { fetchedAt, providers: [reading("claude", [weekly(75)])] },
      limits: new Map([["claude", { claudeFamilies: { fable: laterReset } }]]),
    });
    expect(claude.pools).toMatchObject([{ holdUntil: null, status: "ok" }]);
    expect(claude.accounts).toMatchObject([
      {
        holdUntil: null,
        status: "ok",
        reason: "model_cap",
        stale: false,
        weeklyHeadroomPct: 25,
        modelCaps: [
          { modelFamily: "fable", utilizationPct: 100, resetsAt: laterReset, source: "usage_hold" },
        ],
      },
    ]);
  });

  it("reports exhaustion even when only the five-hour window is measured", () => {
    const result = report(
      reading("kimi", [
        {
          id: "5h",
          label: "5-hour",
          lengthMs: 5 * 60 * 60 * 1000,
          usedPct: 100,
          resetsAt: "2026-01-07T15:00:00Z",
        },
      ]),
    );
    expect(result.accounts[0]).toMatchObject({ status: "out", weekly: null });
  });

  it("does not infer a prepaid allowance from a Claude account", () => {
    expect(report(reading("claude", []))).not.toHaveProperty("claudeUltraCredits");
  });

  it("draws no line below 100% and uses the least headroom across account aliases", () => {
    const alias = {
      extends: "claude",
      installationAccountId: "00000000-0000-4000-8000-000000000000",
    };
    const settings = MutableDaemonConfigSchema.parse({
      mcp: { injectIntoAgents: true },
      providers: {
        claude: { installationAccountId: alias.installationAccountId },
        "claude-alt": alias,
      },
    });
    const providers = [
      reading("claude", [weekly(84.9)]),
      reading("claude-alt", [weekly(85)]),
      reading("codex", [weekly(85.1)]),
    ];
    const input = {
      accountIds: ["claude", "claude-alt", "codex"],
      settings,
      nowMs,
      snapshot: { fetchedAt, providers },
    };
    const usage = summarizeAccountUsage(input);
    // 84.9, 85 and 85.1 percent are all usable; nothing flags them.
    expect(usage.accounts.map(({ status }) => status)).toEqual(["ok", "ok", "ok"]);
    expect(usage.accounts.map(({ reason }) => reason)).toEqual([null, null, null]);
    expect(JSON.stringify(usage)).not.toContain("softStop");
    expect(usage.pools).toMatchObject([
      {
        provider: "claude",
        accountIds: ["claude", "claude-alt"],
        weeklyHeadroomPct: 15,
      },
      {
        provider: "codex",
        accountIds: ["codex"],
        weekly: { utilizationPct: 85.1 },
      },
    ]);

    const filtered = summarizeAccountUsage({ ...input, provider: "claude", accountId: "claude" });
    expect(filtered.accounts.map(({ accountId }) => accountId)).toEqual(["claude"]);
    expect(filtered.pools).toEqual([usage.pools[0]]);
  });

  it("keeps Gemini and third-party pools separate and fails closed on stale or missing readings", () => {
    const settings = MutableDaemonConfigSchema.parse({
      mcp: { injectIntoAgents: true },
      providers: {
        "codex-stale": { extends: "codex" },
        "codex-reset": { extends: "codex" },
      },
    });
    const snapshot = {
      fetchedAt,
      providers: [
        reading("antigravity", [
          { ...weekly(100, nearReset), antigravityModelGroup: "gemini" },
          { ...weekly(5), antigravityModelGroup: "third_party" },
          { id: "5h", label: "5-hour", usedPct: 20, antigravityModelGroup: "third_party" },
        ]),
        reading("codex", [weekly(100)]),
        { ...reading("codex-stale", [weekly(85)]), fetchedAt: "2026-01-07T11:45:00.000Z" },
        reading("codex-reset", [weekly(100, fetchedAt)]),
      ],
    };
    const usage = summarizeAccountUsage({
      accountIds: ["antigravity", "codex", "codex-stale", "codex-reset", "claude"],
      settings,
      nowMs,
      snapshot,
    });
    expect(usage.pools.slice(0, 3)).toMatchObject([
      { modelGroup: "gemini", status: "waiting", weekly: { resetsAt: nearReset } },
      {
        modelGroup: "third_party",
        status: "ok",
        fiveHour: { utilizationPct: 20 },
      },
      { provider: "codex", status: "out" },
    ]);
    // The stale reading keeps its last known numbers; none of the three vouches for its account.
    expect(usage.accounts.slice(3)).toMatchObject([
      { status: "unknown", reason: "stale", stale: true, weeklyHeadroomPct: 15 },
      { status: "unknown", weekly: null, weeklyHeadroomPct: null },
      { status: "unknown", weekly: null, weeklyHeadroomPct: null },
    ]);
  });

  it("reports model quota and verified balances without exposing raw usage metadata", () => {
    const settings = MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: true } });
    const privateMarker = "UNSHARED_FIXTURE";
    const claude = reading("claude", [
      weekly(30),
      {
        ...weekly(87),
        id: privateMarker,
        label: privateMarker,
        lengthMs: 604800000,
        claudeModelFamily: "fable",
      },
    ]);
    const codex = reading("codex", [weekly(20)]);
    const usage = summarizeAccountUsage({
      accountIds: ["claude", "codex", "cursor"],
      settings,
      nowMs,
      snapshot: {
        fetchedAt,
        providers: [
          {
            ...claude,
            displayName: privateMarker,
            error: privateMarker,
            planLabel: privateMarker,
            details: [{ id: privateMarker, label: privateMarker, value: privateMarker }],
          },
          {
            ...codex,
            balances: [{ id: "credits", label: privateMarker, unit: "credits", remaining: 42 }],
          },
          {
            ...reading("cursor", []),
            balances: [{ id: "plan_usage", label: privateMarker, unit: "usd", remaining: 25 }],
          },
        ],
      },
    });
    expect(usage.accounts).toMatchObject([
      {
        modelCaps: [{ modelFamily: "fable", utilizationPct: 87, resetsAt: laterReset }],
        credits: { status: "unavailable" },
      },
      { credits: { status: "available", unit: "credits", remaining: 42 } },
      {
        credits: { status: "unavailable" },
        planAllowance: { id: "plan_usage", unit: "usd", remaining: 25 },
      },
    ]);

    expect(JSON.stringify(usage)).not.toContain(privateMarker);
  });
});
