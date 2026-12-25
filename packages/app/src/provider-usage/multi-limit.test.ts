import { describe, expect, it } from "vitest";
import type { AccountOrderStatus } from "@getpaseo/protocol/account-order";
import type { QuotaAccount } from "./global-quota";
import { deriveAccountMultiLimit, deriveProfileRouteSummary } from "./multi-limit";
import { accountRunway } from "./runway";

const NOW = Date.parse("2026-12-15T20:00:00Z");
const IN_2H = new Date(NOW + 2 * 60 * 60 * 1000).toISOString();
const IN_4D = new Date(NOW + 4 * 24 * 60 * 60 * 1000).toISOString();

function makeAccount(overrides: Partial<QuotaAccount> = {}): QuotaAccount {
  return {
    providerId: "claude-shop",
    name: "Shop",
    plan: "Max 20x",
    source: null,
    running: 0,
    windows: [],
    balances: [],
    details: [],
    remaining: 84,
    resetsAt: IN_4D,
    credits: null,
    observed: false,
    status: null,
    failing: false,
    disconnected: false,
    fetchedAt: new Date(NOW).toISOString(),
    attention: false,
    ...overrides,
  };
}

describe("deriveAccountMultiLimit", () => {
  it("stays quiet when both 5-hour and 7-day windows are healthy", () => {
    const account = makeAccount({
      windows: [
        {
          id: "five_hour",
          label: "5-hour",
          remaining: 88,
          resetsAt: IN_2H,
          runsOutAt: null,
          pace: 0,
          separate: false,
          limiting: false,
          tone: null,
          history: [],
        },
        {
          id: "seven_day",
          label: "Weekly",
          remaining: 84,
          resetsAt: IN_4D,
          runsOutAt: null,
          pace: 0,
          separate: false,
          limiting: true,
          tone: null,
          history: [],
        },
      ],
    });
    const result = deriveAccountMultiLimit(account, accountRunway(account, NOW), NOW, {
      timeZone: "UTC",
    });
    expect(result.kind).toBe("quiet");
    expect(result.quietText).toBe("84% left");
    expect(result.quietTone).toBe("default");
    expect(result.burstNotch).toBeNull();
  });

  it("splits 5-hour burst vs 7-day weekly with a burst notch when 5-hour is low", () => {
    const account = makeAccount({
      remaining: 12,
      windows: [
        {
          id: "five_hour",
          label: "5-hour",
          remaining: 12,
          resetsAt: IN_2H,
          runsOutAt: null,
          pace: 0,
          separate: false,
          limiting: true,
          tone: null,
          history: [],
        },
        {
          id: "seven_day",
          label: "Weekly",
          remaining: 82,
          resetsAt: IN_4D,
          runsOutAt: null,
          pace: 0,
          separate: false,
          limiting: false,
          tone: null,
          history: [],
        },
      ],
    });
    const result = deriveAccountMultiLimit(account, accountRunway(account, NOW), NOW, {
      timeZone: "UTC",
    });
    expect(result.kind).toBe("dual");
    expect(result.burst).toMatchObject({ tag: "5h", pctText: "12%", tone: "warning" });
    expect(result.weekly).toMatchObject({ tag: "7d", pctText: "82%", tone: "default" });
    expect(result.burstNotch).not.toBeNull();
    expect(result.burstNotch?.tone).toBe("warning");
    expect(result.tooltipDescription).toContain("5-hour 12% left");
    expect(result.tooltipDescription).toContain("Weekly 82% left");
  });

  it("distinguishes an exhausted 5-hour burst from a weekly outage", () => {
    const account = makeAccount({
      remaining: 0,
      windows: [
        {
          id: "five_hour",
          label: "5-hour",
          remaining: 0,
          resetsAt: IN_2H,
          runsOutAt: null,
          pace: 0,
          separate: false,
          limiting: true,
          tone: null,
          history: [],
        },
        {
          id: "seven_day",
          label: "Weekly",
          remaining: 78,
          resetsAt: IN_4D,
          runsOutAt: null,
          pace: 0,
          separate: false,
          limiting: false,
          tone: null,
          history: [],
        },
      ],
    });
    const result = deriveAccountMultiLimit(account, accountRunway(account, NOW), NOW, {
      timeZone: "UTC",
    });
    expect(result.kind).toBe("dual");
    expect(result.burst).toMatchObject({ tag: "5h", pctText: "0%", tone: "danger" });
    expect(result.weekly).toMatchObject({ tag: "7d", pctText: "78%", tone: "default" });
    expect(result.burstNotch?.tone).toBe("danger");
  });

  it("shows neither out nor available for a model limit a reset may have cleared", () => {
    const window = { resetsAt: IN_4D, runsOutAt: null, pace: 0, separate: false, history: [] };
    const account = makeAccount({
      remaining: 100,
      updating: true,
      windows: [
        {
          ...window,
          id: "weekly",
          label: "Weekly",
          remaining: 100,
          limiting: false,
          tone: null,
          updating: true,
        },
        {
          ...window,
          id: "weekly_model_fable",
          label: "Weekly · Fable",
          remaining: null,
          modelFamily: "fable",
          limiting: false,
          tone: null,
          updating: true,
        },
      ],
    });
    const result = deriveAccountMultiLimit(account, accountRunway(account, NOW), NOW, {
      timeZone: "UTC",
      activeModelId: "claude-fable-5-2",
    });
    expect(result.kind).toBe("quiet");
    expect(result.modelCap).toMatchObject({ family: "fable", tone: "muted" });
  });

  it("surfaces a model-specific cap like Fable beside the account limit", () => {
    const account = makeAccount({
      windows: [
        {
          id: "seven_day",
          label: "Weekly",
          remaining: 84,
          resetsAt: IN_4D,
          runsOutAt: null,
          pace: 0,
          separate: false,
          limiting: true,
          tone: null,
          history: [],
        },
        {
          id: "seven_day_fable",
          label: "Weekly · Fable",
          remaining: 6,
          resetsAt: IN_4D,
          runsOutAt: IN_2H,
          pace: 6 / (2 * 60 * 60 * 1000),
          separate: false,
          modelFamily: "fable",
          limiting: false,
          tone: null,
          history: [],
        },
      ],
    });
    const result = deriveAccountMultiLimit(account, accountRunway(account, NOW), NOW, {
      timeZone: "UTC",
    });
    expect(result.kind).toBe("quiet");
    expect(result.modelCap).toMatchObject({
      family: "fable",
      name: "Fable",
      valueText: "Fable 6%",
      tone: "warning",
    });
  });

  it("renders capped USD credit balances and exhausted-plan prepaid credits", () => {
    const ultraUsd = makeAccount({
      providerId: "gateway-redwood",
      name: "Redwood Gateway",
      windows: [],
      balances: [
        {
          id: "cycle-usd",
          label: "Cycle budget",
          unit: "usd",
          remaining: 142,
          limit: 200,
          resetsAt: IN_4D,
        },
      ],
    });
    const usdResult = deriveAccountMultiLimit(ultraUsd, accountRunway(ultraUsd, NOW), NOW, {
      timeZone: "UTC",
    });
    expect(usdResult.kind).toBe("credits");
    expect(usdResult.creditsText).toBe("$142/$200");
    expect(usdResult.creditsTone).toBe("default");

    const prepaid = makeAccount({
      providerId: "codex-yard",
      name: "Yard",
      remaining: 0,
      credits: 4639,
      windows: [
        {
          id: "seven_day",
          label: "Weekly",
          remaining: 0,
          resetsAt: IN_4D,
          runsOutAt: null,
          pace: 0,
          separate: false,
          limiting: true,
          tone: null,
          history: [],
        },
      ],
      balances: [
        {
          id: "prepaid",
          label: "Prepaid credits",
          unit: "credits",
          remaining: 4639,
          limit: null,
          resetsAt: null,
        },
      ],
    });
    const creditResult = deriveAccountMultiLimit(prepaid, accountRunway(prepaid, NOW), NOW, {
      timeZone: "UTC",
    });
    expect(creditResult.kind).toBe("credits");
    expect(creditResult.creditsText).toBe("4,639 cr");
  });

  it("marks full weekly exhaustion as out with its return moment", () => {
    const outAccount = makeAccount({
      remaining: 0,
      windows: [
        {
          id: "seven_day",
          label: "Weekly",
          remaining: 0,
          resetsAt: IN_4D,
          runsOutAt: null,
          pace: 0,
          separate: false,
          limiting: true,
          tone: null,
          history: [],
        },
      ],
    });
    const result = deriveAccountMultiLimit(outAccount, accountRunway(outAccount, NOW), NOW, {
      timeZone: "UTC",
    });
    expect(result.kind).toBe("out");
    expect(result.tooltipDescription).toMatch(/^Out until /);
    expect(result.outUntil).toBeTruthy();
    expect(result.tooltipDescription).toContain(`Out until ${result.outUntil}`);
  });
});

