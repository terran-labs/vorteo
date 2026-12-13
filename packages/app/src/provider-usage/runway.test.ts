import { describe, expect, it } from "vitest";
import { bestChoice, rankedRows, rankAccounts } from "./best-account";
import { quotaAccounts, type QuotaAccount } from "./global-quota";
import { LIMIT_OBSERVATION_DETAIL_ID } from "./quota-reading";
import { quotaCellSeries } from "./quota-timeline";
import {
  accountRunway,
  dayTicks,
  formatShortMoment,
  RUNWAY_HORIZON_MS,
  layoutLaneLabels,
  runwayDescription,
  runwayLabels,
  runwaySummary,
  runwayValue,
  type Runway,
} from "./runway";
import type { ProviderUsage, ProviderUsageView } from "./types";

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

function view(providers: ProviderUsage[]): ProviderUsageView {
  return {
    kind: "ready",
    isRefreshing: false,
    payload: { requestId: "test", fetchedAt, providers },
  };
}

function accountsOf(providers: ProviderUsage[]): Record<string, QuotaAccount> {
  return Object.fromEntries(
    quotaAccounts(view(providers), now).map((account) => [account.providerId, account]),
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
      { at: runway.events[0]!.at, parts: [{ text: "runs out ~Wed 9 AM", tone: "danger" }] },
      { at: fraction(sunday8am), parts: [{ text: "back Sun 8:00 AM" }] },
    ]);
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

describe("lane labels", () => {
  const overlaps = (boxes: { left: number; width: number }[]) =>
    boxes.some(
      (box, index) => index > 0 && box.left < boxes[index - 1]!.left + boxes[index - 1]!.width,
    );

  it("centres a label under its mark and slides it inward at either edge", () => {
    expect(layoutLaneLabels([{ x: 130, width: 80 }], 260)).toEqual([
      { left: 90, width: 80, items: [0] },
    ]);
    expect(layoutLaneLabels([{ x: 4, width: 80 }], 260)[0]!.left).toBe(0);
    expect(layoutLaneLabels([{ x: 258, width: 80 }], 260)[0]!.left).toBe(180);
  });

  it("spreads two labels apart before giving up their own marks", () => {
    const boxes = layoutLaneLabels(
      [
        { x: 110, width: 90 },
        { x: 150, width: 90 },
      ],
      260,
    );
    expect(boxes.map((box) => box.items)).toEqual([[0], [1]]);
    expect(overlaps(boxes)).toBe(false);
  });

  it("joins marks too close to label separately, and never overflows the lane", () => {
    const boxes = layoutLaneLabels(
      [
        { x: 5, width: 70 },
        { x: 14, width: 90 },
        { x: 200, width: 60 },
      ],
      260,
      { separator: 8 },
    );
    expect(boxes.map((box) => box.items)).toEqual([[0, 1], [2]]);
    expect(boxes[0]).toMatchObject({ left: 3, width: 168 });
    expect(overlaps(boxes)).toBe(false);
    for (const box of boxes) expect(box.left + box.width).toBeLessThanOrEqual(260);
    // With room to the right, a third label moves past the joined pair instead of joining it.
    const pushed = layoutLaneLabels(
      [
        { x: 5, width: 70 },
        { x: 14, width: 90 },
        { x: 120, width: 60 },
      ],
      260,
      { separator: 8 },
    );
    expect(pushed.map((box) => box.items)).toEqual([[0, 1], [2]]);
    expect(pushed[1]!.left).toBe(181);
    // Wider than the lane: one label from the left edge, for the text to truncate.
    expect(
      layoutLaneLabels(
        [
          { x: 100, width: 200 },
          { x: 120, width: 200 },
        ],
        260,
      ),
    ).toEqual([{ left: 0, width: 400, items: [0, 1] }]);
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
});
