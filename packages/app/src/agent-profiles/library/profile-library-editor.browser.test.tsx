import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  profileModels,
  withProfileModels,
  type ProfileLibrary,
} from "@getpaseo/protocol/agent-profile";
import { CombinedSettingsContext } from "@/screens/settings/combined-layout";
import { ProfileLibrarySection } from "./profile-library-section";

const fake = vi.hoisted(() => ({
  library: null as unknown,
  revision: 1,
  saves: 0,
  listeners: new Set<() => void>(),
  locked: false,
  reassign: false,
  unlink: undefined as
    | { preview: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> }
    | undefined,
}));

vi.mock("@/execution-installation/owner-access", () => ({
  useOwnerAccess: () => ({ status: fake.locked ? "locked" : "unlocked" }),
}));
vi.mock("expo-router", () => ({
  router: { push: vi.fn(), replace: vi.fn(), back: vi.fn() },
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/settings/profiles",
  useLocalSearchParams: () => ({}),
}));
vi.mock("../settings/agent-profiles-section", () => ({ AgentProfilesSection: () => null }));
vi.mock("@/hooks/use-daemon-config", () => ({
  useDaemonConfig: () => ({
    config: {
      providers: {
        "claude-work": { extends: "claude", label: "Work" },
        "codex-main": { extends: "codex", label: "Codex Main" },
        "gateway-openrouter": {
          extends: "claude",
          label: "OpenRouter",
          gateway: { id: "openrouter" },
        },
      },
    },
    isLoading: false,
    patchConfig: vi.fn(),
  }),
}));
vi.mock("@/hooks/use-providers-snapshot", () => ({
  useProvidersSnapshot: () => ({
    entries: [
      {
        provider: "claude",
        status: "unavailable",
        enabled: false,
        label: "Claude",
      },
      {
        provider: "claude-work",
        status: "ready",
        enabled: true,
        label: "Work",
        models: [
          {
            provider: "claude-work",
            id: "claude-sonnet-4-6",
            label: "Sonnet 4.6",
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
          {
            provider: "claude-work",
            id: "claude-opus-4-6",
            label: "Opus 4.6",
            thinkingOptions: [{ id: "high", label: "High" }],
          },
        ],
        modes: [
          { id: "plan", label: "Plan" },
          { id: "auto", label: "Auto" },
        ],
      },
      {
        provider: "codex-main",
        status: "ready",
        enabled: true,
        label: "Codex Main",
        models: [
          {
            provider: "codex-main",
            id: "gpt-5.4",
            label: "GPT-5.4",
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
        ],
        modes: [{ id: "auto", label: "Auto" }],
      },
      {
        provider: "gateway-account-openrouter",
        status: "ready",
        enabled: true,
        label: "OpenRouter",
        models: [
          {
            provider: "gateway-account-openrouter",
            id: "claude-sonnet-4-6",
            label: "Sonnet 4.6",
            thinkingOptions: [{ id: "high", label: "High" }],
          },
        ],
        modes: [{ id: "auto", label: "Auto" }],
      },
    ],
    isLoading: false,
  }),
}));
vi.mock("@/execution-installation/profile-library", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    fake.listeners.add(listener);
    return () => fake.listeners.delete(listener);
  };
  const read = () => fake.library;
  return {
    PROFILE_LIBRARY_HEADER: "X-Vorteo-Profile-Library",
    ProfileLibraryChanged: class extends Error {},
    ProfileLibraryRefused: class extends Error {},
    useProfileLibrary: () => {
      const library = useSyncExternalStore(subscribe, read, read) as ProfileLibrary;
      return {
        library,
        revision: fake.revision,
        unlink: fake.unlink,
        data: { profileReassign: fake.reassign },
        save: async (_revision: number, next: ProfileLibrary) => {
          expect(_revision).toBe(fake.revision);
          fake.revision += 1;
          fake.saves += 1;
          fake.library = next;
          for (const listener of fake.listeners) listener();
          return { profileLibrary: fake.library };
        },
      };
    },
  };
});

