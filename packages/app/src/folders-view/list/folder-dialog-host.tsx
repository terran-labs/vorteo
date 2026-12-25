import { createElement, useCallback, useEffect, useMemo, useRef } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { create } from "zustand";
import type { ToastApi } from "@/components/toast-host";
import { PressHighlight } from "@/components/ui/press-highlight";
import { MoveToFolderDialog } from "@/folders-view/dialogs/move-to-folder-dialog";
import { MOVE_UNDO_MS, type MovingEntry } from "@/folders-view/dialogs/move-policy";
import { NewFolderDialog } from "@/folders-view/dialogs/new-folder-dialog";
import { RenameFolderDialog } from "@/folders-view/dialogs/rename-folder-dialog";
import { SetPlaceDialog, type PlaceDirectory } from "@/folders-view/dialogs/set-place-dialog";
import { TidyDialog } from "@/folders-view/dialogs/tidy-dialog";
import { MOVE_DONE, MOVE_UNDO, MOVE_UNDO_FAILED } from "@/folders-view/dialogs/words";
import type { FolderSidebarActions } from "@/folders-view/model/actions";
import { folderPlacesOf } from "@/folders-view/model/folder-places";
import { folderTreeEntries, type FolderTree } from "@/folders-view/model/rows";
import type { TidyPlan } from "@/folders-view/model/tidy";
import { treeThreadEntry, type ThreadRef, type TreeState } from "@/folders-view/model/tree-wire";
import type { FolderSidebarThread } from "../state/folder-view-threads";
import { newFolderParentGone, threadIsDrawn } from "./controls-model";
import type { FolderSidebarRequest } from "./folder-requests";
import { archiveAwareToasts, showAfterPendingArchives } from "./toast-wait";
import {
  EDITS_PAUSED,
  TIDY_DONE,
  TIDY_NAMES_FAILED,
  TIDY_SOME_KEPT_MANY,
  TIDY_SOME_KEPT_ONE,
  TIDY_WAITS_FOR,
} from "./words";

interface MovedResult {
  undo: () => Promise<boolean>;
}

interface DialogContext {
  treeState: TreeState;
  tree: FolderTree<FolderSidebarThread>;
  actions: FolderSidebarActions;
  onClose: () => void;
}

export interface FolderDialogHostProps extends DialogContext {
  request: FolderSidebarRequest | null;
  /** Where a folder's new threads may start: one entry per daemon and directory. */
  directories: readonly PlaceDirectory[];
  /** Whether a thread may be moved: the sidebar's Host files threads. */
  threadMovesOffered: boolean;
  tidyReady: boolean;
  /** Why Tidy cannot decide now, for the tidy dialog's status line. */
  tidyBlockedReason: string;
  onFailed: () => void;
  onMoved: (result: MovedResult) => void;
  /** Starts a tidy, or answers "busy" at once when another tidy was still settling. */
  onTidyApply: (plan: TidyPlan) => "started" | "busy";
}

/** Draws the one dialog the sidebar asked for, or nothing. Every dialog closes with `onClose`. */
export function FolderDialogHost(props: FolderDialogHostProps) {
  const { request, treeState, tree, actions, onClose } = props;
  if (request === null) return null;
  switch (request.kind) {
    case "new-folder":
      return (
        <NewFolderHost
          parentId={request.parentId}
          treeState={treeState}
          actions={actions}
          onClose={onClose}
        />
      );
    case "rename":
      return (
        <RenameHost
          folderId={request.folderId}
          treeState={treeState}
          actions={actions}
          onClose={onClose}
          onFailed={props.onFailed}
        />
      );
    case "move-folder":
      return (
        <MoveFolderHost
          folderId={request.folderId}
          treeState={treeState}
          tree={tree}
          actions={actions}
          onClose={onClose}
          onMoved={props.onMoved}
        />
      );
    case "move-thread":
      return (
        <MoveThreadHost
          thread={request.thread}
          title={request.title}
          offered={props.threadMovesOffered}
          treeState={treeState}
          tree={tree}
          actions={actions}
          onClose={onClose}
          onMoved={props.onMoved}
        />
      );
    case "set-place":
      return (
        <SetPlaceHost
          folderId={request.folderId}
          treeState={treeState}
          directories={props.directories}
          actions={actions}
          onClose={onClose}
        />
      );
    case "tidy":
      return (
        <TidyDialog
          tree={tree}
          treeState={treeState}
          complete={props.tidyReady}
          blockedReason={props.tidyBlockedReason}
          onApply={props.onTidyApply}
          onClose={onClose}
        />
      );
  }
}

