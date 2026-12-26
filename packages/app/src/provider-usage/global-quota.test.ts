import { expect, it } from "vitest";
import { bestChoice, rankedRows } from "./best-account";
import { deriveProfileRouteSummary } from "./multi-limit";
import { quotaReading } from "./quota-reading";
import { accountRunway } from "./runway";
import { attentionCount, quotaAccounts, quotaFreshness, weeklyChartAccount } from "./global-quota";
import { hourPlot } from "./hour-view";
import { quotaCellLayout, quotaCellSeries } from "./quota-timeline";
import type { ProviderUsage, ProviderUsageView } from "./types";

const now = Date.parse("2026-10-22T12:00:00.000Z");
const fetchedAt = new Date(now).toISOString();
const inHours = (hours: number) => new Date(now + hours * 3_600_000).toISOString();

function provider(
  providerId: string,
  overrides: Partial<ProviderUsage> = {},
  remainingPct?: number,
): ProviderUsage {
  return {
    providerId,
    displayName: providerId,
    status: "available",
    planLabel: null,
    fetchedAt,
    windows:
      remainingPct === undefined
        ? []
        : [{ id: "weekly", label: "Weekly", remainingPct, resetsAt: inHours(30) }],
    ...overrides,
  };
}

function view(
  providers: ProviderUsage[],
  runningByProvider: Record<string, number> = {},
): ProviderUsageView {
  return {
    kind: "ready",
    isRefreshing: false,
    payload: {
      requestId: "test",
      fetchedAt,
      providers,
      workerActivity: { checkedAt: fetchedAt, runningByProvider },
    },
  };
}

it("lists failing accounts first, then those needing attention, and skips silent providers", () => {
  const accounts = quotaAccounts(
    view([
      provider("Claude 1", {}, 80),
      provider("Claude 2", {}, 9),
      provider("Codex", { status: "error", error: "Rate limited" }),
      provider("OpenCode", { status: "unavailable" }),
      provider("Claude 3", { authRecovery: { instructions: "Sign in again" } }, 50),
    ]),
    now,
  );
  expect(accounts.map((account) => account.providerId)).toEqual([
    "Claude 3",
    "Codex",
    "Claude 2",
    "Claude 1",
  ]);
  expect(accounts[0]).toMatchObject({
    failing: true,
    disconnected: true,
    status: "Account disconnected",
  });
  // A disconnected account keeps its last known windows on display.
  expect(accounts[0]?.windows[0]?.remaining).toBe(50);
  expect(accounts[2]).toMatchObject({ failing: false, attention: true, remaining: 9 });
  expect(attentionCount(accounts)).toBe(3);
});

it.each([
  { gemini: 3, other: 0, state: "critical" },
  { gemini: 0, other: 80, state: "out" },
  { gemini: 90, other: 0, state: "capacity" },
])(
  "uses Gemini for Google account status with $gemini% left and $other% on other models",
  ({ gemini, other, state }) => {
    const id = "antigravity-account-example";
    const usage = view([
      provider(id, {
        windows: [
          {
            id: "short",
            label: "5-hour",
            antigravityModelGroup: "gemini",
            remainingPct: 99,
            resetsAt: inHours(1),
          },
          {
            id: "long",
            label: "Weekly",
            antigravityModelGroup: "gemini",
            remainingPct: gemini,
            resetsAt: inHours(72),
          },
          {
            id: "other-short",
            label: "5-hour",
            antigravityModelGroup: "third_party",
            remainingPct: other,
          },
          {
            id: "other-long",
            label: "Weekly",
            antigravityModelGroup: "third_party",
            remainingPct: other,
            resetsAt: inHours(120),
          },
        ],
      }),
    ]);
    const accounts = quotaAccounts(usage, now);
    const account = accounts[0]!;
    expect(account.remaining).toBe(gemini);
    expect(account.attention).toBe(gemini < 15);
    expect(account.resetsAt).toBe(inHours(72));
    expect(account.windows.map((row) => row.remaining)).toEqual([99, gemini, other, other]);
    expect(accountRunway(account, now).state).toBe(state);
    expect(quotaCellSeries(accounts, now)[0]?.runway.state).toBe(state);
    const spent = quotaAccounts(view([provider("codex-example", {}, 0)]), now);
    expect(bestChoice(rankedRows([...accounts, ...spent], now), now)?.waiting).toBe(
      state === "out",
    );
    expect(quotaReading(usage, id, now).remaining).toBe(gemini);
    expect(quotaReading(usage, id, now, { model: "gpt-example" }).remaining).toBe(other);
  },
);

