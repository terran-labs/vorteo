/** @vitest-environment jsdom */
import React from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import { useModelBrowserViewState } from "./model-browser-view";

const PROVIDERS: ProviderSelectorProvider[] = [
  { id: "codex", label: "Codex", modelSelection: { kind: "models", rows: [] } },
  { id: "mock", label: "Mock Load Test", modelSelection: { kind: "models", rows: [] } },
];

describe("useModelBrowserViewState cold-open initial view", () => {
  beforeEach(() => {
    vi.stubGlobal("React", React);
  });

  afterEach(() => {
    cleanup();
  });

  it("reconciles to the selected provider view when opened before providers arrive", () => {
    const { result, rerender } = renderHook(
      (props: {
        providers: ProviderSelectorProvider[];
        selectedProvider: string;
        selectedModel: string;
        hasProfiles: boolean;
      }) => useModelBrowserViewState(props),
      {
        initialProps: {
          providers: [] as ProviderSelectorProvider[],
          selectedProvider: "",
          selectedModel: "",
          hasProfiles: false,
        },
      },
    );

    act(() => {
      result.current.prepareToOpen();
    });
    expect(result.current.view).toEqual({ kind: "all" });

    rerender({
      providers: PROVIDERS,
      selectedProvider: "mock",
      selectedModel: "ten-second-stream",
      hasProfiles: false,
    });

    expect(result.current.view).toEqual({
      kind: "provider",
      providerId: "mock",
      providerLabel: "Mock Load Test",
    });
  });

  it("reconciles when providers arrive one render before selectedProvider and selectedModel", () => {
    const { result, rerender } = renderHook(
      (props: {
        providers: ProviderSelectorProvider[];
        selectedProvider: string;
        selectedModel: string;
        hasProfiles: boolean;
      }) => useModelBrowserViewState(props),
      {
        initialProps: {
          providers: [] as ProviderSelectorProvider[],
          selectedProvider: "",
          selectedModel: "",
          hasProfiles: false,
        },
      },
    );

    act(() => {
      result.current.prepareToOpen();
    });
    expect(result.current.view).toEqual({ kind: "all" });

    // Render 2: providers populate before the parent effect dispatches selection.
    rerender({
      providers: PROVIDERS,
      selectedProvider: "",
      selectedModel: "",
      hasProfiles: false,
    });
    expect(result.current.view).toEqual({ kind: "all" });

    // Render 3: parent effect sets selectedProvider and selectedModel.
    rerender({
      providers: PROVIDERS,
      selectedProvider: "mock",
      selectedModel: "ten-second-stream",
      hasProfiles: false,
    });
    expect(result.current.view).toEqual({
      kind: "provider",
      providerId: "mock",
      providerLabel: "Mock Load Test",
    });
  });

  it("cancels deferred initial-view resolution if the picker closes, navigates, or searches first", () => {
    const { result, rerender } = renderHook(
      (props: {
        providers: ProviderSelectorProvider[];
        selectedProvider: string;
        selectedModel: string;
        hasProfiles: boolean;
      }) => useModelBrowserViewState(props),
      {
        initialProps: {
          providers: [] as ProviderSelectorProvider[],
          selectedProvider: "",
          selectedModel: "",
          hasProfiles: false,
        },
      },
    );

    // Closing before providers arrive cancels deferred resolution.
    act(() => {
      result.current.prepareToOpen();
      result.current.reset();
    });
    rerender({
      providers: PROVIDERS,
      selectedProvider: "mock",
      selectedModel: "ten-second-stream",
      hasProfiles: false,
    });
    expect(result.current.view).toEqual({ kind: "all" });

    // Typing a search query while waiting keeps the user in the root search view.
    rerender({
      providers: [],
      selectedProvider: "",
      selectedModel: "",
      hasProfiles: false,
    });
    act(() => {
      result.current.prepareToOpen();
      result.current.handleSearchQueryChange("codex");
    });
    rerender({
      providers: PROVIDERS,
      selectedProvider: "mock",
      selectedModel: "ten-second-stream",
      hasProfiles: false,
    });
    expect(result.current.view).toEqual({ kind: "all" });
  });
});
