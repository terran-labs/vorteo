import { useCallback, useEffect, useRef, useState } from "react";
import type { SavedGraph } from "../model/engine";
import {
  readFlowDraft,
  writeFlowDraft,
  type FlowDraft,
  type FlowHome,
  type OpenFlow,
  type StoredDraft,
} from "../model/flow-store";
import { watchOtherTabs } from "../model/shared-storage";

export interface DraftKeeper {
  /** What another tab made of this draft. While it is set, nothing is written over it. */
  elsewhere: StoredDraft | null;
  /** Why the last change could not be stored; null once it is. The next change tries again. */
  notKept: { error: unknown } | null;
  /** Whether it was stored. Another tab's draft or a full storage stands in the way. */
  write(draft: FlowDraft | null): Promise<boolean>;
  /** Accepts what the other tab stored as seen, so that the next write replaces it. */
  settle(): void;
}

/** Keeps the draft on screen on this device, without writing over another tab's changes. */
export function useStoredDraft(
  home: FlowHome,
  opened: OpenFlow["draft"],
  graph: SavedGraph,
): DraftKeeper {
  const { id } = graph;
  const [elsewhere, setElsewhere] = useState<StoredDraft | null>(null);
  const [notKept, setNotKept] = useState<{ error: unknown } | null>(null);
  const stamp = useRef(opened?.stamp ?? null);
  const onScreen = useRef(graph);
  useEffect(() => {
    onScreen.current = graph;
  }, [graph]);

  const found = useCallback((held: StoredDraft | null) => {
    if (held && JSON.stringify(held.graph) === JSON.stringify(onScreen.current)) {
      stamp.current = held.stamp;
    }
    // A draft that is gone was saved or discarded there. The newer version says so by itself.
    setElsewhere(held && held.stamp !== stamp.current ? held : null);
  }, []);

  const last = useRef<Promise<unknown>>(Promise.resolve());
  const write = useCallback(
    (draft: FlowDraft | null) => {
      const store = async () => {
        try {
          const written = await writeFlowDraft(home, id, draft, stamp.current);
          if (written.kind === "written") stamp.current = written.stamp;
          else found(written.draft);
          setNotKept(null);
          return written.kind === "written";
        } catch (error) {
          setNotKept({ error });
          return false;
        }
      };
      const stored = last.current.then(store);
      last.current = stored;
      return stored;
    },
    [found, home, id],
  );

  useEffect(
    () =>
      watchOtherTabs(home.serverId, () => {
        // After this tab's own writes, or its own stamp would look like another's.
        const look = async () => found(await readFlowDraft(home, id));
        last.current = last.current.then(look).catch(() => undefined);
      }),
    [found, home, id],
  );

  const settle = useCallback(() => {
    setElsewhere((held) => {
      if (held) stamp.current = held.stamp;
      return null;
    });
  }, []);
  return { elsewhere, notKept, write, settle };
}