/** A dialog for a folder that another device removed has nothing left to edit. */
function useCloseWhenGone(gone: boolean, onClose: () => void): void {
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);
}

/** A new folder asked for inside a folder another device removed has nowhere to go. */
function NewFolderHost({
  parentId,
  treeState,
  actions,
  onClose,
}: Pick<DialogContext, "treeState" | "actions" | "onClose"> & { parentId: string | null }) {
  const gone = newFolderParentGone(parentId, treeState);
  useCloseWhenGone(gone, onClose);
  if (gone) return null;
  return <NewFolderDialog parentId={parentId} actions={actions} onClose={onClose} />;
}

function RenameHost({
  folderId,
  treeState,
  actions,
  onClose,
  onFailed,
}: Pick<DialogContext, "treeState" | "actions" | "onClose"> & {
  folderId: string;
  onFailed: () => void;
}) {
  const folder = treeState.treeFolders[folderId];
  useCloseWhenGone(folder === undefined, onClose);
  if (!folder) return null;
  return (
    <RenameFolderDialog folder={folder} actions={actions} onClose={onClose} onFailed={onFailed} />
  );
}

function useOrder(tree: FolderTree<FolderSidebarThread>) {
  return useCallback((folderId: string | null) => folderTreeEntries(tree, folderId), [tree]);
}

function MoveFolderHost({
  folderId,
  treeState,
  tree,
  actions,
  onClose,
  onMoved,
}: DialogContext & { folderId: string; onMoved: (result: MovedResult) => void }) {
  const folder = treeState.treeFolders[folderId];
  const moving = useMemo<MovingEntry>(() => ({ kind: "folder", folderId }), [folderId]);
  const order = useOrder(tree);
  useCloseWhenGone(folder === undefined, onClose);
  if (!folder) return null;
  return (
    <MoveToFolderDialog
      title={folder.name}
      moving={moving}
      from={tree.parents.get(folderId) ?? null}
      tree={treeState}
      parents={tree.parents}
      order={order}
      offered
      actions={actions}
      thread={null}
      onClose={onClose}
      onMoved={onMoved}
    />
  );
}

const MOVING_THREAD: MovingEntry = { kind: "thread" };

function MoveThreadHost({
  thread,
  title,
  offered,
  treeState,
  tree,
  actions,
  onClose,
  onMoved,
}: DialogContext & {
  thread: ThreadRef;
  title: string;
  offered: boolean;
  onMoved: (result: MovedResult) => void;
}) {
  const order = useOrder(tree);
  // A thread archived or gone while the dialog is open has nothing left to move.
  const drawn = threadIsDrawn(tree, thread);
  useCloseWhenGone(!drawn, onClose);
  if (!drawn) return null;
  const from = tree.folderOfThread.get(treeThreadEntry(thread.serverId, thread.threadId)) ?? null;
  return (
    <MoveToFolderDialog
      title={title}
      moving={MOVING_THREAD}
      from={from}
      tree={treeState}
      parents={tree.parents}
      order={order}
      offered={offered}
      actions={actions}
      thread={thread}
      onClose={onClose}
      onMoved={onMoved}
    />
  );
}

function SetPlaceHost({
  folderId,
  treeState,
  directories,
  actions,
  onClose,
}: Pick<DialogContext, "treeState" | "actions" | "onClose"> & {
  folderId: string;
  directories: readonly PlaceDirectory[];
}) {
  const folder = treeState.treeFolders[folderId];
  const places = useMemo(() => folderPlacesOf(treeState, folderId), [folderId, treeState]);
  useCloseWhenGone(folder === undefined, onClose);
  if (!folder) return null;
  return (
    <SetPlaceDialog
      folder={folder}
      directories={directories}
      places={places}
      actions={actions}
      onClose={onClose}
    />
  );
}

