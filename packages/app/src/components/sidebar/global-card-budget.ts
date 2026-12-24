/** Minimum share of the vertical sidebar reserved for the top workspace switcher at all times. */
export const MIN_TOP_SECTION_SHARE = 0.25;
/** Reserve for the top sidebar toolbar / drag header. */
export const TOP_CHROME_RESERVE = 56;
/** Reserve for bottom footer rows (identity bar, status/maintenance rows) below global cards. */
export const FOOTER_CHROME_RESERVE = 72;
/** Vertical footprint of one shown global section's disclosure header band and top rule. */
export const GLOBAL_CARD_HEADER_HEIGHT = 44;

export interface GlobalCardAllocation {
  /** Effective max body height (clamps both auto-sized and dragged cards). */
  maxHeight: number;
  /** Maximum height this card's resize handle may drag to without encroaching on the top 25%. */
  maxDraggable: number;
}

/**
 * Total vertical body budget shared by all expanded global sidebar subsections combined so the
 * top workspace switcher always retains at least 25% of the sidebar height.
 */
export function computeGlobalCardBudget({
  sidebarHeight,
  shownCount,
}: {
  sidebarHeight: number;
  shownCount: number;
}): number {
  if (!Number.isFinite(sidebarHeight) || sidebarHeight <= 0) return 0;
  const minTopSection = Math.ceil(sidebarHeight * MIN_TOP_SECTION_SHARE);
  const chrome =
    TOP_CHROME_RESERVE +
    FOOTER_CHROME_RESERVE +
    Math.max(0, shownCount) * GLOBAL_CARD_HEADER_HEIGHT;
  return Math.max(0, Math.floor(sidebarHeight - minTopSection - chrome));
}

function desiredBodyHeight<K extends string>({
  kind,
  defaultMaxBodyHeight,
  draggedHeights,
  contentHeights,
}: {
  kind: K;
  defaultMaxBodyHeight: number;
  draggedHeights: Partial<Record<K, number>>;
  contentHeights: Partial<Record<K, number>>;
}): number {
  const dragged = draggedHeights[kind];
  if (typeof dragged === "number" && Number.isFinite(dragged) && dragged > 0) {
    return Math.round(dragged);
  }
  const content = contentHeights[kind];
  if (typeof content === "number" && Number.isFinite(content) && content > 0) {
    return Math.min(Math.round(content), defaultMaxBodyHeight);
  }
  return defaultMaxBodyHeight;
}

/**
 * Allocates `totalBodyBudget` across all currently expanded global sidebar cards via fair
 * water-filling: cards that need less than their equal share keep their full height and donate
 * surplus room to siblings, while the combined sum of all expanded cards never exceeds
 * `totalBodyBudget` (preserving >= 25% of vertical sidebar height for the top workspace list).
 */
export function allocateGlobalCardHeights<K extends string>({
  totalBodyBudget,
  defaultMaxBodyHeight,
  maxBodyHeights = {},
  expandedKinds,
  draggedHeights,
  contentHeights,
}: {
  totalBodyBudget: number;
  defaultMaxBodyHeight: number;
  /** A larger cap for one card, such as the System section while it holds the install card. */
  maxBodyHeights?: Partial<Record<K, number>>;
  expandedKinds: readonly K[];
  draggedHeights: Partial<Record<K, number>>;
  contentHeights: Partial<Record<K, number>>;
}): Record<K, GlobalCardAllocation> {
  const capOf = (kind: K) => maxBodyHeights[kind] ?? defaultMaxBodyHeight;
  const result = {} as Record<K, GlobalCardAllocation>;
  if (expandedKinds.length === 0) return result;

  const budget = Math.max(0, Math.floor(totalBodyBudget));
  const desired = new Map<K, number>();
  for (const kind of expandedKinds) {
    desired.set(
      kind,
      desiredBodyHeight({
        kind,
        defaultMaxBodyHeight: capOf(kind),
        draggedHeights,
        contentHeights,
      }),
    );
  }

  // Water-filling: settle cards whose demand fits within the current equal share first so small
  // auto-sized sections (like 2 live previews) never get shrunk while oversized dragged siblings
  // absorb the clamp cleanly.
  const allocated = new Map<K, number>();
  let remainingBudget = budget;
  let unsettled = [...expandedKinds];
  while (unsettled.length > 0) {
    const share = remainingBudget / unsettled.length;
    const fits = unsettled.filter((kind) => (desired.get(kind) ?? 0) <= share);
    if (fits.length === 0) {
      const base = Math.floor(remainingBudget / unsettled.length);
      let extra = remainingBudget - base * unsettled.length;
      for (const kind of unsettled) {
        const grant = base + (extra > 0 ? 1 : 0);
        if (extra > 0) extra -= 1;
        allocated.set(kind, grant);
      }
      break;
    }
    for (const kind of fits) {
      const want = desired.get(kind) ?? 0;
      allocated.set(kind, want);
      remainingBudget = Math.max(0, remainingBudget - want);
    }
    unsettled = unsettled.filter((kind) => !allocated.has(kind));
  }

  for (const kind of expandedKinds) {
    const ownAllocated = allocated.get(kind) ?? 0;
    let othersAllocated = 0;
    for (const other of expandedKinds) {
      if (other !== kind) othersAllocated += allocated.get(other) ?? 0;
    }
    const maxDraggable = Math.max(0, budget - othersAllocated);
    const isDragged = draggedHeights[kind] !== undefined;
    // Auto-sized cards keep `maxHeight` capped at both default share and remaining room so they
    // grow naturally up to their share without pushing past the shared budget.
    const maxHeight = isDragged ? ownAllocated : Math.min(capOf(kind), maxDraggable);
    result[kind] = { maxHeight, maxDraggable };
  }

  return result;
}
