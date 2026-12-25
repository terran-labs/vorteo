import { expect, type Locator, type Page } from "@playwright/test";
import type { SharedProviderPreferences } from "@getpaseo/protocol/messages";
import { connectDaemonClient } from "./daemon-client-loader";

interface ProfileConfigClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  getDaemonConfig(): Promise<{ config: { sharedProviderPreferences?: SharedProviderPreferences } }>;
  patchDaemonConfig(config: {
    sharedProviderPreferences: SharedProviderPreferences;
    expectedProviderPreferencesRevision: number | null;
  }): Promise<unknown>;
}

/** Mock catalog ids are the labels in kebab case, so tests may name a model either way. */
function mockModelId(model: string): string {
  return model.trim().toLowerCase().replace(/\s+/g, "-");
}

/**
 * Adds a shared mock profile that pins `model`, leaving the host's other profiles in place.
 * The default profile fixture restores the host's profiles after the test.
 */
async function ensureMockModelProfile(model: string): Promise<string> {
  const modelId = mockModelId(model);
  const profileId = `e2e-mock-${modelId}`;
  const client = await connectDaemonClient<ProfileConfigClient>({
    clientIdPrefix: "model-profile-e2e",
  });
  try {
    const current = (await client.getDaemonConfig()).config.sharedProviderPreferences;
    const providers: SharedProviderPreferences["providers"] = { ...current?.providers };
    const mock = providers.mock ?? {
      defaults: {},
      workflows: [],
      preferredModels: [],
      preferredThinkingOptions: [],
      defaultWorkflowId: null,
    };
    if (!mock.workflows.some((workflow) => workflow.id === profileId)) {
      providers.mock = {
        ...mock,
        workflows: [
          ...mock.workflows,
          { id: profileId, name: `E2E ${modelId}`, provider: "mock", model: modelId },
        ],
      };
      await client.patchDaemonConfig({
        sharedProviderPreferences: {
          version: 1,
          revision: current?.revision ?? 0,
          providers,
          legacyProfiles: current?.legacyProfiles ?? {},
        },
        expectedProviderPreferencesRevision: current?.revision ?? null,
      });
    }
  } finally {
    await client.close().catch(() => undefined);
  }
  return profileId;
}

/**
 * Chooses a model by choosing a profile that pins it, from the composer's profile selector.
 */
export async function chooseMockModelProfile(page: Page, model: string): Promise<void> {
  await chooseProfile(page, { provider: "mock", profileId: await ensureMockModelProfile(model) });
}

/** The composer's open selector, with its Profiles and Manual tabs. */
function profilePicker(page: Page) {
  return page.getByTestId("unified-composer-popover").filter({ visible: true });
}

/** Opens the composer's selector, which holds its hosts, profiles and manual choices. */
export async function openComposerPicker(page: Page): Promise<Locator> {
  const picker = profilePicker(page);
  if (!(await picker.isVisible())) {
    await page.getByTestId("agent-preset-selector").filter({ visible: true }).first().click();
    await expect(picker).toBeVisible({ timeout: 30_000 });
  }
  return picker;
}

/** Closes the composer's selector if a choice in it has not already done so. */
export async function closeComposerPicker(page: Page): Promise<void> {
  const picker = profilePicker(page);
  await expect(async () => {
    if (await picker.isVisible()) await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0, { timeout: 2000 });
  }).toPass({ timeout: 30_000 });
}

/** Opens the composer's selector on its saved profiles. */
export async function openProfilePicker(page: Page): Promise<void> {
  const picker = await openComposerPicker(page);
  await picker.getByTestId("unified-tab-profiles").click();
  await expect(picker.getByTestId("unified-panel-profiles")).toBeVisible();
}

/** A shared profile's row in the open selector. */
export function profilePickerRow(page: Page, input: { provider: string; profileId: string }) {
  return profilePicker(page).getByTestId(
    `unified-profile-row-shared-profile/${input.provider}/${input.profileId}`,
  );
}

/**
 * Chooses a shared profile by id. Shared profiles name a provider type and the account order picks
 * who runs it; `account` pins one account first, from the Manual tab.
 */
export async function chooseProfile(
  page: Page,
  input: { provider: string; profileId: string; account?: string },
): Promise<void> {
  await openProfilePicker(page);
  const picker = profilePicker(page);
  if (input.account) {
    await picker.getByTestId("unified-tab-manual").click();
    await picker.getByTestId("unified-manual-account-trigger").click();
    await picker.getByTestId(`unified-manual-account-option-${input.account}`).click();
    await picker.getByTestId("unified-tab-profiles").click();
  }
  await profilePickerRow(page, input).click({ timeout: 30_000 });
  await expect(picker).toHaveCount(0);
}

/**
 * Since 70639f19a, applying a profile to a running thread first offers to switch it in place.
 * Recreating it as a new task goes through that sheet's new task choice to the handoff modal.
 */
export async function chooseNewTaskForProfile(page: Page): Promise<void> {
  await page.getByTestId("profile-switch-new-task").click();
  await expect(page.getByTestId("preset-handoff-modal")).toBeVisible({ timeout: 30_000 });
}

/** Opens an account's Profiles. Leaving a profile page can return to its still open details. */
export async function openProviderProfiles(page: Page, label: string) {
  const tabs = page.getByTestId("provider-settings-tabs");
  await expect(async () => {
    if (!(await tabs.isVisible()))
      await page
        .getByRole("button", { name: `${label} provider details`, exact: true })
        .click({ timeout: 2000 });
    await expect(tabs).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 30_000 });
  await tabs.getByText("Profiles", { exact: true }).click();
}
