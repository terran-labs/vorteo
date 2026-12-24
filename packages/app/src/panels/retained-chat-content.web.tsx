import React, { Suspense, use, useEffect, useState, type ReactNode } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";

/** Never answers and keeps nothing of who waits for it, so a chat that closes is freed. */
const NEVER: PromiseLike<never> = {
  // oxlint-disable-next-line unicorn/no-thenable -- React waits for it; nothing awaits it.
  then: () => NEVER,
};

/**
 * Waits through `use`. Throwing the object, as `react-freeze` does, makes React 19 try hidden
 * trees again without end once two of them have had an update of their own.
 */
function Hold({ frozen, children }: { frozen: boolean; children: ReactNode }) {
  if (frozen) use(NEVER);
  return children;
}

/**
 * Web only: suspends a hidden chat so its subscribers stop rendering while the
 * model keeps streaming. DOM nodes have no Fabric ownership to lose, so
 * suspension is safe here; native keeps the subtree live (see the base file).
 */
export function RetainedChatContent({ children }: { children: ReactNode }) {
  const active = useRetainedPanelActive();
  const [frozen, setFrozen] = useState(!active);
  // First let visibility-gated queries and animations receive active=false.
  // The following commit freezes every chat subscriber while the model keeps streaming.
  useEffect(() => setFrozen(!active), [active]);
  return (
    <Suspense fallback={null}>
      <Hold frozen={!active && frozen}>{children}</Hold>
    </Suspense>
  );
}