function seed(): ProfileLibrary {
  return {
    version: 2,
    profiles: [
      withProfileModels(
        {
          id: "shared-profile/claude/site-planner",
          name: "Site Planner",
          provider: "claude",
          instructions: "Check cabinet clearance first.",
          maxWorkers: 3,
          workerProfileIds: ["shared-profile/claude/reviewer"],
          quotaReservePolicy: { kind: "protected", cruisePct: 40, redlinePct: 15 },
        },
        [
          {
            provider: "claude",
            model: "claude-sonnet-4-6",
            modeId: "plan",
            thinkingOptionId: "medium",
          },
        ],
      ),
      withProfileModels(
        { id: "shared-profile/claude/reviewer", name: "Reviewer", provider: "claude" },
        [{ provider: "claude", model: "claude-opus-4-6" }],
      ),
      withProfileModels(
        { id: "shared-profile/claude/estimator", name: "Estimator", provider: "claude" },
        [{ provider: "claude", model: "claude-sonnet-4-6" }],
      ),
    ],
    defaultProfileId: "shared-profile/claude/site-planner",
    aliases: {},
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  fake.listeners.clear();
  vi.restoreAllMocks();
  fake.locked = false;
  fake.unlink = undefined;
  fake.reassign = false;
});

function makeBounds(width: number) {
  return {
    width: width >= 1200 ? width - 264 : width,
    height: 760,
    hasBackHeader: width < 1200,
    searching: false,
  };
}

async function mount(width: number) {
  fake.library = seed();
  fake.saves = 0;
  fake.revision = 1;
  await page.viewport(width, 844);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  container.style.margin = "0";
  document.body.appendChild(container);
  root = createRoot(container);
  const bounds = makeBounds(width);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={client}>
        <CombinedSettingsContext.Provider value={bounds}>
          <ProfileLibrarySection serverId="srv-host" onInstallation />
        </CombinedSettingsContext.Provider>
      </QueryClientProvider>,
    );
  });
}

const planner = "profile-library-row-shared-profile/claude/site-planner";
const reviewer = "profile-library-row-shared-profile/claude/reviewer";
const estimator = "profile-library-row-shared-profile/claude/estimator";
const byId = (id: string) => page.getByTestId(id);
const library = () => fake.library as ProfileLibrary;
const plannerModels = () =>
  profileModels(library().profiles.find((row) => row.name === "Site Planner")!);

function checkLayout() {
  expect(container!.querySelector("button button")).toBeNull();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
}

test.each([1440, 900, 390])(
  "the default lists protect both deletes and keep order and hidden fields at width %i",
  async (width) => {
    await mount(width);
    await expect.element(byId(planner)).toBeVisible();
    checkLayout();
    await expect.element(byId(reviewer + "-delete")).toBeDisabled();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await byId(estimator + "-delete").click();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Estimator"));
    expect(fake.saves).toBe(0);
    if (width === 1440) {
      await userEvent.dragAndDrop(byId(planner + "-move"), byId(reviewer + "-move"), { steps: 18 });
      // dnd-kit keeps a capture-phase document click suppressor armed for 50ms after drop;
      // on fast CPUs the next click lands inside that window unless we let it detach.
      await new Promise((resolve) => setTimeout(resolve, 60));
    } else {
      await byId(planner + "-move").click();
      await byId(planner + "-down").click();
    }
    await expect.poll(() => library().profiles[1]?.name).toBe("Site Planner");
    expect(library().defaultProfileId).toBe(seed().defaultProfileId);
    if (width === 390) await byId(planner).click();
    await expect.element(byId("profile-model-0-delete")).toBeDisabled();
    await expect.element(byId("profile-node-access-field")).toBeVisible();
    await byId("profile-library-add-model").click();
    await byId("flow-provider-codex").click();
    await byId("flow-model-gpt-5.4").click();
    await expect.element(byId("flow-effort")).toBeVisible();
    checkLayout();
    await byId("flow-model-done").click();
    // Permissions are set once for the profile, not per model.
    await expect.element(byId("profile-permissions-row")).toBeVisible();
    // On a phone-width screen the level list opens as a bottom sheet, which this browser test
    // cannot show: test-stubs/gorhom-bottom-sheet.ts renders the sheet as nothing. The phone sheet
    // with all five levels is checked in the Demo pictures instead.
    const choosesLevel = width !== 390;
    if (choosesLevel) {
      await byId("profile-permissions-level").click();
      await byId("profile-permissions-level-auto").click();
    }
    await expect.element(byId("profile-model-1")).toBeVisible();
    expect(plannerModels()).toHaveLength(1);
    checkLayout();
    await byId("profile-model-1-delete").click();
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining("GPT-5.4"));
    await expect.element(byId("profile-model-1")).toBeVisible();
    const handle = byId("profile-model-1-move");
    (handle.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await byId("profile-model-1-up").click();
    await byId("profile-library-save").click();
    await expect.poll(() => plannerModels()[0]?.provider).toBe("codex");
    const updated = library().profiles[1]!;
    expect(updated.permissionLevel).toBe(
      choosesLevel ? "auto" : seed().profiles[0]!.permissionLevel,
    );
    expect(updated).toMatchObject({
      maxWorkers: 3,
      workerProfileIds: seed().profiles[0]!.workerProfileIds,
      quotaReservePolicy: seed().profiles[0]!.quotaReservePolicy,
    });
    confirm.mockReturnValue(true);
    await byId("profile-model-0-delete").click();
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(plannerModels()).toHaveLength(2);
    await byId("profile-library-save").click();
    await expect.poll(() => plannerModels()).toHaveLength(1);
    if (width === 390) await byId("profile-library-back").click();
    await byId(estimator + "-delete").click();
    expect(confirm).toHaveBeenCalledTimes(4);
    await expect.poll(() => library().profiles).toHaveLength(2);
    await expect.element(byId(planner)).toBeVisible();
    checkLayout();
  },
);

