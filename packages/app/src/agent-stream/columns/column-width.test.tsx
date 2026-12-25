/**
 * @vitest-environment jsdom
 */
import { render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { StreamColumnWidthContext, useStreamColumnWidthStyle } from "./column-width";
import { StreamColumns, useStreamColumns } from "./layout";

// No saved widths; reading the real settings needs the app's storage and toast providers.
vi.mock("@/hooks/use-settings", () => ({
  useSettings: () => undefined,
  persistAppSettings: async () => undefined,
}));

afterEach(() => vi.restoreAllMocks());

function withColumnWidth(width: number | undefined) {
  return function ColumnWidthProvider({ children }: { children: ReactNode }) {
    return (
      <StreamColumnWidthContext.Provider value={width}>
        {children}
      </StreamColumnWidthContext.Provider>
    );
  };
}

it("leaves the theme width alone when the text column is not resized", () => {
  const { result } = renderHook(useStreamColumnWidthStyle, { wrapper: withColumnWidth(undefined) });
  expect(result.current).toBeNull();
});

it("caps transcript rows at a resized text column, even past the theme width", () => {
  const { result } = renderHook(useStreamColumnWidthStyle, { wrapper: withColumnWidth(1180) });
  expect(result.current).toMatchObject({ maxWidth: 1180 });
});

it("knows a thread's text column before the first paint", () => {
  // jsdom never sends a layout event, so only a measurement made while mounting can answer.
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1_400);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(800);
  let textWidth = 0;
  function Thread() {
    const layout = useStreamColumns({ externalCards: true }, 820);
    textWidth = layout.widths.text;
    return (
      <StreamColumns layout={layout} outline={null}>
        {null}
        {null}
      </StreamColumns>
    );
  }
  render(<Thread />);
  expect(textWidth).toBe(820);
});
