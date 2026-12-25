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
import type { FlowDraft, OpenFlow, SaveResult, StoredDraft } from "../model/flow-store";
import { sameFlow } from "../model/problems";
import { useFlowHome, useFlowStore, useRefreshFlows } from "../use-flows";
import { useStoredDraft } from "./use-stored-draft";

const DRAFT_DELAY_MS = 400;

export interface FlowEditor {
  graph: SavedGraph;
  selected: FlowPath | null;
  /** Changes when fields must read their text again, after an undo or a move. */
  epoch: number;
  /** The version that a Save says it goes on from; null for none. */
  basedOn: number | null;
  /** The saved version the flow is compared with; null while there is none. */
  saved: SavedGraph | null;
  /** Whether the flow differs from it. */
  changed: boolean;
  saving: boolean;
  /** The version a refused Save named as the newest, until the flow counts from another one. */
  conflict: number | null;
  canUndo: boolean;
  select(path: FlowPath | null): void;
  /** Changes fields in place. Edits with the same tag undo together. */
  change(graph: SavedGraph, tag?: string): void;
  /** Changes the outline and follows the item it was about. */
  edit(edit: FlowEdit): void;
  undo(): void;
  /** Puts another flow in the draft's place, as one step to undo. */
  replace(graph: SavedGraph): void;
  /** Puts a saved version in the draft's place, as one step to undo. Nothing is unsaved then. */
  take(version: SavedGraph): void;
  /** Takes a version saved elsewhere, unless there are changes here that it does not contain. */
  follow(newest: SavedGraph): void;
  /** Counts the draft as started from another version. Null while its content is not known. */
  rebase(version: number, saved: SavedGraph | null): void;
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
  saved: SavedGraph | null;
  conflict: number | null;
}

function openState({ newest, draft }: OpenFlow, graph: SavedGraph): EditorState {
  return {
    history: startHistory(graph),
    selected: null,
    epoch: 0,
    basedOn: draft ? draft.basedOn : (newest?.version ?? null),
    saved: newest,
    conflict: null,
  };
}

/** The same item stays selected where the other flow still has one in its place. */
function show(before: EditorState, history: History): EditorState {
  const { epoch, selected } = before;
  return {
    ...before,
    history,
    selected: itemAt(history.graph, selected) ? selected : null,
    epoch: epoch + 1,
  };
}

/** A flow being edited: its undo steps, what is selected, and a draft kept on this device. */
export function useFlowEditor(serverId: string, open: OpenFlow, graph: SavedGraph): FlowEditor {
  const home = useFlowHome(serverId);
  const store = useFlowStore(serverId);
  const refresh = useRefreshFlows(serverId);
  const [state, setState] = useState(() => openState(open, graph));
  const [saving, setSaving] = useState(false);
  /** A starter as it came, which nobody has worked on. */
  const [starter] = useState(() => (open.draft?.stamp === null ? graph : null));
  const { history, basedOn, saved, conflict } = state;
  const current = history.graph;
  const changed = useMemo(() => !saved || !sameFlow(saved, current), [current, saved]);

  const {
    elsewhere,
    notKept,
    write: writeDraft,
    settle,
  } = useStoredDraft(home, open.draft, current);
  /** The change the delay still holds. Only a write of it, or a save that took it, ends it. */
  const pending = useRef<(() => void) | null>(null);
  /** What is on screen, or was when the page was left. */
  const latest = useRef(current);
  useEffect(() => {
    latest.current = current;
  }, [current]);
  /** What the device holds, or will once the last write is through. Null when a write failed. */
  const kept = useRef<FlowDraft | null>(
    // A stored draft that says what is saved already, as after a Save whose answer was lost, is
    // settled now. Left there, it would count as unsaved once a newer version arrives.
    changed || !open.draft?.stamp ? { basedOn, graph: current } : null,
  );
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
  const undoLast = useCallback(() => setState((before) => show(before, undo(before.history))), []);
  const rebase = useCallback(
    (version: number, other: SavedGraph | null) =>
      setState((before) => ({
        ...before,
        basedOn: version,
        // Never compared with another version than this one, or an Undo to that would drop the draft.
        saved: other,
        conflict: null,
      })),
    [],
  );
  const take = useCallback(
    (version: SavedGraph) => {
      setState((before) => show(before, commit(before.history, version)));
      rebase(version.version, version);
    },
    [rebase],
  );
  const follow = useCallback(
    (newest: SavedGraph) => {
      const same = sameFlow(newest, current);
      if (!same && changed && current !== starter) {
        // It may be the one they count from, whose content was not known until now.
        setState((before) =>
          before.saved === null && before.basedOn === newest.version
            ? { ...before, saved: newest }
            : before,
        );
        return;
      }
      setState((before) => {
        // Changed since it was compared, so the next look decides.
        if (before.history.graph !== current) return before;
        const next = same
          ? { ...before, history: { ...before.history, graph: newest, tag: null } }
          : show(before, commit(before.history, newest));
        return { ...next, basedOn: newest.version, saved: newest, conflict: null };
      });
    },
    [changed, current, starter],
  );
  const saveNow = useCallback(async () => {
    // A save can be refused or fail, so until it is done the delayed draft stays on its way.
    const result = await store.save(current, basedOn);
    if (result.kind === "saved") {
      const { version } = result.graph;
      // What was typed or undone while saving is now a draft of the new version. It is stored from
      // the screen, since an Undo to what the device held already is not on its way there.
      const later = latest.current;
      const isDraft = later !== current && !sameFlow(result.graph, later);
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
        conflict: null,
      }));
      await settled;
    }
    if (result.kind === "newer-version") {
      setState((before) => ({ ...before, conflict: result.version }));
    }
    if (result.kind !== "problems") refresh();
    return result;
  }, [basedOn, current, refresh, send, store]);
  const save = useCallback(async () => {
    setSaving(true);
    try {
      return await saveNow();
    } finally {
      setSaving(false);
    }
  }, [saveNow]);
  const takeOther = useCallback(() => {
    if (!elsewhere) return;
    settle();
    replace(elsewhere.graph);
    setState((before) => ({
      ...before,
      basedOn: elsewhere.basedOn,
      saved: before.saved?.version === elsewhere.basedOn ? before.saved : null,
    }));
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
    saved,
    changed,
    saving,
    conflict,
    canUndo: history.past.length > 0,
    select,
    change,
    edit,
    undo: undoLast,
    replace,
    take,
    follow,
    rebase,
    save,
    elsewhere,
    notKept,
    takeOther,
    keepThis,
  };
}
