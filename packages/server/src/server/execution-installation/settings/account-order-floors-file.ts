import { z } from "zod";
import type { SettingsBackup } from "./service.js";
import type {
  InstallationSettings,
  InstallationSettingsSnapshot,
} from "@getpaseo/protocol/installation-settings";

/**
 * COMPAT(accountOrderFloor): added 2026-12-24. A coordinator from before the floor parses
 * `state.json` (and its backups) strictly and refuses to start with an unknown policy key. So
 * `state.json` never holds a connection's `moveOnAtPct`: the journal moves the floors into
 * `account-order-floors.json` beside it on every write and puts them back on read, and the
 * settings service never sees the difference. Older coordinators never read that file, so they
 * start as before and store no floor; after a rollback and a later upgrade the owner's floors
 * come back, for every connection that still exists.
 *
 * The file is written before `state.json` and is not paired with it: a floor belongs to a
 * connection by its id and to nothing else in the settings, so whichever `state.json` survives a
 * stop between the two writes reads correctly with either set of floors. The worst case is a
 * floor one save newer than the rest, on a save whose caller was told it failed.
 */
export const ACCOUNT_ORDER_FLOORS_SETTINGS_FILE = "account-order-floors.json";

/** Floors by connection id. */
const FloorsSchema = z.record(z.string().min(1), z.number().int().min(0).max(90));
type Floors = z.infer<typeof FloorsSchema>;

const HeldFloorsSchema = z.strictObject({
  version: z.literal(1),
  /** The canonical settings' floors. */
  settings: FloorsSchema,
  /** Each conflict candidate's floors, by environment. */
  candidates: z.record(z.string().min(1), FloorsSchema),
});
export type HeldAccountFloors = z.infer<typeof HeldFloorsSchema>;

const NO_HELD_FLOORS: HeldAccountFloors = { version: 1, settings: {}, candidates: {} };

/** Removes every floor from the settings, in place, and returns them. */
function take(settings: InstallationSettings): Floors {
  const floors: Floors = {};
  for (const { id, policy } of settings.providerDefinitions ?? []) {
    if (policy.moveOnAtPct === undefined) continue;
    floors[id] = policy.moveOnAtPct;
    delete policy.moveOnAtPct;
  }
  return floors;
}

function put(settings: InstallationSettings, floors: Floors | undefined): void {
  if (!floors) return;
  for (const { id, policy } of settings.providerDefinitions ?? []) {
    const floor = floors[id];
    if (floor !== undefined) policy.moveOnAtPct = floor;
  }
}

/** The snapshot as `state.json` stores it, and the floors that go beside it. */
export function splitAccountFloors(snapshot: InstallationSettingsSnapshot): {
  state: InstallationSettingsSnapshot;
  held: HeldAccountFloors;
} {
  const state = structuredClone(snapshot);
  const held: HeldAccountFloors = { version: 1, settings: {}, candidates: {} };
  if (state.settings) held.settings = take(state.settings);
  for (const [environment, candidate] of Object.entries(state.conflicts?.candidates ?? {})) {
    const floors = take(candidate);
    if (Object.keys(floors).length > 0) held.candidates[environment] = floors;
  }
  return { state, held };
}

export function mergeAccountFloors(
  snapshot: InstallationSettingsSnapshot,
  held: HeldAccountFloors,
): InstallationSettingsSnapshot {
  if (!holdsAccountFloors(held)) return snapshot;
  const merged = structuredClone(snapshot);
  if (merged.settings) put(merged.settings, held.settings);
  for (const [environment, candidate] of Object.entries(merged.conflicts?.candidates ?? {}))
    put(candidate, held.candidates[environment]);
  return merged;
}

export function holdsAccountFloors(held: HeldAccountFloors): boolean {
  return Object.keys(held.settings).length > 0 || Object.keys(held.candidates).length > 0;
}

/** The kept floors, or none when the file is missing or unreadable. */
export function parseHeldAccountFloors(text: string | null): HeldAccountFloors {
  if (text === null) return NO_HELD_FLOORS;
  try {
    const parsed = HeldFloorsSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : NO_HELD_FLOORS;
  } catch {
    return NO_HELD_FLOORS;
  }
}

/** A backup as an older coordinator can read it: without any floor. */
export function withoutAccountFloors(backup: SettingsBackup): SettingsBackup {
  const observations = structuredClone(backup.observations);
  for (const settings of Object.values(observations)) take(settings);
  return { ...backup, previous: splitAccountFloors(backup.previous).state, observations };
}
