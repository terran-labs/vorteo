import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import type { AccountOrderStatus } from "@getpaseo/protocol/account-order";
import type { QuotaAccount } from "./global-quota";
import {
  deriveAccountMultiLimit,
  deriveProfileRouteSummary,
  type ProfileRouteSummary,
} from "./multi-limit";
import { MultiLimitBadges, ProfileRouteStrip } from "./multi-limit-badges";
import { accountRunway } from "./runway";

const NOW = Date.parse("2026-12-15T20:00:00Z");
const IN_2H = new Date(NOW + 2 * 60 * 60 * 1000).toISOString();
const IN_4D = new Date(NOW + 4 * 24 * 60 * 60 * 1000).toISOString();

const SHOP_ACCOUNT: QuotaAccount = {
  providerId: "claude-shop",
  name: "Shop",
  plan: "Max 20x",
  source: null,
  running: 1,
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
  balances: [],
  details: [],
  remaining: 12,
  resetsAt: IN_2H,
  credits: null,
  observed: false,
  status: null,
  failing: false,
  disconnected: false,
  fetchedAt: new Date(NOW).toISOString(),
  attention: true,
};

const JOBSITE_ACCOUNT: QuotaAccount = {
  ...SHOP_ACCOUNT,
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
  attention: false,
};

const GATEWAY_ACCOUNT: QuotaAccount = {
  ...SHOP_ACCOUNT,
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
  remaining: 71,
  attention: false,
};

const ORDER_STATUS: AccountOrderStatus = {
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

const HARNESS_STYLE = { width: 340, padding: 8, gap: 8 } as const;

function Harness({ onOpenOrder }: { onOpenOrder: (familyId: string) => void }) {
  const route = deriveProfileRouteSummary({
    accounts: [SHOP_ACCOUNT, JOBSITE_ACCOUNT],
    currentProviderId: "claude-shop",
    orderStatus: ORDER_STATUS,
    now: NOW,
    timeZone: "UTC",
  })!;
  const creditsReading = deriveAccountMultiLimit(
    GATEWAY_ACCOUNT,
    accountRunway(GATEWAY_ACCOUNT, NOW),
    NOW,
    { timeZone: "UTC" },
  );
  return (
    <View style={HARNESS_STYLE}>
      <ProfileRouteStrip summary={route} onOpenOrder={onOpenOrder} />
      <MultiLimitBadges reading={creditsReading} testIDPrefix="gateway-redwood" />
    </View>
  );
}

/** The account's own badges, as the Quotas card and sidebar footer show them. */
function BadgesHarness() {
  const shopReading = deriveAccountMultiLimit(SHOP_ACCOUNT, accountRunway(SHOP_ACCOUNT, NOW), NOW, {
    timeZone: "UTC",
  });
  const creditsReading = deriveAccountMultiLimit(
    GATEWAY_ACCOUNT,
    accountRunway(GATEWAY_ACCOUNT, NOW),
    NOW,
    { timeZone: "UTC" },
  );
  return (
    <View style={HARNESS_STYLE}>
      <MultiLimitBadges reading={shopReading} testIDPrefix="shop" />
      <MultiLimitBadges reading={creditsReading} testIDPrefix="gateway-redwood" />
    </View>
  );
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("React", React);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
});

test.each([
  [390, 844],
  [1280, 800],
])("displays the account limits and opens account order at %ipx", async (width, height) => {
  await page.viewport(width, height);
  const onOpenOrder = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    root!.render(<Harness onOpenOrder={onOpenOrder} />);
  });

  for (const testId of [
    "profile-route-burst",
    "profile-route-weekly",
    "profile-route-model-fable",
    "profile-route-next",
    "gateway-redwood-credits",
  ]) {
    await expect.element(page.getByTestId(testId)).toBeVisible();
  }
  await page.getByTestId("profile-route-order-link").click();
  expect(onOpenOrder).toHaveBeenCalledWith("claude");
});

test.each([
  [390, 844],
  [1280, 800],
])(
  "renders the Brain model-cap icon, separate 5-hour and weekly badges and credits at %ipx without overflow",
  async (width, height) => {
    await page.viewport(width, height);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(<BadgesHarness />);
    });

    expect(container.querySelector('[data-testid="shop-burst"]')?.textContent).toBe("12%");
    expect(container.querySelector('[data-testid="shop-weekly"]')?.textContent).toBe("82%");
    expect(container.querySelector('[data-testid="shop-model-fable"]')?.textContent).toBe(
      "Fable 6%",
    );
    expect(container.querySelector('[data-testid="shop-model-fable-icon-brain"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="gateway-redwood-credits"]')?.textContent).toBe(
      "$142/$200",
    );
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  },
);

function withNextAccount(summary: ProfileRouteSummary): ProfileRouteSummary {
  return {
    ...summary,
    next: { kind: "account", providerId: "claude-shop", name: "Shop", detail: "Shop is next" },
  };
}

test("the profile strip says when a used-up account is back, once", async () => {
  await page.viewport(390, 844);
  const usedUp: QuotaAccount = {
    ...JOBSITE_ACCOUNT,
    remaining: 0,
    windows: [{ ...JOBSITE_ACCOUNT.windows[0]!, remaining: 0 }],
  };
  const summary = (orderStatus: AccountOrderStatus | null) =>
    deriveProfileRouteSummary({
      accounts: [usedUp, SHOP_ACCOUNT],
      currentProviderId: "claude-jobsite",
      orderStatus,
      now: NOW,
      timeZone: "UTC",
    })!;
  const waiting = summary(null);
  const movesOn = withNextAccount(waiting);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => root!.render(<ProfileRouteStrip summary={movesOn} />));
  await expect.element(page.getByTestId("profile-route-out")).toHaveTextContent(/^Back \S/);

  // The waiting slot beside the badge already names the moment.
  act(() => root!.render(<ProfileRouteStrip summary={waiting} />));
  await expect.element(page.getByTestId("profile-route-next")).toHaveTextContent(/^Wait · \S/);
  await expect.element(page.getByTestId("profile-route-out")).toHaveTextContent(/^Out$/);
});