test("even a simple preview asks first and a replacement preview shows the changed consequences", async () => {
  const target = seed().profiles[2]!;
  const impact = {
    revision: 1,
    target,
    affected: [],
    providerDefaults: [],
    defaultChanged: false,
    nextDefault: null,
    requiresConfirmation: false,
    confirmation: "first",
  };
  const updated = {
    ...impact,
    requiresConfirmation: true,
    confirmation: "second",
    affected: [{ ...seed().profiles[0], remaining: [seed().profiles[1]] }],
    defaultChanged: true,
    defaultChanges: [
      { kind: "provider", provider: "codex", previous: target, replacement: seed().profiles[1] },
    ],
  };
  const preview = vi.fn().mockResolvedValueOnce(impact).mockResolvedValueOnce(updated);
  const remove = vi.fn().mockResolvedValue({});
  fake.unlink = { preview, remove };
  await mount(390);
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  await byId(estimator + "-delete").click();
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining(target.name));
  expect(remove).not.toHaveBeenCalled();
  await byId(estimator + "-delete").click();
  expect(preview).toHaveBeenCalledTimes(2);
  for (const name of ["Site Planner", "Reviewer", "codex"])
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining(name));
  expect(remove).toHaveBeenCalledExactlyOnceWith(updated);
  expect(fake.saves).toBe(0);
});

test("deleting on a Host that can move references sends the profile chosen to take them", async () => {
  const target = seed().profiles[1];
  const impact = {
    revision: 1,
    target: { id: target.id, name: target.name },
    affected: [],
    providerDefaults: [],
    defaultChanged: false,
    nextDefault: null,
    confirmation: "moved",
  };
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(JSON.stringify(impact), { status: 200 }));
  const remove = vi.fn().mockResolvedValue({});
  fake.unlink = { preview: vi.fn(), remove };
  fake.reassign = true;
  // The phone sheet is stubbed out in this suite, so the dialog is checked as the desktop modal.
  await mount(1440);
  const confirm = vi.spyOn(window, "confirm");
  await byId(reviewer + "-delete").click();
  await byId("profile-delete-confirm").click();
  await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  // The default profile is suggested, and the preview and the commit both name it.
  const moved = { profileId: target.id, replacementProfileId: seed().defaultProfileId };
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toMatchObject(moved);
  expect(remove.mock.calls[0]?.[0]).toMatchObject({
    confirmation: "moved",
    replacementProfileId: seed().defaultProfileId,
  });
  expect(confirm).not.toHaveBeenCalled();
  expect(fake.saves).toBe(0);
});

test("a locked owner cannot edit a cached library", async () => {
  fake.locked = true;
  await mount(390);
  expect(container!.querySelector('[data-testid="profile-library"]')).toBeNull();
  expect(fake.saves).toBe(0);
});

test("a phone can save a subscription and gateway model with the same id in a new agent profile", async () => {
  await mount(390);
  await byId("profile-library-add-profile").click();
  await byId("flow-name").fill("Surveyor");
  for (const provider of ["claude", "gateway-account-openrouter"]) {
    await byId("profile-library-add-model").click();
    await byId("flow-provider-" + provider).click();
    await byId("flow-model-claude-sonnet-4-6").click();
    await byId("flow-model-done").click();
  }
  expect(fake.saves).toBe(0);
  await byId("profile-library-save").click();
  await expect.poll(() => fake.saves).toBe(1);
  const created = library().profiles.find((item) => item.name === "Surveyor")!;
  expect(profileModels(created).map(({ provider, model }) => [provider, model])).toEqual([
    ["claude", "claude-sonnet-4-6"],
    ["gateway-account-openrouter", "claude-sonnet-4-6"],
  ]);
});
