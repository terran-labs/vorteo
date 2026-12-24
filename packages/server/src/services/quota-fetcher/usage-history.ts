import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";
import type { ProviderUsage, ProviderUsageWindow } from "../../server/messages.js";
import { paceForecast, windowLengthFromName, type PaceForecast } from "./usage.js";

/** Long enough for a weekly window plus a day of the previous one. */
const RETENTION_MS = 8 * 24 * 60 * 60 * 1000;
/**
 * One sample per one-minute bucket, matching the daemon's background sampler: a reading replaces
 * the latest sample only when both fall in the same bucket. The buckets are fixed, so frequent
 * polling cannot keep sliding one sample forward and stop the series from growing.
 */
const SAMPLE_BUCKET_MS = 60 * 1000;
/**
 * Samples older than this are thinned to one per {@link COARSE_BUCKET_MS}. Eight days of
 * one-minute samples is 11,520 points per window, about 230 KB of JSON, so twenty account
 * windows would rewrite a 4.6 MB file every minute. Keeping full resolution for two days and
 * five-minute resolution after that holds each window near 4,600 points, about 1.8 MB for twenty.
 */
const FINE_RETENTION_MS = 48 * 60 * 60 * 1000;
const COARSE_BUCKET_MS = 5 * 60 * 1000;
/** Points sent per window; the sidebar chart is a few dozen pixels wide. */
const MAX_SENT_POINTS = 96;
/** How far back the fine series sent on request reaches: an hour-scale chart's past half. */
const RECENT_HISTORY_MS = 3 * 60 * 60 * 1000;
const WRITE_DELAY_MS = 5_000;

const FileSchema = z.object({
  version: z.literal(1),
  /** `${providerId}\u0000${windowId}` to [epoch ms, used percent] pairs, oldest first. */
  series: z.record(z.string(), z.array(z.tuple([z.number(), z.number()]))),
});

function windowUsed(window: ProviderUsageWindow): number | null {
  let used: number | null = null;
  if (typeof window.usedPct === "number") used = window.usedPct;
  else if (typeof window.remainingPct === "number") used = 100 - window.remainingPct;
  return used !== null && Number.isFinite(used) ? Math.min(100, Math.max(0, used)) : null;
}

/**
 * Keeps the newest sample in each five-minute bucket older than the fine window. Points are
 * oldest first, so a later point in the same bucket replaces the one before it.
 */
function coarsen(points: [number, number][], fineCutoff: number): [number, number][] {
  const kept: [number, number][] = [];
  for (const point of points) {
    const previous = kept[kept.length - 1];
    if (
      point[0] < fineCutoff &&
      previous &&
      previous[0] < fineCutoff &&
      Math.floor(previous[0] / COARSE_BUCKET_MS) === Math.floor(point[0] / COARSE_BUCKET_MS)
    ) {
      kept[kept.length - 1] = point;
    } else {
      kept.push(point);
    }
  }
  return kept;
}

/**
 * The forecast on the wire, with the older `runsOutAt` and `shortfallPct` set from it so clients
 * that predate the forecast show the same moment. Without a forecast no pace is known, so no
 * client may show a run-out either.
 */
function paceFields(
  window: ProviderUsageWindow,
  forecast: PaceForecast | null,
): Partial<ProviderUsageWindow> {
  if (forecast) {
    return {
      forecast: { pctPerHour: forecast.pctPerHour, runsOutAt: forecast.runsOutAt },
      runsOutAt: forecast.runsOutAt,
      shortfallPct: forecast.shortfallPct,
    };
  }
  return window.runsOutAt ? { runsOutAt: null, shortfallPct: null } : {};
}

/** Evenly thins a series to at most `max` points, always keeping the newest. */
function thin(points: readonly [number, number][], max: number): [number, number][] {
  if (points.length <= max) return [...points];
  const step = (points.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, index) => points[Math.round(index * step)]!);
}

/**
 * Each account window's used percent over time, so clients can draw how usage climbed rather
 * than only where it stands. Fed by every fresh usage fetch and kept across daemon restarts.
 */
