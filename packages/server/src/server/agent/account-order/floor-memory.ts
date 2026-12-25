import { capacityOf, type RowFacts } from "./walk.js";

/** How long a reading at the floor that names no reset still holds its connection. */
const FLOOR_READING_WITHOUT_RESET_MS = 30 * 60_000;

/**
 * How long after its start the daemon holds automatic work on a connection with a floor while
 * no usage reading has arrived at all. The first sample normally follows within a minute.
 */
const FIRST_READING_WAIT_MS = 3 * 60_000;

/**
 * How long a judgement that a thread may use up its connection stands for unjudged turns: as
 * long as the longest wait between two blocked-work reviews, so the next one finds it standing.
 */
const SPEND_JUDGEMENT_MS = 30 * 60_000;

interface KnownFloorReading {
  readonly windowId: string;
  readonly label: string;
  readonly remainingPct: number;
  readonly resetsAt: string | null;
  /** The reading stops counting here: its window's reset, or a bound when it names none. */
  readonly untilMs: number;
}

/**
 * The last reading that showed each connection at its owner's floor, kept until the limiting
 * window resets. A usage check that fails, a list emptied for a recheck, or a reading too old to
 * judge never releases a floor hold: the move rule reads the connection as it last was. A newer
 * reading with room, a provider refusal or the window's reset ends it. Keyed by connection and
 * model, because limits are scoped to the model.
 * KNOWN-LIMITATION(account-order-floor-memory): kept in memory, so a daemon restart forgets it;
 * until the first reading after a start, automatic work on a connection with a floor waits for
 * FIRST_READING_WAIT_MS at most, then runs as on a connection nothing is known about; accepted
 * because the daemon samples usage within a minute of starting, and holding longer on no
 * evidence would strand turns when usage checks are down; to close: keep these readings with the
 * daemon's state.
 */
export class FloorMemory {
  private readonly known = new Map<string, KnownFloorReading>();
  private readonly spending = new Map<string, number>();
  private firstAskedAtMs: number | null = null;
  private sampled = false;

  /**
   * The order judged this thread on a connection under a floor that yields, and nothing has
   * room: the thread uses that connection up. Turns nobody judges pass for half an hour on
   * that judgement, then ask again.
   */
  allowSpend(threadId: string, nowMs: number): void {
    if (this.spending.size >= 1_000) this.spending.clear();
    this.spending.set(threadId, nowMs);
  }

  maySpend(threadId: string, nowMs: number): boolean {
    const judgedAt = this.spending.get(threadId);
    return judgedAt !== undefined && nowMs - judgedAt < SPEND_JUDGEMENT_MS;
  }

  /** A usage sample arrived: from now on only readings decide, never the wait after a start. */
  noteSample(): void {
    this.sampled = true;
  }

  /** No reading has arrived since the daemon started, and the wait for the first is not over. */
  waitsForFirstReading(nowMs: number): boolean {
    if (this.sampled) return false;
    this.firstAskedAtMs ??= nowMs;
    return nowMs - this.firstAskedAtMs < FIRST_READING_WAIT_MS;
  }

  /**
   * Learns from the row, and returns it as the move rule should read it: unchanged when its
   * reading can be judged, otherwise with the last reading that showed it at its floor.
   */
  read(row: RowFacts, model: string, nowMs: number): RowFacts {
    const key = `${row.providerId}\n${model}`;
    if (row.floorPct === undefined) {
      this.known.delete(key);
      return row;
    }
    const capacity = capacityOf(row, nowMs);
    if (capacity.kind === "limited" && capacity.atFloor && capacity.binding) {
      const readAtMs = Date.parse(row.usage?.fetchedAt ?? "");
      const bound = (Number.isFinite(readAtMs) ? readAtMs : nowMs) + FLOOR_READING_WITHOUT_RESET_MS;
      this.known.set(key, { ...capacity.binding, untilMs: capacity.resetAtMs ?? bound });
      return row;
    }
    const known = this.known.get(key);
    // Room, a refusal or an empty window is newer knowledge; so is a floor the owner lowered.
    if (
      capacity.kind !== "unmeasured" ||
      !known ||
      known.untilMs <= nowMs ||
      known.remainingPct > row.floorPct
    ) {
      this.known.delete(key);
      return row;
    }
    const { windowId: id, label, remainingPct, resetsAt } = known;
    return Object.assign({}, row, {
      usage: {
        fetchedAt: new Date(nowMs).toISOString(),
        windows: [{ id, label, remainingPct, resetsAt }],
      },
    });
  }
}
