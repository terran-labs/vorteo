import { describe, expect, it } from "vitest";
import { bestChoice, rankedRows, rankAccounts } from "./best-account";
import { quotaAccounts, type QuotaAccount } from "./global-quota";
import { LIMIT_OBSERVATION_DETAIL_ID } from "./quota-reading";
import { quotaCellSeries } from "./quota-timeline";
import {
  accountRunway,
  dayTicks,
  formatShortMoment,
  hourTicks,
  modelLimits,
  RUNWAY_HORIZON_MS,
  runwayDescription,
  runwayLabels,
  runwaySummary,
  runwayValue,
  type Runway,
} from "./runway";
import { usageTone } from "./tone";
import type { ProviderUsage, ProviderUsageView } from "./types";
import { windowTone } from "@/usage/tone";

// Mon Nov 2 2026, 1:45 PM in Los Angeles.
const now = Date.parse("2026-11-02T21:45:00.000Z");
const zone = "America/Los_Angeles";
const fetchedAt = new Date(now - 40_000).toISOString();
const sunday8am = "2026-11-08T16:00:00.000Z";
const tuesday1040pm = "2026-11-04T06:40:00.000Z";
const tuesday1036pm = "2026-11-04T06:36:00.000Z";
const tuesday145pm = "2026-11-03T21:45:00.000Z";
const tonight11pm = "2026-11-03T07:00:00.000Z";

function usage(providerId: string, overrides: Partial<ProviderUsage>): ProviderUsage {
  return {
    providerId,
    displayName: providerId,
    status: "available",
    planLabel: null,
    fetchedAt,
    windows: [],
    ...overrides,
  };
}

const installation: ProviderUsage[] = [
  usage("claude-2", {
    displayName: "Claude 2",
    planLabel: "Max 20x",
    windows: [
      { id: "five_hour", label: "Session", remainingPct: 100, resetsAt: null },
      { id: "seven_day", label: "Weekly", remainingPct: 100, resetsAt: sunday8am },
      { id: "seven_day_fable", label: "Weekly · Fable", remainingPct: 100, resetsAt: sunday8am },
    ],
  }),
  usage("codex-1", {
    displayName: "Codex 1",
    planLabel: "Pro",
    windows: [{ id: "weekly", label: "Weekly", remainingPct: 23, resetsAt: tuesday1040pm }],
  }),
  usage("codex-2", {
    displayName: "Codex 2",
    windows: [{ id: "weekly", label: "Weekly", remainingPct: 0, resetsAt: tuesday145pm }],
    balances: [{ id: "credits", label: "Credits", remaining: 4639.78, unit: "credits" }],
  }),
  usage("codex-3", {
    displayName: "Codex 3",
    planLabel: "Pro",
    windows: [{ id: "weekly", label: "Weekly", remainingPct: 0, resetsAt: tuesday1036pm }],
    balances: [{ id: "credits", label: "Credits", remaining: 21021.991, unit: "credits" }],
  }),
  usage("claude-1", {
    displayName: "Claude 1",
    windows: [{ id: "weekly", label: "Weekly", remainingPct: 0, resetsAt: tonight11pm }],
    details: [
      { id: "claude-setup-token", label: "Sign-in", value: "Setup token" },
      { id: LIMIT_OBSERVATION_DETAIL_ID, label: "Source", value: "From last limit message" },
    ],
  }),
];

function view(providers: ProviderUsage[], paceForecast?: boolean): ProviderUsageView {
  return {
    kind: "ready",
    isRefreshing: false,
    payload: { requestId: "test", fetchedAt, providers },
    ...(paceForecast === undefined ? {} : { paceForecast }),
  };
}

function accountsOf(
  providers: ProviderUsage[],
  { paceForecast }: { paceForecast?: boolean } = {},
): Record<string, QuotaAccount> {
  return Object.fromEntries(
    quotaAccounts(view(providers, paceForecast), now).map((account) => [
      account.providerId,
      account,
    ]),
  );
}

const accounts = accountsOf(installation);
const fraction = (iso: string) => (Date.parse(iso) - now) / RUNWAY_HORIZON_MS;

/** The lane as stretches of one state each, ignoring how the level moves inside them. */
function spans(runway: Runway) {
  const merged: { state: string; start: number; end: number }[] = [];
  for (const { state, start, end } of runway.segments) {
    const last = merged[merged.length - 1];
    if (last && last.state === state) last.end = end;
    else merged.push({ state, start, end });
  }
  return merged;
}

