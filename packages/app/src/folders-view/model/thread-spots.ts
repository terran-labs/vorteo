import {
  parseTreeFolderEntry,
  treeFolderEntry,
  type ThreadSpot,
  type TreeState,
} from "./tree-wire";

/*
 * A thread the owner drags keeps the spot it was put in, and every other thread sorts around it.
 * Folders keep the hand order they always have, so they cut a container's threads into runs: the
 * threads above the first folder, and those below each folder. A spot is a position in one run.
 * Pinned threads come before everything and are no part of this.
 */

type Spots = TreeState["treeSpots"];

/** The threads between two folders. `below` is the folder above them; null is the top. */
interface Run {
  below: string | null;
  threads: string[];
}

function runsOf(entries: readonly string[]): Run[] {
  let run: Run = { below: null, threads: [] };
  const runs = [run];
  for (const entry of entries) {
    const folderId = parseTreeFolderEntry(entry);
    if (folderId === null) run.threads.push(entry);
    else {
      run = { below: folderId, threads: [] };
      runs.push(run);
    }
  }
  return runs;
}

function spotOf(spots: Spots, container: string, entry: string): ThreadSpot | undefined {
  const spot = Object.hasOwn(spots, entry) ? spots[entry] : undefined;
  return spot?.container === container ? spot : undefined;
}

interface Placed {
  entry: string;
  at: number;
}

/**
 * One run in display order: each placed thread at its spot, the others in the order given. While
 * there are too few threads to reach a spot, its thread comes last.
 */
function aroundSpots(placed: readonly Placed[], loose: readonly string[]): string[] {
  // Two devices can put two threads in one spot; the entry then decides, the same everywhere.
  const waiting = placed.toSorted(
    (left, right) => left.at - right.at || (left.entry < right.entry ? -1 : 1),
  );
  const shown: string[] = [];
  let nextPlaced = 0;
  let nextLoose = 0;
  while (nextPlaced < waiting.length || nextLoose < loose.length) {
    const due = waiting[nextPlaced];
    if (due && (due.at <= shown.length || nextLoose === loose.length)) {
      shown.push(due.entry);
      nextPlaced += 1;
    } else {
      shown.push(loose[nextLoose]!);
      nextLoose += 1;
    }
  }
  return shown;
}

/**
 * One container's unpinned entries with its threads sorted around their spots. The saved order
 * says where the folders stand, which run a placed thread is in, and how many threads sort in each
 * run. A thread it does not mention joins the first run whose threads sort, or the top. When a
 * placed thread stands below another folder than its spot names, an edit that did not know the
 * spot came between, and its saved place counts instead.
 */
export function sortAroundSpots(input: {
  container: string;
  /** Saved entries in their order, folders the order does not mention last. */
  arranged: readonly string[];
  /** Every unpinned thread of the container, sorted. */
  threads: readonly string[];
  spots: Spots;
}): string[] {
  const { container, threads, spots } = input;
  const saved = runsOf(input.arranged);
  const runs = saved.map((run) => ({ below: run.below, placed: [] as Placed[], room: 0 }));
  const settled = new Set<string>();
  for (const [index, run] of runs.entries()) {
    for (const [position, entry] of saved[index]!.threads.entries()) {
      const spot = spotOf(spots, container, entry);
      if (!spot) {
        run.room += 1;
        continue;
      }
      run.placed.push({ entry, at: spot.below === run.below ? spot.at : position });
      settled.add(entry);
    }
  }
  const loose = threads.filter((entry) => !settled.has(entry));
  const joined = runs.find((run) => run.room > 0) ?? runs[0]!;
  joined.room += loose.length - runs.reduce((total, run) => total + run.room, 0);
  const entries: string[] = [];
  let taken = 0;
  for (const run of runs) {
    if (run.below !== null) entries.push(treeFolderEntry(run.below));
    for (const entry of aroundSpots(run.placed, loose.slice(taken, taken + run.room)))
      entries.push(entry);
    taken += run.room;
  }
  return entries;
}

/**
 * The spots a dropped thread changes: its own, and those of the placed threads it lands on or just
 * below. Those it lands on are pushed down by one. Those right above it that stood one lower only
 * because it was above them move up by one. Every other placed thread keeps its spot.
 */
