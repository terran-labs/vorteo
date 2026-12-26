/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  answer: (_payload: unknown) => {},
  client: {
    listProviderFeatures: () =>
      new Promise((resolve) => {
        host.answer = resolve;
      }),
  },
}));
vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => host.client,
  useHostRuntimeIsConnected: () => true,
}));
vi.mock("./use-form-preferences", () => ({
  mergeProviderPreferences: vi.fn(),
  useFormPreferences: () => ({ preferences: {}, updatePreferences: vi.fn(async () => ({})) }),
}));

import { useDraftAgentFeatures } from "./use-draft-agent-features";

const FAST = { features: [{ id: "fast_mode", type: "toggle", label: "Fast", value: false }] };

function mountDraft() {
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={query}>{children}</QueryClientProvider>
  );
  return renderHook(
    (provider: string) =>
      useDraftAgentFeatures({
        serverId: "host",
        provider,
        cwd: "/repo",
        modeId: "default",
        modelId: "model",
        thinkingOptionId: null,
      }),
    { wrapper, initialProps: "claude" },
  );
}

it("keeps a profile's settings through a provider change and until the Host lists them", async () => {
  const draft = mountDraft();
  act(() => {
    draft.result.current.applyProfileFeatureValues({ fast_mode: true, other: true }, "codex");
    draft.rerender("codex");
  });
  expect(draft.result.current.featureValues).toEqual({ fast_mode: true, other: true });

  await act(async () => host.answer(FAST));
  await waitFor(() => expect(draft.result.current.features).toHaveLength(1));
  expect(draft.result.current.featureValues).toEqual({ fast_mode: true });

  act(() => draft.rerender("claude"));
  expect(draft.result.current.featureValues).toBeUndefined();
});
