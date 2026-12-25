import { useLayoutEffect, useRef, type RefObject } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { bringRowIntoView } from "@/folders-view/state/row-position";
import {
  useActiveWorkspaceSelection,
  type ActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { useOpenThread, type OpenThread } from "./thread-outline";

// A Space unfolds its threads just after it opens, so a row not drawn at once gets one more look.
const DRAWN_LATER_MS = 250;
const PINS = '[data-testid="global-pinned-list"]';

/** The thread's own row, the row of a thread that holds it, or else its Space's row. */
function openRowIds(selection: ActiveWorkspaceSelection, thread: OpenThread): string[] {
  const threads = thread.agentId === null ? [] : [thread.agentId, ...thread.ancestorIds];
  return [
    ...threads.map((id) => `sidebar-workspace-thread-${id}`),
    `sidebar-workspace-row-${selection.serverId}:${selection.workspaceId}`,
  ];
}

/** The first of these rows the list draws; one inside a folded group does not show. */
function findRow(scroller: HTMLElement, ids: readonly string[]): HTMLElement | null {
  for (const id of ids) {
    const rows = scroller.querySelectorAll<HTMLElement>(`[data-testid="${CSS.escape(id)}"]`);
    const row = [...rows].find((each) => !each.closest(PINS) && !each.closest("[inert]"));
    if (row) return row;
  }
  return null;
}

/**
 * Brings the open thread's row into view in the list of active threads, once when a thread opens
 * and once when the list comes back on screen, as when the phone's drawer opens. The folder list
 * does this for itself. A thread this list does not show leaves the scroll alone, and so does
 * switching between the lists.
 */
export function useShowOpenRow(scroller: RefObject<HTMLElement | null>, enabled: boolean): void {
  const selection = useActiveWorkspaceSelection();
  const thread = useOpenThread({
    serverId: selection?.serverId ?? "",
    workspaceId: selection?.workspaceId ?? "",
  });
  const animated = !useIsCompactFormFactor();
  const active = useRetainedPanelActive();
  const latest = useRef({ enabled, selection, thread, animated });
  useLayoutEffect(() => {
    latest.current = { enabled, selection, thread, animated };
  });
  const opened = selection
    ? JSON.stringify([selection.serverId, selection.workspaceId, thread.agentId])
    : null;
  useLayoutEffect(() => {
    if (!isWeb || !active || opened === null) return;
    let cancelScroll: (() => void) | null = null;
    const show = (): boolean => {
      const now = latest.current;
      const node = scroller.current;
      if (!now.enabled || !now.selection || !node) return true;
      const ids = openRowIds(now.selection, now.thread);
      const row = findRow(node, ids);
      if (row) cancelScroll = bringRowIntoView(row, node, now.animated);
      return row?.dataset.testid === ids[0];
    };
    const timer = show() ? null : setTimeout(show, DRAWN_LATER_MS);
    return () => {
      if (timer !== null) clearTimeout(timer);
      cancelScroll?.();
    };
  }, [active, opened, scroller]);
}
