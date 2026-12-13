import type { AgentBackgroundWorkItem } from "./agent-sdk-types.js";

/**
 * The list rides on every snapshot of its agent, so nothing a provider reports may make it
 * large. A backgrounded heredoc can be tens of kilobytes on its own.
 */
export const BACKGROUND_WORK_LIMITS = {
  title: 300,
  detail: 2000,
  summary: 1000,
  items: 50,
  ended: 10,
};

/** Clips display text, marking what was cut the way Claude Code marks its own clipped text. */
export function clipBackgroundWorkText(value: string, limit: number): string {
  if (value.length <= limit) return value;
  // A provider report can cross both the host and worker bounds.
  if (/^… \[\+\d{1,16} chars\]$/.test(value.slice(limit))) return value;
  return `${value.slice(0, limit)}… [+${value.length - limit} chars]`;
}

function clipOptional<T extends string | null | undefined>(value: T, limit: number): T {
  return typeof value === "string" ? (clipBackgroundWorkText(value, limit) as T) : value;
}

/** When a report overflows, keep running work first and fill remaining slots with recent outcomes. */
function selectBackgroundWork(
  items: readonly AgentBackgroundWorkItem[],
): AgentBackgroundWorkItem[] {
  const running = items.filter((item) => item.status === "running");
  if (running.length >= BACKGROUND_WORK_LIMITS.items)
    return running.slice(-BACKGROUND_WORK_LIMITS.items);
  const ended = items.filter((item) => item.status !== "running");
  const remaining = Math.min(
    BACKGROUND_WORK_LIMITS.ended,
    BACKGROUND_WORK_LIMITS.items - running.length,
  );
  if (ended.length <= remaining) return [...items];
  const recent = ended
    .sort((a, b) => (b.endedAt ?? b.startedAt).localeCompare(a.endedAt ?? a.startedAt))
    .slice(0, remaining);
  return [...running, ...recent];
}

/** Applied to every provider's report before it is kept, whatever the provider did itself. */
export function boundBackgroundWork(
  items: readonly AgentBackgroundWorkItem[],
): AgentBackgroundWorkItem[] {
  const bounded: AgentBackgroundWorkItem[] = [];
  for (const item of selectBackgroundWork(items)) {
    bounded.push({
      ...item,
      title: clipOptional(item.title, BACKGROUND_WORK_LIMITS.title),
      detail: clipOptional(item.detail, BACKGROUND_WORK_LIMITS.detail),
      summary: clipOptional(item.summary, BACKGROUND_WORK_LIMITS.summary),
    });
  }
  return bounded;
}

/**
 * Background work lives inside the provider runtime and ends with it. Whoever releases or loses
 * that runtime records what was still running as lost, because nothing else will ever report it.
 */
export function loseRunningBackgroundWork(
  items: readonly AgentBackgroundWorkItem[],
  now: Date,
): AgentBackgroundWorkItem[] {
  return selectBackgroundWork(
    items.map((item) =>
      item.status === "running" ? { ...item, status: "lost", endedAt: now.toISOString() } : item,
    ),
  );
}