const hours = (count: number) => new Date(now + count * 3_600_000).toISOString();

describe("accountRunway", () => {
  it("keeps a full account full and marks its weekly reset as a fresh allowance", () => {
    const runway = accountRunway(accounts["claude-2"]!, now);
    expect(runway.segments).toEqual([
      { state: "capacity", start: 0, end: fraction(sunday8am), from: 100, to: 100, fresh: false },
      { state: "capacity", start: fraction(sunday8am), end: 1, from: 100, to: 100, fresh: true },
    ]);
    expect(runway.events).toEqual([
      {
        kind: "reset",
        at: fraction(sunday8am),
        time: sunday8am,
        window: "Weekly",
        before: "capacity",
        after: "capacity",
      },
    ]);
    // Tied full windows name the earliest known reset, not the unstarted session.
    expect(accounts["claude-2"]!.resetsAt).toBe(sunday8am);
    expect(runwaySummary(accounts["claude-2"]!, runway, now, zone)).toBe(
      "100% left · resets Sun 8:00 AM",
    );
    expect(runwayValue(accounts["claude-2"]!, runway)).toEqual({
      strong: "100%",
      after: " left",
      tone: "default",
    });
    expect(runwayLabels(accounts["claude-2"]!, runway, now, zone)).toEqual([
      { at: fraction(sunday8am), parts: [{ text: "resets Sun 8:00 AM" }] },
    ]);
  });

  it("falls from 23% at the window's pace, turning very low before the reset", () => {
    const runway = accountRunway(accounts["codex-1"]!, now);
    expect(runway.segments.map((segment) => segment.state)).toEqual([
      "low",
      "critical",
      "capacity",
    ]);
    // 77% went in the 135h 5m since the weekly window opened; the same rate runs to the reset.
    const untilReset = Date.parse(tuesday1040pm) - now;
    const elapsed = 7 * 24 * 3_600_000 - untilReset;
    expect(runway.segments[0]).toMatchObject({ start: 0, from: 23, to: 10 });
    expect(runway.segments[1]!.to).toBeCloseTo(23 - (77 * untilReset) / elapsed, 6);
    expect(runway.segments[2]).toMatchObject({ from: 100, to: 100, fresh: true });
    expect(runway.events.map((event) => event.kind)).toEqual(["reset"]);
    expect(runwaySummary(accounts["codex-1"]!, runway, now, zone)).toBe(
      "23% left · resets Tue 10:40 PM",
    );
    expect(runwayValue(accounts["codex-1"]!, runway)).toMatchObject({
      strong: "23%",
      tone: "warning",
    });

    // Nearly out reads in the warning colour as well: red is kept for out.
    const { nearly } = accountsOf([
      usage("nearly", {
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 6, resetsAt: tuesday1040pm }],
      }),
    ]);
    const level = accountRunway(nearly!, now);
    expect(level.state).toBe("critical");
    expect(runwayValue(nearly!, level)).toMatchObject({ strong: "6%", tone: "warning" });
  });

  it("burns down to the daemon's run-out, then is out until the reset", () => {
    const runsOutAt = hours(43.5);
    const { claude: account } = accountsOf([
      usage("claude", {
        windows: [
          { id: "seven_day", label: "Weekly", remainingPct: 54, resetsAt: sunday8am, runsOutAt },
        ],
      }),
    ]);
    const runway = accountRunway(account!, now);
    expect(spans(runway).map((span) => span.state)).toEqual([
      "capacity",
      "low",
      "critical",
      "out",
      "capacity",
    ]);
    expect(runway.segments[0]).toMatchObject({ from: 54, to: 30 });
    expect(runway.events).toMatchObject([
      { kind: "runsOut", time: runsOutAt, before: "critical", after: "out" },
      { kind: "reset", time: sunday8am, before: "out", after: "capacity" },
    ]);
    expect(runway.events[0]!.at).toBeCloseTo(fraction(runsOutAt), 9);
    expect(quotaCellSeries([account!], now)[0]?.summary).toContain("runs out around");
    expect(runwayLabels(account!, runway, now, zone)).toEqual([
      { at: runway.events[0]!.at, parts: [{ text: "runs out ~Wed 9 AM", tone: "warning" }] },
      { at: fraction(sunday8am), parts: [{ text: "back Sun 8:00 AM" }] },
    ]);
  });

  it("burns down at the daemon's forecast and marks its run-out", () => {
    const runsOutAt = hours(43.5);
    const { claude: account } = accountsOf(
      [
        usage("claude", {
          windows: [
            {
              id: "seven_day",
              label: "Weekly",
              remainingPct: 54,
              resetsAt: sunday8am,
              forecast: { pctPerHour: 54 / 43.5, runsOutAt },
            },
          ],
        }),
      ],
      { paceForecast: true },
    );
    expect(account!.windows[0]!.runsOutAt).toBe(runsOutAt);
    expect(account!.attention).toBe(true);
    const runway = accountRunway(account!, now);
    expect(spans(runway).map((span) => span.state)).toEqual([
      "capacity",
      "low",
      "critical",
      "out",
      "capacity",
    ]);
    expect(runway.events[0]).toMatchObject({ kind: "runsOut", time: runsOutAt });
    expect(runwayLabels(account!, runway, now, zone)[0]!.parts[0]!.text).toBe("runs out ~Wed 9 AM");
    // What the row says aloud, and Best now's reason, name the same run-out as the lane.
    expect(runwaySummary(account!, runway, now, zone)).toBe(
      "54% left · runs out ~Wed 9 AM · back Sun 8:00 AM",
    );
  });

  it("follows the forecast's slope when it lasts, whatever the older run-out field says", () => {
    const { claude: account } = accountsOf(
      [
        usage("claude", {
          windows: [
            {
              id: "seven_day",
              label: "Weekly",
              remainingPct: 54,
              resetsAt: sunday8am,
              runsOutAt: hours(43.5),
              forecast: { pctPerHour: 0.1, runsOutAt: null },
            },
          ],
        }),
      ],
      { paceForecast: true },
    );
    expect(account!.windows[0]!.runsOutAt).toBeNull();
    expect(account!.attention).toBe(false);
    const runway = accountRunway(account!, now);
    const untilReset = (Date.parse(sunday8am) - now) / 3_600_000;
    expect(runway.segments[0]!.from).toBe(54);
    expect(runway.segments[0]!.to).toBeCloseTo(54 - 0.1 * untilReset, 6);
    expect(runway.events.map((event) => event.kind)).toEqual(["reset"]);
    expect(runwaySummary(account!, runway, now, zone)).toBe("54% left · resets Sun 8:00 AM");
  });

  it("never draws a run-out for a forecast that lasts, even with little left at the reset", () => {
    const { claude: account } = accountsOf(
      [
        usage("claude", {
          windows: [
            {
              id: "seven_day",
              label: "Weekly",
              remainingPct: 54,
              resetsAt: hours(100),
              forecast: { pctPerHour: 0.537, runsOutAt: null },
            },
          ],
        }),
      ],
      { paceForecast: true },
    );
    const runway = accountRunway(account!, now);
    expect(spans(runway).map((span) => span.state)).not.toContain("out");
    expect(runway.events.map((event) => event.kind)).toEqual(["reset"]);
  });

  it("stays level for a window the forecasting daemon has no pace for", () => {
    const { codex: account } = accountsOf(
      [
        usage("codex", {
          windows: [{ id: "weekly", label: "Weekly", remainingPct: 23, resetsAt: tuesday1040pm }],
        }),
      ],
      { paceForecast: true },
    );
    // Without the capability this window falls at its average since opening.
    expect(accountRunway(account!, now).segments[0]).toMatchObject({ from: 23, to: 23 });
  });

  it("keeps its own pace for a daemon that does not advertise forecasts", () => {
    const { codex: account } = accountsOf([
      usage("codex", {
        windows: [
          {
            id: "weekly",
            label: "Weekly",
            remainingPct: 23,
            resetsAt: tuesday1040pm,
            forecast: { pctPerHour: 0, runsOutAt: null },
          },
        ],
      }),
    ]);
    expect(accountRunway(account!, now).segments[0]).toMatchObject({ from: 23, to: 10 });
  });

  it("stays level when the daemon reports no run-out but the window's average would", () => {
    // 80% used a day into the week would exhaust it; without the daemon's projection the
    // window's length is a guess, so the lane does not invent a run-out.
    const { codex: account } = accountsOf([
      usage("codex", {
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 20, resetsAt: hours(144) }],
      }),
    ]);
    const runway = accountRunway(account!, now);
    expect(runway.segments[0]).toMatchObject({ state: "low", from: 20, to: 20 });
    expect(runway.events.map((event) => event.kind)).toEqual(["reset"]);
  });

  it("keeps a positive fraction available until reset even if it rounds to zero", () => {
    const { claude } = accountsOf([
      usage("claude", {
        windows: [{ id: "five_hour", label: "Session", remainingPct: 0.6, resetsAt: hours(0.01) }],
      }),
    ]);
    const runway = accountRunway(claude!, now);
    expect(runway.events).toMatchObject([{ kind: "reset", before: "critical", after: "capacity" }]);
    expect(spans(runway).map(({ state }) => state)).toEqual(["critical", "capacity"]);
  });

  it("marks only a run-out when a full window resets at the same instant", () => {
    const instant = hours(4);
    const { codex } = accountsOf([
      usage("codex", {
        windows: [
          { id: "session", label: "5-hour", remainingPct: 100, resetsAt: instant },
          {
            id: "weekly",
            label: "Weekly",
            remainingPct: 40,
            runsOutAt: instant,
            resetsAt: hours(42),
          },
        ],
      }),
    ]);
    const runway = accountRunway(codex!, now);
    const simultaneous = runway.events.filter((event) => event.time === instant);
    expect(simultaneous).toMatchObject([{ kind: "runsOut", before: "critical", after: "out" }]);
  });

  it("checks what actually recovers at the end of the week", () => {
    const { claude } = accountsOf([
      usage("claude", {
        windows: [
          { id: "weekly", label: "Weekly", remainingPct: 100, resetsAt: hours(168) },
          { id: "monthly", label: "Monthly", remainingPct: 0, resetsAt: hours(192) },
        ],
      }),
    ]);
    expect(accountRunway(claude!, now).events).toEqual([]);
    const observed = accounts["claude-1"]!;
    const runway = accountRunway(observed, now, Date.parse(tonight11pm) - now);
    expect(runway.events).toMatchObject([{ kind: "reset", after: "unknown" }]);
    expect(runway.returnsAt).toBe(tonight11pm);
  });

  it("uses the active allowance after a stale session has reset", () => {
    const { codex } = accountsOf([
      usage("codex", {
        windows: [
          { id: "session", label: "5-hour", remainingPct: 0, resetsAt: hours(-1) },
          { id: "weekly", label: "Weekly", remainingPct: 78, resetsAt: tuesday1040pm },
        ],
      }),
    ]);
    const runway = accountRunway(codex!, now);
    expect(runwayValue(codex!, runway)?.strong).toBe("78%");
    expect(runwaySummary(codex!, runway, now, zone)).toBe("78% left · resets Tue 10:40 PM");
  });

  it("stays level for a window whose length is not known", () => {
    const { other: account } = accountsOf([
      usage("other", {
        windows: [{ id: "plan", label: "Plan", remainingPct: 60, resetsAt: hours(48) }],
      }),
    ]);
    expect(accountRunway(account!, now).segments[0]).toMatchObject({ from: 60, to: 60 });
  });

  it("draws from prepaid credits while the plan is spent", () => {
    const runway = accountRunway(accounts["codex-2"]!, now);
    expect(spans(runway).map((span) => span.state)).toEqual(["credits", "capacity"]);
    expect(runway).toMatchObject({ state: "credits", returnsAt: tuesday145pm });
    expect(accounts["codex-2"]!.credits).toBe(4639.78);
    expect(runwaySummary(accounts["codex-2"]!, runway, now, zone)).toBe(
      "4,639.78 credits · plan back Tue 1:45 PM",
    );
    expect(runwayValue(accounts["codex-2"]!, runway)).toEqual({
      before: "On credits · ",
      strong: "4,639.78",
      tone: "muted",
    });
    expect(runwayLabels(accounts["codex-2"]!, runway, now, zone)).toEqual([
      { at: fraction(tuesday145pm), parts: [{ text: "plan back Tue 1:45 PM" }] },
    ]);
    expect(runwayDescription(runway, now, RUNWAY_HORIZON_MS, zone)).toBe(
      "prepaid credits until Tue 1:45 PM, then plan capacity",
    );
  });

  it("is out until an observed limit lifts, then unknown without live usage", () => {
    expect(accounts["claude-1"]!.observed).toBe(true);
    const runway = accountRunway(accounts["claude-1"]!, now);
    expect(spans(runway)).toEqual([
      { state: "out", start: 0, end: fraction(tonight11pm) },
      { state: "unknown", start: fraction(tonight11pm), end: 1 },
    ]);
    expect(runwaySummary(accounts["claude-1"]!, runway, now, zone)).toBe("Out until 11:00 PM");
    expect(runwayValue(accounts["claude-1"]!, runway)).toEqual({ strong: "Out", tone: "danger" });
    expect(runwayLabels(accounts["claude-1"]!, runway, now, zone)).toEqual([
      {
        at: fraction(tonight11pm),
        parts: [{ text: "limit lifts 11:00 PM" }, { text: ", then not known", tone: "muted" }],
      },
    ]);
  });

  it("returns to capacity at a reset that falls between whole minutes", () => {
    const resetsAt = new Date(now + 24 * 3_600_000 + 29_500).toISOString();
    const nearby = new Date(now + 24 * 3_600_000 + 5_000).toISOString();
    const { codex: account } = accountsOf([
      usage("codex", {
        windows: [
          { id: "weekly", label: "Weekly", remainingPct: 0, resetsAt },
          { id: "session", label: "5-hour", remainingPct: 50, resetsAt: nearby },
        ],
      }),
    ]);
    const runway = accountRunway(account!, now);
    expect(spans(runway)).toEqual([
      { state: "out", start: 0, end: fraction(resetsAt) },
      { state: "capacity", start: fraction(resetsAt), end: 1 },
    ]);
    expect(runway.events.map((event) => event.at)).toEqual([fraction(resetsAt)]);
  });

  it("keeps the account's lane when one model runs out and names its hourly word and dashed model lane", () => {
    const fable = (overrides: Record<string, unknown>) => ({
      id: "weekly_model_fable",
      label: "Weekly · Fable",
      claudeModelFamily: "fable" as const,
      ...overrides,
    });
    const weekly = (remainingPct: number, extra: Record<string, unknown> = {}) => ({
      id: "seven_day",
      label: "Weekly",
      remainingPct,
      resetsAt: sunday8am,
      ...extra,
    });
    const limitsOf = (windows: ProviderUsage["windows"]) => {
      const { claude } = accountsOf([usage("claude", { windows })]);
      return {
        account: claude!,
        runway: accountRunway(claude!, now),
        limits: modelLimits(claude!, accountRunway(claude!, now), now, zone),
      };
    };
    const gapText = (limits: ReturnType<typeof modelLimits>) => limits.gaps.map((gap) => gap.label);

    // Out now with a known reset: the account keeps its lane; the word and dashed lane say when.
    const out = limitsOf([weekly(54), fable({ remainingPct: 0, resetsAt: tuesday1040pm })]);
    expect(out.runway.state).toBe("capacity");
    expect(runwayValue(out.account, out.runway)).toMatchObject({ strong: "54%", tone: "default" });
    expect(out.limits.chips).toEqual([
      {
        family: "fable",
        text: "Fable out · back Tue 10:40 PM",
        short: "Fable back Tue 10:40 PM",
        tone: "danger",
      },
    ]);
    expect(out.limits.gaps).toMatchObject([
      { start: 0, end: fraction(tuesday1040pm), names: ["Fable"] },
    ]);
    expect(gapText(out.limits)).toEqual(["no Fable until Tue 10:40 PM"]);
    expect(out.limits.models).toHaveLength(1);
    expect(quotaCellSeries([out.account], now)[0]?.models).toHaveLength(1);

    // Low with a forecast run-out: amber word with approximate hour, and stretch starts at run-out.
    const low = limitsOf([
      weekly(80),
      fable({ remainingPct: 6, resetsAt: tuesday1040pm, runsOutAt: tonight11pm }),
    ]);
    expect(low.limits.chips).toEqual([
      {
        family: "fable",
        text: "Fable 6% · out ~11 PM",
        short: "Fable 6% · out ~11 PM",
        tone: "warning",
      },
    ]);
    expect(low.limits.gaps).toMatchObject([
      { start: fraction(tonight11pm), end: fraction(tuesday1040pm) },
    ]);
    expect(gapText(low.limits)).toEqual(["no Fable from ~11 PM to Tue 10:40 PM"]);

    // Out with no reset from Claude: falls back cleanly to "Fable out".
    const unknown = limitsOf([weekly(54), fable({ remainingPct: 0, resetsAt: null })]);
    expect(unknown.limits.chips[0]).toMatchObject({
      text: "Fable out · back not known",
      short: "Fable out",
    });
    expect(unknown.limits.gaps).toMatchObject([{ start: 0, end: 1 }]);
    expect(gapText(unknown.limits)).toEqual(["no Fable, back not known"]);

    // When the account runs out next to the model's stretch, Fable comes back only with it.
    const joined = limitsOf([
      weekly(30, { runsOutAt: tuesday145pm }),
      fable({ remainingPct: 0, resetsAt: tuesday1040pm }),
    ]);
    expect(joined.limits.gaps).toMatchObject([{ start: 0, end: fraction(sunday8am) }]);

    // Two models out over overlapping stretches merge cleanly, least-left / earliest-reset first.
    const both = limitsOf([
      weekly(54),
      fable({ remainingPct: 0, resetsAt: tuesday1040pm }),
      {
        id: "weekly_model_opus",
        label: "Weekly · Opus",
        remainingPct: 0,
        resetsAt: tuesday1036pm,
        claudeModelFamily: "opus",
      },
    ]);
    expect(both.limits.gaps).toMatchObject([
      { start: 0, end: fraction(tuesday1040pm), names: ["Opus", "Fable"] },
    ]);
    expect(both.limits.chips.map((chip) => chip.family)).toEqual(["opus", "fable"]);
    expect(gapText(both.limits)).toEqual(["no Opus or Fable until Tue 10:40 PM"]);

    // Account out while model is fine, or model above account: no chips, no model lines.
    expect(
      limitsOf([
        weekly(0, { resetsAt: tuesday1040pm }),
        fable({ remainingPct: 80, resetsAt: sunday8am }),
      ]).limits,
    ).toMatchObject({ chips: [], gaps: [], models: [] });
    expect(
      limitsOf([weekly(54), fable({ remainingPct: 90, resetsAt: sunday8am })]).limits,
    ).toMatchObject({ chips: [], gaps: [], models: [] });
  });

  it("marks when capacity returns even if two more windows reset 45 seconds apart", () => {
    const { claude } = accountsOf([
      usage("claude", {
        windows: [
          { id: "five_hour", label: "Session", remainingPct: 0, resetsAt: hours(4) },
          { id: "seven_day", label: "Weekly", remainingPct: 100, resetsAt: hours(4 + 45 / 3600) },
          {
            id: "seven_day_opus",
            label: "Opus",
            remainingPct: 100,
            resetsAt: hours(4 + 90 / 3600),
          },
        ],
      }),
    ]);
    const runway = accountRunway(claude!, now);
    expect(runway.events).toMatchObject([
      { kind: "reset", time: hours(4), before: "out", after: "capacity" },
    ]);
    expect(runway.returnsAt).toBe(hours(4));
  });

  it("stays out across the week when nothing says when the limit lifts", () => {
    const { "out-1": account } = accountsOf([
      usage("out-1", { windows: [{ id: "weekly", label: "Weekly", remainingPct: 0 }] }),
    ]);
    const runway = accountRunway(account!, now);
    expect(spans(runway)).toEqual([{ state: "out", start: 0, end: 1 }]);
    expect(runway.events).toEqual([]);
    expect(runwaySummary(account!, runway, now, zone)).toBe("Out of quota");
  });

  it("shows a setup-token account without usage as unknown", () => {
    const { "claude-3": account } = accountsOf([
      usage("claude-3", {
        details: [{ id: "claude-setup-token", label: "Sign-in", value: "Setup token" }],
      }),
    ]);
    const runway = accountRunway(account!, now);
    expect(spans(runway)).toEqual([{ state: "unknown", start: 0, end: 1 }]);
    expect(runwaySummary(account!, runway, now, zone)).toBe("Usage not provided");
    expect(runwayValue(account!, runway)).toBeNull();
    expect(runwayLabels(account!, runway, now, zone)).toEqual([
      { at: 0, parts: [{ text: "Usage not provided", tone: "muted" }] },
    ]);
  });

  it("marks only the resets that change what the account can use, and names each window", () => {
    const sessionReset = hours(3);
    const { codex: account } = accountsOf([
      usage("codex", {
        windows: [
          { id: "session", label: "5-hour", remainingPct: 10, resetsAt: sessionReset },
          { id: "weekly", label: "Weekly", remainingPct: 40, resetsAt: tuesday1040pm },
          { id: "code_review", label: "Code review", remainingPct: 0, resetsAt: sunday8am },
        ],
      }),
    ]);
    const runway = accountRunway(account!, now);
    // The session binds for three hours; the weekly window then falls into the warning range.
    expect(spans(runway).map((span) => span.state)).toEqual(["low", "capacity", "low", "capacity"]);
    expect(runway.events.map(({ at, window }) => ({ at, window }))).toEqual([
      { at: fraction(sessionReset), window: "5-hour" },
      { at: fraction(tuesday1040pm), window: "Weekly" },
    ]);
    expect(runwayLabels(account!, runway, now, zone).map((label) => label.parts[0]!.text)).toEqual([
      "5-hour resets 4:45 PM",
      "Weekly resets Tue 10:40 PM",
    ]);
    expect(account).toMatchObject({ remaining: 10, resetsAt: sessionReset });

    // A short window with more left than the weekly one resets without changing anything.
    const { quiet } = accountsOf([
      usage("quiet", {
        windows: [
          { id: "session", label: "5-hour", remainingPct: 81, resetsAt: hours(4.5) },
          { id: "weekly", label: "Weekly", remainingPct: 56, resetsAt: tuesday1040pm },
        ],
      }),
    ]);
    expect(accountRunway(quiet!, now).events.map((event) => event.window)).toEqual(["Weekly"]);
  });

  it("leaves a disconnected account's lane unknown", () => {
    const { codex: account } = accountsOf([
      usage("codex", {
        authRecovery: { instructions: "Sign in again." },
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 60, resetsAt: tuesday1040pm }],
      }),
    ]);
    const runway = accountRunway(account!, now);
    expect(spans(runway)).toEqual([{ state: "unknown", start: 0, end: 1 }]);
    expect(runwaySummary(account!, runway, now)).toBe("Account disconnected");
  });

  it("points past the week when the only reset is further out", () => {
    const { budget: account } = accountsOf([
      usage("budget", {
        windows: [],
        balances: [
          {
            id: "month",
            label: "Monthly budget",
            unit: "usd",
            remaining: 72,
            limit: 100,
            resetsAt: "2026-11-21T08:00:00.000Z",
          },
        ],
      }),
    ]);
    const runway = accountRunway(account!, now);
    expect(runway.events).toEqual([]);
    expect(runwayLabels(account!, runway, now, zone)).toEqual([
      { at: 1, parts: [{ text: "resets Nov 21" }] },
    ]);
  });
});

