import { expect, test } from "vitest";
import type { ProviderResetView } from "@getpaseo/protocol/provider-reset";
import {
  currentResetPreparation,
  resetExpiryCountdown,
  resetPresentation,
  selectableResetCredits,
  soonestExpiringReset,
} from "./reset-state";

const view: ProviderResetView = {
  providerId: "primary",
  fetchedAt: "2026-09-09T00:00:00Z",
  canRedeem: true,
  operation: null,
  snapshot: {
    status: "available",
    accountId: "first",
    accountLabel: null,
    availableCount: 0,
    credits: null,
  },
};

test("prepared confirmation is hidden while account reads reset or change identity", () => {
  expect(currentResetPreparation(view, view)).toBe(view);
  expect(currentResetPreparation(view, undefined)).toBeNull();
  expect(currentResetPreparation(view, { ...view, providerId: "secondary" })).toBeNull();
  expect(
    currentResetPreparation(view, {
      ...view,
      snapshot: {
        status: "available",
        accountId: "second",
        accountLabel: null,
        availableCount: 2,
        credits: null,
      },
    }),
  ).toBeNull();
  expect(
    currentResetPreparation(view, {
      ...view,
      snapshot: { status: "unavailable", reason: "Account changed" },
    }),
  ).toBeNull();
});
test("zero is visible but cannot start a reset; a pending operation can be reconciled", () => {
  const input = { supported: true, connected: true, open: true, current: view, displayed: view };
  expect(resetPresentation(input)).toMatchObject({
    visible: true,
    badge: "0 resets",
    enabled: false,
  });
  const pending = {
    ...view,
    operation: {
      operationId: "00000000-0000-4000-8000-000000000001",
      state: "pending" as const,
      outcome: null,
    },
  };
  expect(resetPresentation({ ...input, displayed: pending }).enabled).toBe(true);
  expect(resetPresentation({ ...input, connected: false, displayed: pending }).enabled).toBe(false);
  expect(resetPresentation({ ...input, displayed: { ...pending, canRedeem: false } }).enabled).toBe(
    false,
  );
});
test("unknown is not zero and old daemons do not expose reset controls", () => {
  const unknown: ProviderResetView = {
    ...view,
    snapshot: { status: "unavailable", reason: "Unavailable" },
  };
  const input = {
    supported: true,
    connected: true,
    open: true,
    current: unknown,
    displayed: unknown,
  };
  expect(resetPresentation(input)).toMatchObject({ badge: "Resets unavailable", enabled: false });
  expect(resetPresentation({ ...input, supported: false }).visible).toBe(false);
});

test("a failed initial credit read displays unavailable without inventing a count", () => {
  const result = resetPresentation({
    supported: true,
    connected: true,
    open: false,
    readFailed: true,
  });
  expect(result.visible).toBe(true);
  expect(result.badge).toBe("Resets unavailable");
  expect(result.enabled).toBe(false);
});

test.each([0, 1, 2])("compact preset reset labels require a positive count (%s)", (count) => {
  const current: ProviderResetView = {
    ...view,
    snapshot: {
      ...view.snapshot,
      status: "available",
      accountId: "primary",
      accountLabel: null,
      availableCount: count,
      credits: null,
    },
  };
  expect(
    resetPresentation({
      supported: true,
      connected: true,
      open: false,
      current,
      positiveOnly: true,
    }).showBadge,
  ).toBe(count > 0);
  expect(
    resetPresentation({ supported: true, connected: true, open: false, current }).showBadge,
  ).toBe(true);
});

test("unknown reset availability has no compact label", () => {
  expect(
    resetPresentation({
      supported: true,
      connected: true,
      open: false,
      readFailed: true,
      positiveOnly: true,
    }).showBadge,
  ).toBe(false);
});

test("spending the last reset hides the label but keeps its dialog open", () => {
  const current: ProviderResetView = {
    ...view,
    snapshot: {
      status: "available",
      accountId: "primary",
      accountLabel: null,
      availableCount: 0,
      credits: null,
    },
  };
  const result = resetPresentation({
    supported: true,
    connected: true,
    open: true,
    current,
    positiveOnly: true,
  });
  expect(result.visible).toBe(true);
  expect(result.showBadge).toBe(false);
});

