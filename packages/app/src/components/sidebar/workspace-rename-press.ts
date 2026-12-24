import { isWeb } from "@/constants/platform";
import { useCallback, useEffect, useRef, useState } from "react";

export function useWorkspaceRenameDoubleClick({
  enabled,
  onRename,
}: {
  enabled: boolean;
  onRename?: () => void;
}) {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const ref = useCallback((node: unknown) => {
    if (isWeb) setElement(node instanceof HTMLElement ? node : null);
  }, []);
  useEffect(() => {
    if (!element || !enabled || !onRename) return;
    const row = element;
    function rename(event: MouseEvent) {
      if (!isWorkspaceRenamePress({ nativeEvent: event, currentTarget: row }, true)) return;
      onRename?.();
    }
    // PressResponder can suppress onPress when a double-click selects title text.
    row.addEventListener("dblclick", rename);
    return () => row.removeEventListener("dblclick", rename);
  }, [element, enabled, onRename]);
  return ref;
}

interface RenamePress {
  nativeEvent: unknown;
  currentTarget: unknown;
}

export function isWorkspaceRenamePress(event: RenamePress, enabled: boolean): boolean {
  if (!isWeb || !enabled) return false;
  const mouse = event.nativeEvent;
  if (!(mouse instanceof MouseEvent) || mouse.button !== 0 || mouse.detail !== 2) return false;
  if ("pointerType" in mouse && mouse.pointerType !== "mouse") return false;
  const target = mouse.target;
  if (!(target instanceof Element)) return false;
  // Nested menu and navigation controls own their clicks. Controls around the row, such as the
  // sidebar tree's keyboard drag handle (role="button"), are not nested and never block rename.
  const control = target.closest('button, a, input, [role="button"]');
  const row = event.currentTarget;
  if (!control || control === row) return true;
  if (row instanceof Element && !row.contains(control)) return true;
  return control.getAttribute("data-testid") === "sidebar-workspace-navigation";
}

/**
 * Double-click rename for a row whose element holds only its own line: the folder sidebar's folder
 * and thread rows. A fold arrow or link inside the line keeps its own clicks.
 */
export function useRowRenameDoubleClick({
  enabled,
  onRename,
}: {
  enabled: boolean;
  onRename: () => void;
}) {
  const removeListener = useRef<(() => void) | null>(null);
  // Attached by the ref itself: keeping the element in state would draw every row twice.
  return useCallback(
    (node: unknown) => {
      removeListener.current?.();
      removeListener.current = null;
      if (!isWeb || !enabled || !(node instanceof HTMLElement)) return;
      const row = node;
      function rename(event: MouseEvent) {
        if (isRowRenamePress(event, row)) onRename();
      }
      row.addEventListener("dblclick", rename);
      removeListener.current = () => row.removeEventListener("dblclick", rename);
    },
    [enabled, onRename],
  );
}

export function isRowRenamePress(event: MouseEvent, row: Element): boolean {
  if (event.button !== 0) return false;
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const inner = target.closest('[role="switch"], a, input');
  return !inner || inner === row || !row.contains(inner);
}