describe("Best now", () => {
  it("ranks plan capacity, then credits returning soonest, then out", () => {
    const rows = rankedRows(Object.values(accounts), now);
    expect(rows.map((row) => row.account.providerId)).toEqual([
      "claude-2",
      "codex-1",
      "codex-2",
      "codex-3",
      "claude-1",
    ]);
    const choice = bestChoice(rows, now, zone);
    expect(choice).toMatchObject({
      waiting: false,
      best: { reason: "Full on every window · resets Sun 8:00 AM" },
      next: { reason: "23% left · resets Tue 10:40 PM" },
    });
    expect(choice?.best.account.providerId).toBe("claude-2");
    expect(choice?.next?.account.providerId).toBe("codex-1");
  });

  it("prefers measured capacity when another account's only reading has expired", () => {
    const { expired, live } = accountsOf([
      usage("expired", {
        windows: [{ id: "session", label: "5-hour", remainingPct: 0, resetsAt: hours(-1) }],
      }),
      usage("live", {
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 80, resetsAt: hours(42) }],
      }),
    ]);
    const choice = bestChoice(rankedRows([expired!, live!], now), now, zone);
    expect(choice?.best.account.providerId).toBe("live");
    expect(choice?.next?.runway.state).toBe("unknown");
    expect(quotaCellSeries([expired!, live!], now).map((cell) => cell.key)).toEqual(["live"]);
  });

  it("prefers the earlier reset between equal accounts, because that capacity expires first", () => {
    const { early, late } = accountsOf([
      usage("late", {
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 80, resetsAt: sunday8am }],
      }),
      usage("early", {
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 80, resetsAt: tuesday1040pm }],
      }),
    ]);
    const ranked = rankAccounts(
      [late!, early!].map((account) => ({ account, runway: accountRunway(account, now) })),
    );
    expect(ranked.map((entry) => entry.account.providerId)).toEqual(["early", "late"]);
  });

  it("leaves out accounts needing sign-in and lists them first among rows", () => {
    const signedOut = accountsOf([
      usage("codex-9", {
        authRecovery: { instructions: "Sign in again." },
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 100, resetsAt: sunday8am }],
      }),
    ])["codex-9"]!;
    const rows = rankedRows([accounts["codex-1"]!, signedOut, accounts["claude-1"]!], now);
    expect(rows.map((row) => row.account.providerId)).toEqual(["codex-9", "codex-1", "claude-1"]);
    const choice = bestChoice(rows, now, zone);
    expect(choice?.best.account.providerId).toBe("codex-1");
    // An account that is out is never offered as the runner-up.
    expect(choice?.next).toBeNull();
  });

  it("names the account back first when everything is out", () => {
    const later = accountsOf([
      usage("claude-4", {
        windows: [{ id: "seven_day", label: "Weekly", remainingPct: 0, resetsAt: sunday8am }],
      }),
    ])["claude-4"]!;
    const choice = bestChoice(rankedRows([later, accounts["claude-1"]!], now), now, zone);
    expect(choice).toMatchObject({ waiting: true, best: { reason: "Out until 11:00 PM" } });
  });

  it("offers no choice for a single account", () => {
    expect(bestChoice(rankedRows([accounts["codex-1"]!], now), now)).toBeNull();
  });
});