test("selection defaults to the earliest expiry and excludes unavailable credits", () => {
  const credit = {
    title: null,
    description: null,
    grantedAt: 1,
    resetType: "full",
    status: "available",
  };
  const current: ProviderResetView = {
    ...view,
    canSelectCredit: true,
    snapshot: {
      status: "available",
      accountId: "first",
      accountLabel: null,
      availableCount: 3,
      credits: [
        { ...credit, id: "unknown", expiresAt: null },
        { ...credit, id: "later", expiresAt: 300 },
        { ...credit, id: "expired", expiresAt: 90 },
        { ...credit, id: "used", expiresAt: 110, status: "redeemed" },
        { ...credit, id: "first", expiresAt: 200 },
      ],
    },
  };
  expect(selectableResetCredits(current, 100000).map((entry) => entry.id)).toEqual([
    "first",
    "later",
    "unknown",
  ]);
  expect(selectableResetCredits({ ...current, canSelectCredit: false }, 100000)).toEqual([]);
});

test("turning Vorton off hides an open confirmation without changing its prepared operation", () => {
  const prepared: ProviderResetView = {
    ...view,
    operation: {
      operationId: "00000000-0000-4000-8000-000000000001",
      state: "prepared",
      outcome: null,
      credit: {
        id: "selected",
        title: "Full reset",
        description: null,
        grantedAt: 1,
        expiresAt: null,
        status: "available",
        resetType: "full",
      },
    },
  };
  const input = { connected: true, open: true, current: prepared, displayed: prepared };
  expect(resetPresentation({ ...input, supported: true }).visible).toBe(true);
  expect(resetPresentation({ ...input, supported: false }).visible).toBe(false);
  expect(currentResetPreparation(prepared, prepared)?.operation?.credit?.id).toBe("selected");
  expect(resetPresentation({ ...input, supported: true }).visible).toBe(true);
});

test("an unused credit expiring within a week warns with the soonest expiry", () => {
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const now = 1_800_000_000_000;
  const credit = { title: null, description: null, grantedAt: 1, resetType: "full" };
  const expiring = (
    credits: { inMs: number | null; status?: string }[],
    availableCount = credits.length,
  ) =>
    soonestExpiringReset(
      {
        ...view,
        snapshot: {
          status: "available",
          accountId: "first",
          accountLabel: null,
          availableCount,
          credits: credits.map((entry, index) => ({
            ...credit,
            id: String(index),
            status: entry.status ?? "available",
            expiresAt: entry.inMs === null ? null : (now + entry.inMs) / 1000,
          })),
        },
      },
      now,
    );
  const cases: {
    credits: { inMs: number | null; status?: string }[];
    wording: [full: string, compact: string] | null;
  }[] = [
    { credits: [{ inMs: 22 * HOUR + 11 * MINUTE }], wording: ["22h 11m", "22h"] },
    { credits: [{ inMs: 9 * DAY }, { inMs: 6 * DAY + 4 * HOUR }], wording: ["6d 4h", "6d"] },
    { credits: [{ inMs: 9 * MINUTE }], wording: ["9m", "9m"] },
    { credits: [{ inMs: 30_000 }], wording: ["under 1m", "under 1m"] },
    { credits: [{ inMs: 7 * DAY }], wording: ["7d 0h", "7d"] },
    { credits: [{ inMs: 7 * DAY + MINUTE }], wording: null },
    { credits: [{ inMs: -MINUTE }, { inMs: null }], wording: null },
    { credits: [{ inMs: HOUR, status: "redeemed" }], wording: null },
    { credits: [], wording: null },
  ];
  for (const entry of cases) {
    const found = expiring(entry.credits);
    expect(
      found && [
        resetExpiryCountdown(found, now),
        resetExpiryCountdown(found, now, { compact: true }),
      ],
    ).toEqual(entry.wording);
  }
  // A spent account's credits no longer count, whatever their dates say.
  expect(expiring([{ inMs: HOUR }], 0)).toBeNull();
  expect(soonestExpiringReset(undefined, now)).toBeNull();
});