/**
 * What the Host's answer to the last tidy showed, drawn inside that tidy's toast while it is open.
 * `shown` names the tidy whose toast is on screen now; another toast may replace it at any time.
 */
export const useTidyKept = create<{
  at: string | null;
  kept: number;
  namesFailed: boolean;
  shown: string | null;
}>(() => ({ at: null, kept: 0, namesFailed: false, shown: null }));

export function TidyDoneToast({ at, onUndo }: { at: string; onUndo: () => void }) {
  const kept = useTidyKept((state) => (state.at === at ? state.kept : 0));
  const namesFailed = useTidyKept((state) => state.at === at && state.namesFailed);
  useEffect(() => {
    useTidyKept.setState({ shown: at });
    return () => {
      if (useTidyKept.getState().shown === at) useTidyKept.setState({ shown: null });
    };
  }, [at]);
  const detail = tidyReportLines(kept, namesFailed);
  return <UndoToast message={TIDY_DONE} detail={detail} onUndo={onUndo} />;
}

/** The kept count and the failed names as one line, or null when there is neither. */
export function tidyReportLines(kept: number, namesFailed: boolean): string | null {
  const lines = [kept > 0 ? tidyKeptMessage(kept) : null, namesFailed ? TIDY_NAMES_FAILED : null];
  const detail = lines.filter((line) => line !== null).join(" ");
  return detail === "" ? null : detail;
}

export function showMoveUndo(
  toast: ToastApi,
  { undo, message = MOVE_DONE }: { undo: () => Promise<boolean>; message?: string },
): void {
  let dismiss = () => {};
  async function onUndo(): Promise<void> {
    const undone = undo();
    dismiss();
    if (!(await undone)) archiveAwareToasts(toast).error(MOVE_UNDO_FAILED);
  }
  function pressUndo(): void {
    void onUndo();
  }
  dismiss = showAfterPendingArchives(() =>
    toast.show(createElement(UndoToast, { message, onUndo: pressUndo }), {
      durationMs: MOVE_UNDO_MS,
    }),
  );
}

export function tidyKeptMessage(kept: number): string {
  return kept === 1 ? TIDY_SOME_KEPT_ONE : TIDY_SOME_KEPT_MANY.replace("{count}", String(kept));
}

interface UndoToastProps {
  message: string;
  /** A second line, such as names that could not be changed or folders that were kept. */
  detail?: string | null;
  onUndo: () => void;
}

/** A toast with one Undo button. The button acts once. */
export function UndoToast({ message, detail = null, onUndo }: UndoToastProps) {
  const pressed = useRef(false);
  const undo = useCallback(() => {
    if (pressed.current) return;
    pressed.current = true;
    onUndo();
  }, [onUndo]);
  return (
    <View style={styles.toast}>
      <View style={styles.text}>
        <Text style={styles.message}>{message}</Text>
        {detail === null ? null : <Text style={styles.detail}>{detail}</Text>}
      </View>
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={MOVE_UNDO}
        testID="folder-sidebar-undo"
        style={styles.undo}
        onPress={undo}
      >
        <Text style={styles.undoLabel}>{MOVE_UNDO}</Text>
      </PressHighlight>
    </View>
  );
}

/** Says which daemons tidy waits for, when it would otherwise have folders to offer. */
export function TidyWaitsLine({ names }: { names: readonly string[] }) {
  return (
    <Text role="status" style={styles.paused} testID="folder-sidebar-tidy-waits">
      {TIDY_WAITS_FOR.replace("{names}", names.join(", "))}
    </Text>
  );
}

/** Shown where edits are offered while a set-up waits for the Host: edits wait, they did not fail. */
export function PausedEditsLine() {
  return (
    <Text role="status" style={styles.paused} testID="folder-sidebar-edits-paused">
      {EDITS_PAUSED}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  toast: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  text: {
    flexShrink: 1,
    gap: theme.spacing[1],
  },
  message: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  detail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  undo: {
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  undoLabel: {
    color: theme.colors.accent,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  paused: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
  },
}));