it("uses the Claude account fallback for the lane but each model’s own limits for threads", () => {
  const id = "claude-work-example";
  const usage = view([
    provider(id, {
      windows: [
        {
          id: "fable",
          label: "Fable",
          claudeModelFamily: "fable",
          remainingPct: 0,
          resetsAt: inHours(8),
        },
        {
          id: "opus",
          label: "Opus",
          claudeModelFamily: "opus",
          remainingPct: 65,
          resetsAt: inHours(30),
        },
      ],
    }),
  ]);
  const accounts = quotaAccounts(usage, now);
  const account = accounts[0]!;
  const route = (activeModelId: string) =>
    deriveProfileRouteSummary({
      accounts,
      currentProviderId: id,
      activeModelId,
      orderStatus: null,
      now,
    });
  expect(quotaReading(usage, id, now).remaining).toBe(65);
  expect(accountRunway(account, now).state).toBe("capacity");
  expect(account.remaining).toBe(65);
  expect(account.windows.map((row) => row.remaining)).toEqual([0, 65]);
  expect(route("claude-fable")?.multiLimit?.kind).toBe("out");
  expect(route("claude-opus")?.multiLimit?.kind).toBe("quiet");
  expect(route("claude-sonnet")?.multiLimit?.kind).toBe("unknown");
});

it("draws every window separately and marks the one that limits work", () => {
  const [codex] = quotaAccounts(
    view(
      [
        provider("codex-1", {
          planLabel: "Pro",
          sourceLabel: "ChatGPT sign-in",
          windows: [
            { id: "session", label: "5-hour", usedPct: 62, resetsAt: inHours(3) },
            {
              id: "weekly",
              label: "Weekly",
              usedPct: 41,
              remainingPct: 59,
              resetsAt: inHours(76),
            },
            { id: "code_review", label: "Code review", usedPct: 95, resetsAt: inHours(76) },
          ],
          balances: [{ id: "credits", label: "Credits", remaining: 1240, unit: "credits" }],
        }),
      ],
      { "codex-1": 2 },
    ),
    now,
  );
  expect(codex).toMatchObject({ plan: "Pro", source: "ChatGPT sign-in", running: 2 });
  expect(codex?.windows.map((window) => [window.id, window.remaining, window.limiting])).toEqual([
    ["session", 38, true],
    ["weekly", 59, false],
    ["code_review", 5, false],
  ]);
  // Code review is a separate allowance: nearly spent, yet neither limiting nor urgent.
  expect(codex?.windows[2]?.separate).toBe(true);
  expect(codex).toMatchObject({ remaining: 38, attention: false });
  expect(codex?.balances).toEqual([
    {
      id: "credits",
      label: "Credits",
      unit: "credits",
      remaining: 1240,
      limit: null,
      resetsAt: null,
    },
  ]);
});

it("treats a pace that runs out before the reset as needing attention", () => {
  const [account] = quotaAccounts(
    view([
      provider("claude-1", {
        windows: [
          {
            id: "five_hour",
            label: "Session",
            usedPct: 60,
            resetsAt: inHours(3),
            runsOutAt: inHours(1),
            shortfallPct: 50,
          },
        ],
      }),
    ]),
    now,
  );
  expect(account).toMatchObject({ remaining: 40, attention: true });
  expect(account?.windows[0]?.runsOutAt).toBe(inHours(1));
});