describe("usage bars", () => {
  it("read nearly out in amber and keep red for nothing left", () => {
    expect(usageTone(40)).toBe("default");
    expect(usageTone(75)).toBe("warning");
    expect(usageTone(94)).toBe("warning");
    expect(usageTone(100)).toBe("danger");
    // A source's red that its percentage explains reads amber; only an empty window is red.
    expect(usageTone(94, "danger")).toBe("warning");
    expect(usageTone(100, "ok")).toBe("danger");
    // A source's red that its percentage does not explain, such as a blocked status, stays red.
    expect(usageTone(50, "danger")).toBe("danger");
    // The usage cards in a thread follow the same rule.
    expect(windowTone({ id: "weekly", label: "Weekly", usedPct: 94 })).toBe("warning");
    expect(windowTone({ id: "weekly", label: "Weekly", remainingPct: 0 })).toBe("danger");
  });
});

describe("time labels", () => {
  it("drops the weekday for a moment later today", () => {
    expect(formatShortMoment(tonight11pm, now, zone)).toBe("11:00 PM");
    expect(formatShortMoment(tuesday1040pm, now, zone)).toBe("Tue 10:40 PM");
    expect(formatShortMoment(null, now, zone)).toBeNull();
  });

  it("rounds a projection to the nearest local hour in a fractional-offset zone", () => {
    const at = "2026-11-03T14:55:00.000Z";
    expect(formatShortMoment(at, now, "Asia/Kathmandu", { approximate: true })).toBe("9 PM");
  });

  it("ticks at each local midnight inside the week", () => {
    const ticks = dayTicks(now);
    expect(ticks.length).toBeGreaterThanOrEqual(6);
    expect(ticks.length).toBeLessThanOrEqual(7);
    for (const tick of ticks) {
      const at = new Date(now + tick.at * RUNWAY_HORIZON_MS);
      expect([at.getHours(), at.getMinutes()]).toEqual([0, 0]);
      expect(tick.at).toBeGreaterThan(0);
      expect(tick.at).toBeLessThan(1);
      // Labels sit mid-day, about half a day after the midnight.
      expect((tick.center - tick.at) * 14).toBeCloseTo(1, 1);
    }
  });

  it("ticks at each clock hour of a six-hour lane, with lighter marks between", () => {
    const horizon = 6 * 60 * 60 * 1000;
    // 1:45 PM: the lane runs 10:45 AM to 4:45 PM, so six hours and six half hours fall inside.
    const ticks = hourTicks(now, horizon, 0.5, 30);
    const marks = ticks.filter((tick) => !tick.minor);
    expect(marks.length).toBe(6);
    expect(ticks.length).toBe(12);
    for (const tick of ticks) {
      const at = new Date(now - horizon / 2 + tick.at * horizon);
      expect(at.getMinutes()).toBe(tick.minor ? 30 : 0);
      expect(tick.at).toBeGreaterThan(0);
      expect(tick.at).toBeLessThan(1);
    }
    // Now, at a quarter to the hour, sits a quarter hour before the fourth hour mark.
    expect((marks[3]!.at - 0.5) * 6).toBeCloseTo(0.25, 5);
  });
});
