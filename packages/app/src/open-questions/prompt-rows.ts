import { useEffect, useSyncExternalStore, type ReactNode } from "react";

/**
 * A prompt that used to be its own block in the sidebar or a floating notice, now one member of
 * the global Questions list. Its source keeps deciding when it shows and what its buttons do; the
 * list only draws it and counts it.
 */
interface PromptBase {
  /** Unique and stable while the prompt lasts. */
  key: string;
  /** What it is about: a postponed prompt comes back when this changes, such as a newer version. */
  stamp: string;
  /** What its thumbnail says where a question names its kind of answer. */
  tag: string;
  /** The prompt in one line. A sidebar row fits about 28 characters, so what matters goes first. */
  line: string;
  /** Something is broken: it leads the list with the warning mark. */
  fault?: boolean;
  /** False while it waits for nothing, such as an install in progress. */
  counts?: boolean;
}

/** A prompt whose one line says it all: pressing the row does what its main button did. */
interface ActionPrompt extends PromptBase {
  /** What the line leaves out, shown under it in the full view. */
  detail?: string;
  /**
   * The interface may not work until this is dealt with: it stands right after what is broken,
   * and its row shows the main button too.
   */
  urgent?: boolean;
  openLabel: string;
  onOpen: () => void;
  /** The button that puts it away; its source remembers that as it always did. */
  dismissLabel: string;
  onDismiss: () => void;
  card?: undefined;
}

/**
 * A prompt with more to read before acting, such as an install that stops running agents.
 * Pressing its row only opens its card, which has its buttons; `leave` closes the full view first.
 */
interface CardPrompt extends PromptBase {
  detail?: undefined;
  urgent?: undefined;
  card: (leave: () => void) => ReactNode;
}

export type PromptRow = ActionPrompt | CardPrompt;

const NONE: readonly PromptRow[] = [];
// One entry for each mounted source, so two sources of one prompt cannot remove each other's row.
const published = new Set<PromptRow>();
const listeners = new Set<() => void>();
let rows: readonly PromptRow[] = NONE;

function commit(): void {
  const byKey = new Map<string, PromptRow[]>();
  for (const row of published) byKey.set(row.key, [...(byKey.get(row.key) ?? []), row]);
  rows = byKey.size === 0 ? NONE : [...byKey.values()].map(asOneRow).sort(inKeyOrder);
  for (const listener of listeners) listener();
}

/** The newest source's row. Each source keeps its own dismissal, so putting it away tells all. */
function asOneRow(sources: PromptRow[]): PromptRow {
  const newest = sources[sources.length - 1];
  if (sources.length === 1 || newest.card) return newest;
  return {
    ...newest,
    onDismiss: () => {
      for (const source of sources) if (!source.card) source.onDismiss();
    },
  };
}

function inKeyOrder(left: PromptRow, right: PromptRow): number {
  return left.key.localeCompare(right.key);
}

/** Lists one source's row until the returned function takes that source's row away again. */
export function publishPromptRow(row: PromptRow): () => void {
  published.add(row);
  commit();
  return () => {
    published.delete(row);
    commit();
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function listedPromptRows(): readonly PromptRow[] {
  return rows;
}

/** Lists a prompt in Questions while its source is mounted and passes a row; null lists nothing. */
export function usePublishPromptRow(row: PromptRow | null): void {
  useEffect(() => (row ? publishPromptRow(row) : undefined), [row]);
}

/** Every prompt currently listed, in a stable order. */
export function usePromptRows(): readonly PromptRow[] {
  return useSyncExternalStore(subscribe, listedPromptRows, listedPromptRows);
}
