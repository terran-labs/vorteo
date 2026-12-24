import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  commit,
  itemAt,
  startHistory,
  undo,
  type FlowEdit,
  type FlowPath,
  type History,
} from "../model/draft";
import type { SavedGraph } from "../model/engine";
import { writeFlowDraft, type SaveResult } from "../model/flow-store";
import { useFlowStore, useRefreshFlows, type OpenFlow } from "../use-flows";

const DRAFT_DELAY_MS = 400;

export interface FlowEditor {
  graph: SavedGraph;
  selected: FlowPath | null;
  /** Changes when fields must read their text again, after an undo or a move. */
  epoch: number;
  basedOn: number | null;
  /** Whether the flow differs from the version it started from. */
  changed: boolean;
  canUndo: boolean;
  select(path: FlowPath | null): void;
  /** Changes fields in place. Edits with the same tag undo together. */
  change(graph: SavedGraph, tag?: string): void;
  /** Changes the outline and follows the item it was about. */
  edit(edit: FlowEdit): void;
  undo(): void;
  /** Puts another flow in the draft's place, as one step to undo. */
  replace(graph: SavedGraph): void;
  /** Counts the draft as started from a newer version. */
  rebase(version: number): void;
  save(): Promise<SaveResult>;
}

interface EditorState {
  history: History;
  selected: FlowPath | null;
  epoch: number;
  basedOn: number | null;
  /** The saved version the draft is compared with. */
  saved: SavedGraph | null;
}

function openState({ newest, draft }: OpenFlow, graph: SavedGraph): EditorState {
  return {
    history: startHistory(graph),
    selected: null,
    epoch: 0,
    basedOn: draft ? draft.basedOn : (newest?.version ?? null),
    saved: newest,
  };
}

/** A flow being edited: its undo steps, what is selected, and a draft kept on this device. */
export function useFlowEditor(serverId: string, open: OpenFlow, graph: SavedGraph): FlowEditor {
  const store = useFlowStore(serverId);
  const refresh = useRefreshFlows(serverId);
  const [state, setState] = useState(() => openState(open, graph));
  const { history, basedOn, saved } = state;
  const current = history.graph;
  const changed = useMemo(
    () =>
      !saved ||
      JSON.stringify(saved.items) !== JSON.stringify(current.items) ||
      differs(saved, current),
    [current, saved],
  );

  const pending = useRef<(() => void) | null>(null);
  const opened = useRef(current);
  useEffect(() => {
    pending.current = null;
    if (opened.current === current) return undefined;
    const write = () => {
      // A save took this draft over.
      if (pending.current !== write) return;
      pending.current = null;
      opened.current = current;
      void writeFlowDraft(serverId, current.id, changed ? { basedOn, graph: current } : null);
    };
    pending.current = write;
    const timer = setTimeout(write, DRAFT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [basedOn, changed, current, serverId]);
  // Leaving the page writes what the delay still holds.
  useEffect(() => () => pending.current?.(), []);

  const select = useCallback(
    (path: FlowPath | null) => setState((before) => ({ ...before, selected: path })),
    [],
  );
  const change = useCallback(
    (next: SavedGraph, tag?: string) =>
      setState((before) => ({ ...before, history: commit(before.history, next, tag) })),
    [],
  );
  const edit = useCallback(
    (next: FlowEdit) =>
      setState((before) => ({
        ...before,
        history: commit(before.history, next.graph),
        selected: next.path,
        epoch: before.epoch + 1,
      })),
    [],
  );
  const replace = useCallback(
    (next: SavedGraph) => edit({ graph: { ...next, id: current.id }, path: null }),
    [current.id, edit],
  );
  const undoLast = useCallback(
    () =>
      setState((before) => {
        const next = undo(before.history);
        const { selected } = before;
        return {
          ...before,
          history: next,
          selected: itemAt(next.graph, selected) ? selected : null,
          epoch: before.epoch + 1,
        };
      }),
    [],
  );
  const rebase = useCallback(
    (version: number) => setState((before) => ({ ...before, basedOn: version })),
    [],
  );
  const save = useCallback(async () => {
    // The delayed draft would otherwise land after the save that clears it.
    pending.current = null;
    const result = await store.save(current, basedOn);
    if (result.kind === "saved") {
      opened.current = result.graph;
      setState((before) => ({
        ...before,
        // What was typed while saving stays; it is then a draft of the new version.
        history:
          before.history.graph === current
            ? { ...before.history, graph: result.graph, tag: null }
            : before.history,
        basedOn: result.graph.version,
        saved: result.graph,
      }));
      refresh();
    }
    return result;
  }, [basedOn, current, refresh, store]);

  return {
    graph: current,
    selected: state.selected,
    epoch: state.epoch,
    basedOn,
    changed,
    canUndo: history.past.length > 0,
    select,
    change,
    edit,
    undo: undoLast,
    replace,
    rebase,
    save,
  };
}

/** Everything but the version number, which a save sets, and the items. */
function differs(a: SavedGraph, b: SavedGraph): boolean {
  return (
    a.name !== b.name ||
    a.changesFiles !== b.changesFiles ||
    a.spendingLimitTokens !== b.spendingLimitTokens
  );
}
