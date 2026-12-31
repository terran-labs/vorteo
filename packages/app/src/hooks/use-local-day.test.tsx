// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLocalDay } from "./use-local-day";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 30, 23, 50));
});
afterEach(() => vi.useRealTimers());

it("moves to the next day at each midnight", () => {
  const { result } = renderHook(() => useLocalDay(true));
  expect(result.current).toEqual(new Date(2026, 11, 30));
  act(() => vi.advanceTimersByTime(10 * 60_000));
  expect(result.current).toEqual(new Date(2026, 11, 31));
  act(() => vi.advanceTimersByTime(24 * 60 * 60_000));
  expect(result.current).toEqual(new Date(2027, 0, 1));
});

it("catches up when it is needed again after days unused", () => {
  const { result, rerender } = renderHook(({ enabled }) => useLocalDay(enabled), {
    initialProps: { enabled: false },
  });
  act(() => vi.advanceTimersByTime(3 * 24 * 60 * 60_000));
  expect(result.current).toEqual(new Date(2026, 11, 30));
  rerender({ enabled: true });
  expect(result.current).toEqual(new Date(2027, 0, 2));
});