export function spotsAfterDrop(input: {
  container: string;
  entry: string;
  /** The container's unpinned entries as drawn before the drop, and with the thread dropped. */
  before: readonly string[];
  entries: readonly string[];
  /** The position to give the dropped thread, when it is not simply where it landed. */
  at: number | undefined;
  spots: Spots;
}): Record<string, ThreadSpot> {
  const { container, entry, spots } = input;
  const run = runsOf(input.entries).find((candidate) => candidate.threads.includes(entry));
  if (!run) return {};
  const { below, threads } = run;
  const drawnBefore = runsOf(input.before).find((candidate) => candidate.below === below)?.threads;
  const changed: Record<string, ThreadSpot> = {};
  function placedAt(index: number): number | undefined {
    const spot = spotOf(spots, container, threads[index]!);
    return spot && (spot.below === below ? spot.at : index);
  }
  const landed = threads.indexOf(entry);
  for (let index = landed - 1; index >= 0; index -= 1) {
    // A thread that a short list draws above its number was not held down by the dropped one.
    const wasOneLower =
      placedAt(index) === index + 1 && drawnBefore?.[index + 1] === threads[index];
    if (!wasOneLower) break;
    changed[threads[index]!] = { container, below, at: index };
  }
  let taken = -1;
  for (let index = 0; index < landed; index += 1) {
    taken = Math.max(taken, changed[threads[index]!]?.at ?? placedAt(index) ?? -1);
  }
  taken = Math.max(input.at ?? landed, taken + 1);
  changed[entry] = { container, below, at: taken };
  for (let index = landed + 1; index < threads.length; index += 1) {
    const at = placedAt(index);
    if (at === undefined) continue;
    if (at > taken) break;
    taken += 1;
    changed[threads[index]!] = { container, below, at: taken };
  }
  return changed;
}

/** Containers' unpinned entries, by container key. */
export type ContainerEntries = ReadonlyMap<string, readonly string[]>;

/**
 * The spots to save after a folder was made, moved or taken away: a thread whose run changed with
 * that keeps the place it had among its neighbours, counted in the run it is in now, and in the
 * container it moved up to when its folder is gone. One that a short list drew above its number
 * stays as many places short of it, unless a thread that sorts follows it now.
 */
export function spotsAfterFolderEdit(input: {
  /** The changed containers as they are drawn before the edit, and in the order it leaves. */
  before: ContainerEntries;
  after: ContainerEntries;
  spots: Spots;
}): Record<string, ThreadSpot> {
  const { before, spots } = input;
  /** How many places short of its spot each placed thread is drawn. */
  const placed = new Map<string, number>();
  for (const [container, entries] of before) {
    for (const { below, threads } of runsOf(entries)) {
      for (const [at, entry] of threads.entries()) {
        const spot = spotOf(spots, container, entry);
        if (spot) placed.set(entry, spot.below === below ? Math.max(0, spot.at - at) : 0);
      }
    }
  }
  const changed: Record<string, ThreadSpot> = {};
  for (const [container, entries] of input.after) {
    const runsBefore = new Map(
      runsOf(before.get(container) ?? []).map((run) => [run.below, run.threads]),
    );
    for (const { below, threads } of runsOf(entries)) {
      const was = runsBefore.get(below);
      if (was?.length === threads.length && was.every((entry, at) => entry === threads[at]))
        continue;
      const lastSorted = threads.findLastIndex((entry) => !placed.has(entry));
      let taken = -1;
      for (const [index, entry] of threads.entries()) {
        const short = placed.get(entry);
        if (short === undefined) continue;
        taken = Math.max(taken + 1, index + (index < lastSorted ? 0 : short));
        changed[entry] = { container, below, at: taken };
      }
    }
  }
  return changed;
}

/**
 * A container's entries as they are saved. Pinned threads are drawn first whatever is saved, so
 * they are saved beside the threads that sort, in their own order: at the front, one that is
 * unpinned later would leave room for a thread above the container's first folder.
 */
export function withPinnedAmongThreads(input: {
  container: string;
  entries: readonly string[];
  pinned: ReadonlySet<string>;
  spots: Spots;
}): string[] {
  const { container, entries, pinned, spots } = input;
  const afterPinnedFolders = entries.findLastIndex(
    (entry) => pinned.has(entry) && parseTreeFolderEntry(entry) !== null,
  );
  const moving = new Set(
    entries.filter(
      (entry, index) =>
        index > afterPinnedFolders && pinned.has(entry) && parseTreeFolderEntry(entry) === null,
    ),
  );
  const rest = entries.filter((entry) => !moving.has(entry));
  const first = firstSortedThread({
    container,
    entries: rest.filter((entry) => !pinned.has(entry)),
    spots,
  });
  if (moving.size === 0 || first === undefined) return [...entries];
  const index = rest.indexOf(first);
  return [...rest.slice(0, index), ...moving, ...rest.slice(index)];
}

/** The first unpinned thread that sorts, which another one joins; undefined when none does. */
export function firstSortedThread(input: {
  container: string;
  entries: readonly string[];
  spots: Spots;
}): string | undefined {
  return input.entries.find(
    (entry) => parseTreeFolderEntry(entry) === null && !spotOf(input.spots, input.container, entry),
  );
}

/**
 * The entry a spot stands before: the thread that is there now or, with too few threads to reach
 * it, the folder that ends its run. Null is the end of the container.
 */
export function entryAtSpot(entries: readonly string[], spot: ThreadSpot): string | null {
  const runs = runsOf(entries);
  const index = Math.max(
    0,
    runs.findIndex((run) => run.below === spot.below),
  );
  const next = runs[index + 1];
  const end = next && next.below !== null ? treeFolderEntry(next.below) : null;
  return runs[index]!.threads[spot.at] ?? end;
}