it("drops a pace projection that has already passed", () => {
  const [account] = quotaAccounts(
    view([
      provider("claude-1", {
        windows: [
          {
            id: "five_hour",
            label: "Session",
            usedPct: 60,
            resetsAt: inHours(3),
            runsOutAt: inHours(-1),
          },
        ],
      }),
    ]),
    now,
  );
  expect(account?.windows[0]?.runsOutAt).toBeNull();
  expect(account?.attention).toBe(false);
});

it("derives capped balances and ranks balance-only accounts by them", () => {
  const [cursor] = quotaAccounts(
    view([
      provider("cursor", {
        balances: [
          {
            id: "plan",
            label: "Plan usage",
            used: 18,
            limit: 20,
            unit: "usd",
            resetsAt: inHours(200),
          },
        ],
      }),
    ]),
    now,
  );
  expect(cursor?.balances[0]).toMatchObject({ remaining: 2, limit: 20, resetsAt: inHours(200) });
  expect(cursor).toMatchObject({ remaining: 10, attention: true });
});

it("shows nothing until usage has loaded", () => {
  expect(quotaAccounts({ kind: "loading" }, now)).toEqual([]);
  expect(quotaAccounts({ kind: "error", message: "Offline" }, now)).toEqual([]);
});

it("labels readings live until they pass the stale threshold or a refresh fails", () => {
  const current = view([provider("codex", {}, 50)]);
  expect(quotaFreshness(current, now + 40_000)).toEqual({
    stale: false,
    label: "Live · oldest reading 40s ago",
  });
  expect(quotaFreshness(current, now + 12 * 60_000)).toEqual({
    stale: true,
    label: "Stale · oldest reading 12m ago",
  });
  const failed: ProviderUsageView = {
    ...current,
    refreshError: "Host unavailable",
  } as ProviderUsageView;
  expect(quotaFreshness(failed, now + 60_000)).toEqual({
    stale: true,
    label: "Stale · oldest reading 1m ago",
  });
  expect(quotaFreshness({ kind: "loading" }, now)).toBeNull();
  // The Host stamps a list it has just assembled from a reading it reused: the reading's own
  // time is the age, unless its account is failing and says so on its row.
  const reused = view([
    provider("codex", {}, 50),
    provider("claude", { fetchedAt: inHours(-0.1) }, 50),
    provider("gone", { fetchedAt: inHours(-48), status: "error" }, 50),
  ]);
  expect(quotaFreshness(reused, now)).toEqual({
    stale: false,
    label: "Live · oldest reading 6m ago",
  });
});

it("paces a Codex primary window by its weekly label, not its session ID", () => {
  const account = provider("codex-account-primary", {
    windows: [{ id: "session", label: "Weekly", usedPct: 64, resetsAt: inHours(48) }],
  });
  const [row] = quotaAccounts(view([account]), now);
  // 64% went in the five days since a weekly window opened; a five-hour window would not pace.
  const used = accountRunway(row!, now).segments.filter((segment) => !segment.fresh);
  expect(used[used.length - 1]!.to).toBeCloseTo(36 - (64 * 48) / 120, 6);
});

