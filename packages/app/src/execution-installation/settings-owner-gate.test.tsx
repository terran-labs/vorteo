import { useInstallationProfiles } from "./profiles";
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import {
  InstallationSettingsConflictError,
  requestInstallationSettings,
  syncInstallationSettingsCache,
  useInstallationSettings,
} from "./settings";
const owner = vi.hoisted(() => ({ status: "locked" }));
const query = vi.hoisted(() => vi.fn());
const invalidateQueries = vi.hoisted(() => vi.fn());
const getQueryData = vi.hoisted(() => vi.fn());
const setQueryData = vi.hoisted(() => vi.fn());
vi.mock("./owner-access", () => ({ useOwnerAccess: () => owner }));
vi.mock("./policy", () => ({
  readExecutionInstallation: () => ({ installationId: "installation" }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries, getQueryData, setQueryData }),
}));
vi.mock("@/data/query", () => ({ useFetchQuery: query }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
it.each(["locked", "checking"])("disables background settings reads when %s", (status) => {
  owner.status = status;
  query.mockReturnValue({ data: undefined });
  renderHook(() => useInstallationSettings());
  expect(query.mock.lastCall?.[0].enabled).toBe(false);
});
it("enables queries immediately after owner unlock", () => {
  owner.status = "locked";
  query.mockReturnValue({ data: undefined });
  const hook = renderHook(() => useInstallationSettings());
  owner.status = "unlocked";
  hook.rerender();
  expect(query.mock.lastCall?.[0].enabled).toBe(true);
  const refetchInterval = query.mock.lastCall?.[0].refetchInterval;
  expect(typeof refetchInterval).toBe("function");
  expect(
    refetchInterval({
      state: {
        data: {
          version: 1,
          revision: 2,
          settings: { mcp: {} },
          sources: { host: { appliedRevision: 2, pendingRevision: null, error: null } },
        },
      },
    }),
  ).toBe(60_000);
  expect(
    refetchInterval({
      state: {
        data: {
          version: 1,
          revision: 3,
          settings: { mcp: {} },
          sources: { host: { appliedRevision: 2, pendingRevision: 3, error: null } },
        },
      },
    }),
  ).toBe(5_000);
});

it.each(["locked", "checking"])("disables shared profile reads when %s", (status) => {
  owner.status = status;
  query.mockReturnValue({ data: undefined });
  renderHook(() => useInstallationProfiles());
  expect(query.mock.lastCall?.[0].enabled).toBe(false);
});

it("invalidates shared settings immediately when save hits a revision conflict", async () => {
  owner.status = "unlocked";
  query.mockReturnValue({ data: undefined });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 409 })));
  const { result } = renderHook(() => useInstallationSettings());
  await expect(result.current.save({ expectedRevision: 0, settings: {} })).rejects.toBeInstanceOf(
    InstallationSettingsConflictError,
  );
  expect(invalidateQueries).toHaveBeenCalledWith({
    queryKey: ["installation-settings", "installation"],
  });
});

it("does not invalidate shared settings on non-conflict save errors", async () => {
  owner.status = "unlocked";
  query.mockReturnValue({ data: undefined });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));
  const { result } = renderHook(() => useInstallationSettings());
  await expect(result.current.save({ expectedRevision: 1, settings: {} })).rejects.toThrow(
    "Unable to access shared installation settings.",
  );
  expect(invalidateQueries).not.toHaveBeenCalled();
});

it("syncs out-of-band shared settings writes into active queries without regressing revisions", async () => {
  owner.status = "unlocked";
  query.mockReturnValue({ data: undefined });
  const baseSettings = {
    mcp: { injectIntoAgents: true },
    appendSystemPrompt: "",
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    metadataGeneration: { providers: [] },
    pluginsEnabled: true,
    terminalProfiles: [],
    resourceExclusions: {},
  };
  const rev3 = {
    version: 1,
    revision: 3,
    settings: baseSettings,
    sources: {},
  };
  const rev4 = {
    version: 1,
    revision: 4,
    settings: { ...baseSettings, timeZone: { override: null, reported: "UTC" } },
    sources: {},
  };
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(rev4), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(rev3), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
  );

  renderHook(() => useInstallationSettings());
  await requestInstallationSettings({
    expectedRevision: 3,
    settings: { timeZone: { override: null, reported: "UTC" } },
  });

  expect(setQueryData).toHaveBeenCalledWith(
    ["installation-settings", "installation"],
    expect.any(Function),
  );
  const updater = setQueryData.mock.calls[0]?.[1] as (prev: unknown) => unknown;
  expect(updater(rev3)).toMatchObject({ revision: 4 });
  expect(updater({ ...rev4, revision: 5 })).toMatchObject({ revision: 5 });

  // A slower in-flight read returning rev3 must not overwrite cached rev4.
  getQueryData.mockReturnValue(rev4);
  const queryFn = query.mock.lastCall?.[0].queryFn as () => Promise<{ revision: number }>;
  await expect(queryFn()).resolves.toMatchObject({ revision: 4 });

  // Direct sync helper also enforces monotonic revisions.
  setQueryData.mockClear();
  syncInstallationSettingsCache({ setQueryData }, "installation", rev3 as never);
  const directUpdater = setQueryData.mock.calls[0]?.[1] as (prev: unknown) => unknown;
  expect(directUpdater(rev4)).toBe(rev4);
});
