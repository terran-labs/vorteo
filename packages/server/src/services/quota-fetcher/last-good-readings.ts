import { readFile } from "node:fs/promises";
import type { Logger } from "pino";
import { z } from "zod";
import { ProviderUsageSchema } from "@getpaseo/protocol/messages";
import { writeJsonFileAtomic } from "../../server/atomic-file.js";
import type { ProviderUsage } from "../../server/messages.js";

/** Marks a reading handed out again because the check after it failed. */
export const KEPT_READING_DETAIL = "usage-check-failed";

/**
 * How old a last good reading may be and still stand in for a failed check. The same half hour
 * the account order accepts for a reading Claude throttles (THROTTLED_READING_MAX_AGE_MS):
 * failed checks retry after 2, 4, 8, then 10 minutes, so anything near the ordinary five
 * minutes would end before the second retry. Past it the failure is reported as before.
 */
export const KEPT_READING_MAX_AGE_MS = 30 * 60_000;

/** The reading says a check failed and an earlier reading stands in for it. */
export function isKeptReading(reading: Pick<ProviderUsage, "details">): boolean {
  return reading.details?.some(({ id }) => id === KEPT_READING_DETAIL) ?? false;
}

const StoredSchema = z.object({ version: z.literal(1), readings: z.array(ProviderUsageSchema) });

/**
 * Each account's last good usage reading, kept through failed checks and across a restart. A
 * failed check used to replace the reading with an error, so the account showed no plan and no
 * usage until a check succeeded, and no thread could move onto it meanwhile. A kept reading
 * keeps the time it was taken, so it reads as old everywhere and never as a new measurement.
 */
export class LastGoodReadings {
  private readonly readings = new Map<string, ProviderUsage>();
  private loaded: Promise<void> | null = null;
  /** Accounts forgotten before the file was read; "all" forgets whatever the file holds. */
  private forgotten: Set<string> | "all" = new Set();
  private unsaved = false;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly options: { file: string | null; logger: Logger }) {}

  load(): Promise<void> {
    this.loaded ??= this.read();
    return this.loaded;
  }

  private async read(): Promise<void> {
    const { file, logger } = this.options;
    const forgotten = this.forgotten;
    this.forgotten = new Set();
    if (!file || forgotten === "all") return;
    try {
      const stored = StoredSchema.parse(JSON.parse(await readFile(file, "utf8")));
      for (const reading of stored.readings) {
        const known = this.readings.has(reading.providerId) || forgotten.has(reading.providerId);
        if (!known) this.readings.set(reading.providerId, reading);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        logger.warn({ err: error }, "Could not read the last good usage readings");
    }
  }

  /** Remembers a reading its provider answered just now. */
  keep(reading: ProviderUsage): void {
    this.readings.set(reading.providerId, reading);
    this.unsaved = true;
  }

  /** Something about the account changed (a sign-in, a reset, its switch): its reading is void. */
  forget(providerId?: string): void {
    if (providerId === undefined) {
      if (!this.loaded) this.forgotten = "all";
      this.unsaved ||= this.readings.size > 0 || !this.loaded;
      this.readings.clear();
      return;
    }
    if (!this.loaded && this.forgotten !== "all") this.forgotten.add(providerId);
    // Deleted first: `||=` would skip it while an earlier change is still unsaved.
    const known = this.readings.delete(providerId);
    this.unsaved ||= known || !this.loaded;
  }

  /** The account's last good reading, marked, while it is young enough; otherwise null. */
  standIn(providerId: string, nowMs: number): ProviderUsage | null {
    const reading = this.readings.get(providerId);
    const age = nowMs - Date.parse(reading?.fetchedAt ?? "");
    if (!reading || !(age >= 0 && age <= KEPT_READING_MAX_AGE_MS)) return null;
    return {
      ...reading,
      details: [
        ...(reading.details ?? []),
        {
          id: KEPT_READING_DETAIL,
          label: "Updates",
          value: "The last usage check failed. This is the reading from before it.",
        },
      ],
    };
  }

  /** Saves atomically, one write at a time. A service that never loaded the file never replaces it. */
  flush(): Promise<void> {
    this.saving = this.saving.then(() => this.write());
    return this.saving;
  }

  private async write(): Promise<void> {
    const { file, logger } = this.options;
    if (!file || !this.loaded) return;
    await this.loaded;
    if (!this.unsaved) return;
    this.unsaved = false;
    try {
      // Its own temporary name per write: two Host processes overlapping in an update never mix.
      await writeJsonFileAtomic(file, { version: 1, readings: [...this.readings.values()] });
    } catch (error) {
      this.unsaved = true;
      logger.warn({ err: error }, "Could not save the last good usage readings");
    }
  }
}