it("letters the footer's accounts by their app, or by the lab that makes it when asked", () => {
  const accounts = quotaAccounts(
    view([
      provider("claude-work-one", { displayName: "Maple" }, 40),
      provider("claude-work-two", { displayName: "Birch" }, 50),
      provider("codex", { displayName: "Cedar" }, 60),
      provider("antigravity", { displayName: "Aspen" }, 70),
      // No lab is known for a provider somebody added themselves: it keeps its app's letter.
      provider("zephyr-local", { displayName: "Zephyr" }, 80),
    ]),
    now,
  );
  const labels = (letter?: "app" | "lab") =>
    quotaCellSeries(accounts, now, letter).map((entry) => entry.label);
  expect(labels()).toEqual(["C1", "C2", "X1", "A1", "Z1"]);
  expect(labels("app")).toEqual(labels());
  expect(labels("lab")).toEqual(["A1", "A2", "O1", "G1", "Z1"]);
  // The hover names lab and app together in either position, so one letter never hides the other.
  for (const letter of ["app", "lab"] as const) {
    expect(quotaCellSeries(accounts, now, letter).map((entry) => entry.maker)).toEqual([
      "Anthropic Claude",
      "Anthropic Claude",
      "OpenAI Codex",
      "Google Antigravity",
      "Zephyr",
    ]);
  }

  // Every account keeps its own cell: beside the name while they fit, beneath it once they do
  // not, and tiled onto further rows when one row cannot hold them.
  const series = quotaCellSeries(accounts, now);
  const placed = (count: number, besideRoom: number, belowRoom: number) => {
    const many = Array.from({ length: count }, (_, index) => ({
      ...series[index % series.length]!,
      key: `account-${index}`,
    }));
    const layout = quotaCellLayout(many, 300, besideRoom, belowRoom);
    expect(layout.cells.map((cell) => cell.key)).toEqual(many.map((entry) => entry.key));
    return {
      placement: layout.placement,
      rows: Math.ceil(layout.cells.length / layout.columns),
      fits: layout.width <= (layout.placement === "beside" ? besideRoom : belowRoom),
    };
  };
  expect(placed(5, 170, 260)).toEqual({ placement: "beside", rows: 1, fits: true });
  expect(placed(8, 170, 260)).toEqual({ placement: "below", rows: 1, fits: true });
  expect(placed(30, 170, 260)).toEqual({ placement: "below", rows: 4, fits: true });
});

it("always plots the weekly allowance in Hour view and sidebar mini-charts when both 5-hour and weekly exist", () => {
  const antigravity = provider("antigravity-a1", {
    displayName: "Antigravity A1",
    windows: [
      {
        id: "gemini_5h",
        label: "5-hour · Gemini",
        remainingPct: 22,
        resetsAt: inHours(0.3),
        antigravityModelGroup: "gemini",
      },
      {
        id: "gemini_weekly",
        label: "Weekly · Gemini",
        remainingPct: 51,
        resetsAt: inHours(13),
        antigravityModelGroup: "gemini",
      },
    ],
  });
  const shortOnly = provider("short-only", {
    displayName: "Burst only",
    windows: [{ id: "session", label: "5-hour", remainingPct: 35, resetsAt: inHours(2) }],
  });
  const [agAccount, shortAccount] = quotaAccounts(view([antigravity, shortOnly]), now);

  const weeklyOnly = weeklyChartAccount(agAccount!);
  expect(weeklyOnly.remaining).toBe(51);
  expect(weeklyOnly.windows.map((w) => w.id)).toEqual(["gemini_weekly"]);

  const plot = hourPlot(agAccount!, now);
  expect(plot.label).toBe("Weekly · Gemini");
  expect(plot.range).toEqual([0, 100]);
  expect(plot.runway.segments[0]?.from).toBe(51);

  const cell = quotaCellSeries([agAccount!], now)[0];
  expect(cell?.runway.segments[0]?.from).toBe(51);
  expect(cell?.summary).toContain("51% left");

  // Accounts without any weekly window still fall back to their reported window.
  expect(weeklyChartAccount(shortAccount!)).toBe(shortAccount);

  // When a weekly window is temporarily updating without a reading after a reset, fall back to
  // the full account so the account never disappears from the sidebar chart.
  const updatingWeekly = provider("updating-weekly", {
    displayName: "Resetting",
    windows: [
      { id: "session", label: "5-hour", remainingPct: 40, resetsAt: inHours(2) },
      { id: "weekly", label: "Weekly", updating: true, resetsAt: inHours(168) },
    ],
  });
  const [updatingAccount] = quotaAccounts(view([updatingWeekly]), now);
  expect(weeklyChartAccount(updatingAccount!)).toBe(updatingAccount);
  expect(quotaCellSeries([updatingAccount!], now)).toHaveLength(1);
});
