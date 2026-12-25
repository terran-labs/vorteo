import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { InstallationSettingsSchema } from "@getpaseo/protocol/installation-settings";
import { ACCOUNT_ORDER_MOVES_SETTINGS_FILE } from "./account-order-moves-file.js";
import { SettingsEnvironmentFake } from "./fakes.js";
import { createSettingsJournal } from "./runtime.js";
import { InstallationSettingsService } from "./service.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

async function savedWithMoves() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-settings-moves-"));
  directories.push(directory);
  const host = new SettingsEnvironmentFake("host");
  const service = new InstallationSettingsService(createSettingsJournal(directory), [host]);
  await service.reconcile();
  await service.update({
    expectedRevision: service.snapshot().revision,
    settings: { accountOrderMoves: { enabled: true, afterLast: "ask" } },
  });
  return { directory, host, service };
}

test("state.json never holds the setting, so an older coordinator can still read it", async () => {
  const { directory, service } = await savedWithMoves();
  expect(service.snapshot().settings?.accountOrderMoves).toEqual({
    enabled: true,
    afterLast: "ask",
  });
  const state = readFileSync(path.join(directory, "state.json"), "utf8");
  expect(state).not.toContain("accountOrderMoves");
  expect(
    JSON.parse(readFileSync(path.join(directory, ACCOUNT_ORDER_MOVES_SETTINGS_FILE), "utf8")),
  ).toMatchObject({ version: 1, settings: { enabled: true, afterLast: "ask" } });
  for (const file of readdirSync(path.join(directory, "backups")))
    expect(readFileSync(path.join(directory, "backups", file), "utf8")).not.toContain(
      "accountOrderMoves",
    );
});

// A connection's floor is a policy key an older coordinator's strict parser refuses, so it is
// kept beside state.json in the same way and a rolled-back coordinator still starts.
test("a connection's floor never reaches state.json or a backup, and survives a restart", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-settings-floors-"));
  directories.push(directory);
  const host = new SettingsEnvironmentFake("host");
  host.config.providers = {
    "claude-account": { extends: "claude", label: "Claude 1", enabled: true },
  };
  host.config.accountOrderFloor = true;
  const service = new InstallationSettingsService(createSettingsJournal(directory), [host]);
  const initial = await service.reconcile();
  const definitions = structuredClone(initial.settings?.providerDefinitions ?? []);
  definitions[0]!.policy.moveOnAtPct = 15;
  await service.update({
    expectedRevision: initial.revision,
    settings: { providerDefinitions: definitions },
  });
  expect(readFileSync(path.join(directory, "state.json"), "utf8")).not.toContain("moveOnAtPct");
  for (const file of readdirSync(path.join(directory, "backups")))
    expect(readFileSync(path.join(directory, "backups", file), "utf8")).not.toContain(
      "moveOnAtPct",
    );
  const restarted = new InstallationSettingsService(createSettingsJournal(directory), [host]);
  expect(restarted.snapshot().settings?.providerDefinitions?.[0]?.policy.moveOnAtPct).toBe(15);
});

test("a restarted coordinator reads the setting back from its own file", async () => {
  const { directory, host, service } = await savedWithMoves();
  const restarted = new InstallationSettingsService(createSettingsJournal(directory), [host]);
  expect(restarted.snapshot()).toEqual(service.snapshot());
});

test("an installation that never sets it gets no extra file", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "installation-settings-moves-"));
  directories.push(directory);
  const service = new InstallationSettingsService(createSettingsJournal(directory), [
    new SettingsEnvironmentFake("host"),
  ]);
  await service.reconcile();
  expect(existsSync(path.join(directory, ACCOUNT_ORDER_MOVES_SETTINGS_FILE))).toBe(false);
});

test("an older coordinator's strict settings parser still loads state.json and backups", async () => {
  const { directory } = await savedWithMoves();
  // The settings schema without the new key is exactly what an older coordinator validates.
  const OlderSettings = InstallationSettingsSchema.omit({ accountOrderMoves: true });
  const parseOlder = (snapshot: { settings: unknown; conflicts?: { candidates: object } }) => {
    if (snapshot.settings !== null) OlderSettings.parse(snapshot.settings);
    for (const candidate of Object.values(snapshot.conflicts?.candidates ?? {}))
      OlderSettings.parse(candidate);
  };
  const state = JSON.parse(readFileSync(path.join(directory, "state.json"), "utf8"));
  expect(() => parseOlder(state)).not.toThrow();
  const backups = path.join(directory, "backups");
  for (const file of readdirSync(backups)) {
    const backup = JSON.parse(readFileSync(path.join(backups, file), "utf8"));
    expect(() => parseOlder(backup.previous)).not.toThrow();
    for (const observed of Object.values(backup.observations ?? {}))
      expect(() => OlderSettings.parse(observed)).not.toThrow();
  }
  // Control: with the key inline, the older parser refuses the settings.
  const inline = { ...state.settings, accountOrderMoves: { enabled: true, afterLast: "ask" } };
  expect(() => OlderSettings.parse(inline)).toThrow();
});
