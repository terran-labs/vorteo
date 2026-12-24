import { useState } from "react";

/**
 * True from a menu's first opening on. A list draws a closed menu on every row, so what a menu
 * offers is worked out only once it opens. It then stays, because the import sheet a menu opens
 * outlives that menu.
 */
export function useOpenedOnce(open: boolean): boolean {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return opened || open;
}
