import { expect, test } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { ProviderResetResult, ProviderResetView } from "@getpaseo/protocol/provider-reset";
import { prepareResetForView, resetResultNotice } from "./reset-result";

test("late preparation cannot republish an account cleared by configuration change", async () => {
  const cache = new QueryClient();
  const key = ["providerReset", "host", "primary"];
  const view: ProviderResetView = {
    providerId: "primary",
    fetchedAt: "2026-09-09T06:00:00Z",
    canRedeem: true,
    operation: null,
    snapshot: {
      status: "available",
      accountId: "first",
      accountLabel: null,
      availableCount: 2,
      credits: null,
    },
  };
  cache.setQueryData(key, view);
  const observed = cache.getQueryData<ProviderResetView>(key);
  if (!observed) throw new Error("Missing read");
  let complete: (result: { view: ProviderResetView }) => void = () => {
    throw new Error("Not started");
  };
  const delayed = new Promise<{ view: ProviderResetView }>((resolve) => {
    complete = resolve;
  });
  const preparing = prepareResetForView(
    observed,
    () => cache.getQueryData(key),
    () => delayed,
  );
  await cache.resetQueries({ queryKey: ["providerReset", "host"] });
  complete({ view });
  expect(await preparing).toBeNull();
  expect(cache.getQueryData(key)).toBeUndefined();
  cache.setQueryData(key, view);
  const current = cache.getQueryData<ProviderResetView>(key);
  if (!current) throw new Error("Missing refreshed read");
  expect(
    await prepareResetForView(
      current,
      () => cache.getQueryData(key),
      async () => ({ view }),
    ),
  ).toBe(view);
  cache.clear();
});

test("an unlock failure is reported instead of a thread count", () => {
  const result: ProviderResetResult = {
    outcome: "reset",
    view: null,
    refreshError: null,
    threads: { waiting: 3, continuing: 2 },
  };
  expect(resetResultNotice(result)).toContain("3");
  const failed = resetResultNotice({ ...result, refreshError: "Threads are still locked." });
  expect(failed).toContain("Threads are still locked.");
  expect(failed).not.toContain("3");
});