export class ProviderUsageHistory {
  private series = new Map<string, [number, number][]>();
  private loaded: Promise<void> | null = null;
  /** Samples recorded since the last save. Nothing else may reach the file. */
  private unsaved = false;
  private writeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly options: { file: string | null; logger: Logger; now?: () => number },
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Loads saved samples once; a missing or unreadable file starts an empty history. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      const file = this.options.file;
      if (!file) return;
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        // No file is a first run. Anything else is worth a line: the next save replaces the file.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.options.logger.warn({ err: error }, "Could not read provider usage history");
        }
        return;
      }
      try {
        const parsed = FileSchema.safeParse(JSON.parse(text));
        if (parsed.success) {
          this.series = new Map(Object.entries(parsed.data.series));
          return;
        }
      } catch {
        // Not JSON; reported below with a file of the wrong shape.
      }
      this.options.logger.warn(
        { file },
        "Provider usage history is damaged; it rebuilds from the next readings",
      );
    })();
    return this.loaded;
  }

  async record(providers: readonly ProviderUsage[], at = this.now()): Promise<void> {
    await this.load();
    this.recordLoaded(providers, at);
  }

  /** Records without waiting; call only after `load()` has settled. */
  recordLoaded(providers: readonly ProviderUsage[], at = this.now()): void {
    const cutoff = at - RETENTION_MS;
    const fineCutoff = at - FINE_RETENTION_MS;
    let changed = false;
    for (const provider of providers) {
      if (provider.status !== "available") continue;
      for (const window of provider.windows) {
        const used = windowUsed(window);
        if (used === null) continue;
        const key = `${provider.providerId}\u0000${window.id}`;
        const points = (this.series.get(key) ?? []).filter(([time]) => time >= cutoff);
        const last = points[points.length - 1];
        const sameBucket =
          last && Math.floor(last[0] / SAMPLE_BUCKET_MS) === Math.floor(at / SAMPLE_BUCKET_MS);
        if (sameBucket) points[points.length - 1] = [at, used];
        else points.push([at, used]);
        this.series.set(key, coarsen(points, fineCutoff));
        changed = true;
      }
    }
    if (!changed) return;
    this.unsaved = true;
    this.scheduleWrite();
  }

  /**
   * The providers with each window's recent history, thinned for the wire, and its pace
   * forecast from the full history, as of the reading. The forecast's run-out also fills the older `runsOutAt` and
   * `shortfallPct`, so clients that predate the forecast show the same moment.
   */
  attach(providers: readonly ProviderUsage[], now = this.now()): ProviderUsage[] {
    return providers.map((provider) => ({
      ...provider,
      windows: provider.windows.map((window) => {
        const points = this.series.get(`${provider.providerId}\u0000${window.id}`) ?? [];
        // A reading served again while its provider backs off or waits between polls is as old
        // as its last recorded sample, so its run-out stays where it was.
        const readAt = Math.min(now, points[points.length - 1]?.[0] ?? now);
        const forecast = paceForecast({
          usedPct: windowUsed(window),
          resetsAt: window.resetsAt,
          lengthMs: window.lengthMs ?? windowLengthFromName(window),
          history: points,
          now: readAt,
        });
        return {
          ...window,
          // One reading is a position, not a history.
          ...(points.length < 2
            ? {}
            : {
                history: thin(points, MAX_SENT_POINTS).map(([time, usedPct]) => ({
                  at: new Date(time).toISOString(),
                  usedPct,
                })),
              }),
          ...paceFields(window, forecast),
        };
      }),
    }));
  }

  /**
   * The providers with each window's samples from the last three hours as they are stored, one a
   * minute, for a client drawing an hour-scale chart. Added only when a client asks: it is up to
   * 180 points a window, where `history` is 96 for the whole week. A window with no sample in
   * that time gets an empty series, which says the host looked and found none.
   */
  withRecent(providers: readonly ProviderUsage[], now = this.now()): ProviderUsage[] {
    const since = now - RECENT_HISTORY_MS;
    return providers.map((provider) => ({
      ...provider,
      windows: provider.windows.map((window) => ({
        ...window,
        recentHistory: (this.series.get(`${provider.providerId}\u0000${window.id}`) ?? [])
          .filter(([time]) => time >= since && time <= now)
          .map(([time, usedPct]) => ({ at: new Date(time).toISOString(), usedPct })),
      })),
    }));
  }

  private scheduleWrite(): void {
    if (!this.options.file || this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      void this.flush();
    }, WRITE_DELAY_MS);
    this.writeTimer.unref?.();
  }

  /**
   * Saves samples recorded since the last save, atomically so a crash never leaves a half-written
   * file. Shutdown always calls this, including in a worker stopped before its first reading. That
   * worker has not loaded the file, so its empty history must never replace it: a Host update
   * starts and stops such a worker within seconds, and each one used to erase the history.
   */
  async flush(): Promise<void> {
    const file = this.options.file;
    if (!file || !this.loaded) return;
    await this.loaded;
    if (!this.unsaved) return;
    this.unsaved = false;
    const body = JSON.stringify({ version: 1, series: Object.fromEntries(this.series) });
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, body, "utf8");
      await rename(`${file}.tmp`, file);
    } catch (error) {
      this.unsaved = true;
      this.options.logger.warn({ err: error }, "Could not save provider usage history");
    }
  }
}
