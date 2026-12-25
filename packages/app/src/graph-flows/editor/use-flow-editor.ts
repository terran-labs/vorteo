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
import type { FlowDraft, SaveResult, StoredDraft } from "../model/flow-store";
import { useFlowStore, useRefreshFlows, type OpenFlow } from "../use-flows";
import { useStoredDraft } from "./use-stored-draft";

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
  /** The draft as another tab stored it, while the two differ. Neither replaces the other. */
  elsewhere: StoredDraft | null;
  /** Why the last change could not be stored on this device; null once it is. */
  notKept: { error: unknown } | null;
  /** Puts the other tab's draft on screen, as one step to undo. */
  takeOther(): void;
  /** Stores what is on screen in place of the other tab's draft. */
  keepThis(): void;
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
  const changed = useMemo(() => !saved || differs(saved, current), [current, saved]);

  const {
    elsewhere,
    notKept,
    write: writeDraft,
    settle,
  } = useStoredDraft(serverId, open.draft, current);
  /** The change the delay still holds. Only a write of it, or a save that took it, ends it. */
  const pending = useRef<(() => void) | null>(null);
  /** What is on screen, or was when the page was left. */
  const latest = useRef(current);
  useEffect(() => {
    latest.current = current;
  }, [current]);
  /** What the device holds, or will once the last write is through. Null when a write failed. */
  const kept = useRef<FlowDraft | null>({ basedOn, graph: current });
  const send = useCallback(
    async (next: FlowDraft, isDraft: boolean) => {
      // Known before it is written, or an Undo to what was held until now would not be stored.
      kept.current = next;
      const written = await writeDraft(isDraft ? next : null);
      if (!written && kept.current === next) kept.current = null;
    },
    [writeDraft],
  );
  const keep = useCallback(
    () => send({ basedOn, graph: current }, changed),
    [basedOn, changed, current, send],
  );
  useEffect(() => {
    pending.current = null;
    if (kept.current?.graph === current && kept.current.basedOn === basedOn) return undefined;
    const write = () => {
      if (pending.current !== write) return;
      pending.current = null;
      void keep();
    };
    pending.current = write;
    const timer = setTimeout(write, DRAFT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [basedOn, current, keep]);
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
    // A save can be refused or fail, so until it is done the delayed draft stays on its way.
    const result = await store.save(current, basedOn);
    if (result.kind === "saved") {
      const { version } = result.graph;
      // What was typed or undone while saving is now a draft of the new version. It is stored from
      // the screen, since an Undo to what the device held already is not on its way there.
      const later = latest.current;
      const isDraft = later !== current && differs(result.graph, later);
      // The delayed draft is part of that, and would otherwise land after it.
      pending.current = null;
      const settled = send({ basedOn: version, graph: isDraft ? later : result.graph }, isDraft);
      // At once, so that a change made during that write counts from the new version too.
      setState((before) => ({
        ...before,
        // What was typed while saving stays; it is then a draft of the new version.
        history:
          before.history.graph === current
            ? { ...before.history, graph: result.graph, tag: null }
            : before.history,
        basedOn: version,
        saved: result.graph,
      }));
      await settled;
      refresh();
    }
    return result;
  }, [basedOn, current, refresh, send, store]);
  const takeOther = useCallback(() => {
    if (!elsewhere) return;
    settle();
    replace(elsewhere.graph);
    setState((before) => ({ ...before, basedOn: elsewhere.basedOn }));
  }, [elsewhere, replace, settle]);
  const keepThis = useCallback(() => {
    settle();
    void keep();
  }, [keep, settle]);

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
    elsewhere,
    notKept,
    takeOther,
    keepThis,
  };
}

/** Everything but the version number, which a save sets. */
function differs(a: SavedGraph, b: SavedGraph): boolean {
  return (
    JSON.stringify(a.items) !== JSON.stringify(b.items) ||
    a.name !== b.name ||
    a.changesFiles !== b.changesFiles ||
    a.spendingLimitTokens !== b.spendingLimitTokens
  );
}
