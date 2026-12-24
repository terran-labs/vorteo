import { useLayoutEffect, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { create } from "zustand";
import { frameSurface } from "@/styles/hover";
import { useOpenFolder } from "../state/reveal-on-open";
import { frameAroundFolder, type DrawnFolderListRow, type FramePiece } from "./drawn-rows";

const NO_FRAME: ReadonlyMap<string, FramePiece> = new Map();

// Apart from the rows: a Space can hold a hundred threads, and opening one must not redraw them all.
const useFramePieces = create<{ pieces: ReadonlyMap<string, FramePiece> }>(() => ({
  pieces: NO_FRAME,
}));

/** Frames the unfolded folder of what is open: its own row and every row below it. */
export function useOpenFolderFrame(rows: readonly DrawnFolderListRow[], enabled: boolean): void {
  const folderId = useOpenFolder((state) => state.unfolded);
  useLayoutEffect(() => {
    useFramePieces.setState({
      pieces: enabled && folderId !== null ? frameAroundFolder(rows, folderId) : NO_FRAME,
    });
  }, [enabled, folderId, rows]);
}

/** A row with its part of the frame, if it has one. The frame takes no room, so no row moves. */
export function OpenFolderFramePiece({
  rowKey,
  children,
}: {
  rowKey: string;
  children: ReactNode;
}) {
  const piece = useFramePieces((state) => state.pieces.get(rowKey));
  return (
    <View
      testID={piece && "folder-sidebar-open-frame"}
      style={
        piece && [
          styles.piece,
          (piece === "first" || piece === "only") && styles.first,
          (piece === "last" || piece === "only") && styles.last,
        ]
      }
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  piece: {
    marginHorizontal: -theme.borderWidth[1],
    backgroundColor: theme.colors.surface0,
    borderColor: theme.colors.border,
    borderLeftWidth: theme.borderWidth[1],
    borderRightWidth: theme.borderWidth[1],
    ...frameSurface(theme.colors.surface0, theme.colors.surfaceSidebarSelected),
  },
  first: {
    marginTop: -theme.borderWidth[1],
    borderTopWidth: theme.borderWidth[1],
    borderTopLeftRadius: theme.borderRadius.lg,
    borderTopRightRadius: theme.borderRadius.lg,
  },
  last: {
    marginBottom: -theme.borderWidth[1],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomLeftRadius: theme.borderRadius.lg,
    borderBottomRightRadius: theme.borderRadius.lg,
  },
}));