describe("deriveProfileRouteSummary", () => {
  const shop = makeAccount({
    providerId: "claude-shop",
    name: "Shop",
    remaining: 12,
    windows: [
      {
        id: "five_hour",
        label: "5-hour",
        remaining: 12,
        resetsAt: IN_2H,
        runsOutAt: null,
        pace: 0,
        separate: false,
        limiting: true,
        tone: null,
        history: [],
      },
      {
        id: "seven_day",
        label: "Weekly",
        remaining: 82,
        resetsAt: IN_4D,
        runsOutAt: null,
        pace: 0,
        separate: false,
        limiting: false,
        tone: null,
        history: [],
      },
    ],
  });
  const jobsite = makeAccount({
    providerId: "claude-jobsite",
    name: "Jobsite",
    remaining: 91,
    windows: [
      {
        id: "seven_day",
        label: "Weekly",
        remaining: 91,
        resetsAt: IN_4D,
        runsOutAt: null,
        pace: 0,
        separate: false,
        limiting: true,
        tone: null,
        history: [],
      },
    ],
  });

  it("pairs this profile's active account with the next rollover account when moves are on", () => {
    const orderStatus: AccountOrderStatus = {
      enabled: true,
      model: "fixture-model",
      now: null,
      next: null,
      rows: [
        {
          account: "claude-shop",
          providerId: "claude-shop",
          movable: true,
          eligible: true,
          threads: 2,
          heldOff: 0,
          remainingPct: 12,
          reason: "ok",
          resetsAt: null,
        },
        {
          account: "claude-jobsite",
          providerId: "claude-jobsite",
          movable: true,
          eligible: true,
          threads: 0,
          heldOff: 0,
          remainingPct: 91,
          reason: "ok",
          resetsAt: null,
        },
      ],
    };
    const route = deriveProfileRouteSummary({
      accounts: [shop, jobsite],
      currentProviderId: "claude-shop",
      orderStatus,
      now: NOW,
      timeZone: "UTC",
    });
    expect(route?.activeAccountName).toBe("Shop");
    expect(route?.multiLimit?.kind).toBe("dual");
    expect(route?.next).toMatchObject({ kind: "account", name: "Jobsite" });
    expect(route?.orderFamilyId).toBe("claude");
  });

  it("shows waiting with earliest return time when every account in the order is out", () => {
    const orderStatus: AccountOrderStatus = {
      enabled: true,
      model: "fixture-model",
      now: null,
      next: null,
      rows: [
        {
          account: "claude-shop",
          providerId: "claude-shop",
          movable: true,
          eligible: false,
          threads: 2,
          heldOff: 0,
          remainingPct: 0,
          reason: "out",
          resetsAt: IN_2H,
        },
        {
          account: "claude-jobsite",
          providerId: "claude-jobsite",
          movable: true,
          eligible: false,
          threads: 0,
          heldOff: 0,
          remainingPct: 0,
          reason: "out",
          resetsAt: IN_4D,
        },
      ],
    };
    const route = deriveProfileRouteSummary({
      accounts: [shop, jobsite],
      currentProviderId: "claude-shop",
      orderStatus,
      quotaPaused: true,
      now: NOW,
      timeZone: "UTC",
    });
    expect(route?.next?.kind).toBe("waiting");
    expect(route?.next && "until" in route.next ? route.next.until : null).toBeTruthy();
  });
});
