import { useCallback } from "react";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { resolveKeyboardFocusScope } from "@/keyboard/focus-scope";
import { useGlobalOverlayLayer } from "@/lib/overlay-root";

const KEYS = ["Escape"];

/**
 * Closes a full-screen sheet on Escape. `AdaptiveModalSheet` does this itself; a sheet built
 * straight on `IsolatedBottomSheetModal` calls this and wraps its content in an
 * `OverlayLayerProvider` with the returned layer, so a menu opened inside it takes Escape first.
 *
 * It only claims the key: focus and the app's other shortcuts stay as they are. While a field, an
 * editor or a terminal has focus this sheet does not close, and the key passes on. When a dialog is
 * open underneath, that dialog is offered it next and closes, before the focused field sees it.
 */
export function useFullScreenSheetEscape(active: boolean, onClose: () => void): number {
  const layer = useGlobalOverlayLayer("modal", active);
  const handleKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") return false;
      if (resolveKeyboardFocusScope({ target: null, commandCenterOpen: false }) !== "other") {
        return false;
      }
      event.preventDefault();
      onClose();
      return true;
    },
    [onClose],
  );
  useOverlayRegistration({
    active,
    layer,
    keys: KEYS,
    manageFocus: false,
    focusBehavior: "none",
    onKeyDown: handleKeyDown,
  });
  return layer;
}
