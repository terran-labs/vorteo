import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { Check, Folder, Search } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { sidebarIndentStyle } from "@/components/sidebar/indent";
import { ActionFooter, ActionFooterLeading } from "@/components/ui/action-footer";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { EditingTextInput } from "@/components/ui/text-input";
import { isWeb } from "@/constants/platform";
import type { FolderSidebarActions, ThreadRef } from "@/folders-view/model/actions";
import { treeThreadEntry, type TreeState } from "@/folders-view/model/tree-wire";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { useVortonTouch } from "@/vorton-touch";
import { liveMovePlace } from "./move-location";
import {
  moveDestinations,
  prepareMove,
  submitPreparedMove,
  type MoveDestination,
  type MovingEntry,
} from "./move-policy";

const ThemedSearch = withUnistyles(Search);
const ThemedFolder = withUnistyles(Folder);
const ThemedCheck = withUnistyles(Check);
const ThemedSearchInput = withUnistyles(EditingTextInput, (theme) => ({
  placeholderTextColor: theme.colors.foregroundMuted,
}));
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const accentIcon = (theme: Theme) => ({ color: theme.colors.accent });
const SELECTED = { checked: true };
const UNSELECTED = { checked: false };
const EDGE_FADE = isWeb
  ? ({
      overflow: "hidden",
      whiteSpace: "nowrap",
      maskImage: "linear-gradient(to right, black calc(100% - 22px), transparent)",
      WebkitMaskImage: "linear-gradient(to right, black calc(100% - 22px), transparent)",
    } as const)
  : undefined;

interface MoveToFolderDialogProps {
  title: string;
  moving: MovingEntry;
  from: string | null;
  tree: Pick<TreeState, "treeFolders" | "treeSpots">;
  parents: ReadonlyMap<string, string | null>;
  order: (folderId: string | null) => readonly string[];
  offered: boolean;
  actions: FolderSidebarActions;
  thread: ThreadRef | null;
  onClose: () => void;
  onMoved: (result: { undo: () => Promise<boolean> }) => void;
}

export function MoveToFolderDialog(props: MoveToFolderDialogProps) {
  if (!props.offered) return null;
  return <MovePicker {...props} />;
}

function MovePicker({
  title,
  moving,
  from,
  tree,
  parents,
  order,
  actions,
  thread,
  onClose,
  onMoved,
}: MoveToFolderDialogProps) {
  const { t } = useTranslation();
  const touch = useVortonTouch();
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<MoveDestination | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const topLevelName = t("sidebar.folders.dialogs.topLevel");
  const destinations = moveDestinations({ tree, parents, order, moving, search, topLevelName });
  // A move can settle after the picker has closed; then it must not report or close anything.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  const submitMove = useCallback(async () => {
    if (selected === null || pending) return;
    const to = selected.folderId;
    const place = () => liveMovePlace(moving, thread);
    const spot =
      thread === null
        ? undefined
        : tree.treeSpots[treeThreadEntry(thread.serverId, thread.threadId)];
    const plan = prepareMove({ parents, moving, from, to, actions, thread, place, spot });
    setError(null);
    await submitPreparedMove(plan, {
      isOpen: () => open.current,
      showError: setError,
      setPending,
      onMoved,
      onClose,
    });
  }, [actions, from, moving, onClose, onMoved, parents, pending, selected, thread, tree.treeSpots]);

  const submit = useCallback(() => {
    void submitMove();
  }, [submitMove]);
  const close = useCallback(() => {
    if (!pending) onClose();
  }, [onClose, pending]);

  const changeSearch = useCallback((query: string) => {
    setSearch(query);
    setSelected(null);
    setError(null);
  }, []);

  const selectDestination = useCallback((destination: MoveDestination) => {
    setSelected(destination);
    setError(null);
  }, []);

  const header = useMemo(
    () => ({
      title: t("sidebar.folders.dialogs.moveTitle", { name: title }),
      closeBusy: pending,
    }),
    [pending, t, title],
  );
  const footer = useMemo(
    () => (
      <ActionFooter>
        <ActionFooterLeading>
          <Button variant="ghost" onPress={close} disabled={pending}>
            {t("sidebar.folders.dialogs.cancel")}
          </Button>
        </ActionFooterLeading>
        <Button
          onPress={submit}
          disabled={selected === null}
          loading={pending}
          testID="folder-sidebar-move-confirm"
        >
          {t("sidebar.folders.dialogs.move")}
        </Button>
      </ActionFooter>
    ),
    [close, pending, selected, submit, t],
  );

  return (
    <AdaptiveModalSheet
      compactFullScreen
      visible
      header={header}
      footer={footer}
      onClose={close}
      scrollable={false}
      testID="folder-sidebar-move-modal"
    >
      <View style={styles.body}>
        {error === null ? null : <Alert variant="warning" title={error} />}
        <View style={styles.searchBox}>
          <ThemedSearch size={15} uniProps={mutedIcon} />
          <ThemedSearchInput
            initialValue=""
            onChangeText={changeSearch}
            placeholder={t("common.actions.search")}
            accessibilityLabel={t("common.actions.search")}
            autoFocus={isWeb}
            editable={!pending}
            style={styles.searchInput}
            testID="folder-sidebar-move-search"
          />
        </View>
        {destinations.length > 0 ? (
          <ScrollView
            style={styles.list}
            contentContainerStyle={styles.listContent}
            keyboardShouldPersistTaps="handled"
          >
            {destinations.map((destination) => (
              <MoveRow
                key={destination.folderId ?? ""}
                destination={destination}
                label={destination.name}
                checked={selected !== null && selected.folderId === destination.folderId}
                touch={touch}
                disabled={pending}
                onSelect={selectDestination}
              />
            ))}
          </ScrollView>
        ) : (
          <Text style={styles.empty}>{t("common.empty.noOptionsMatchSearch")}</Text>
        )}
      </View>
    </AdaptiveModalSheet>
  );
}

function MoveRow({
  destination,
  label,
  checked,
  touch,
  disabled,
  onSelect,
}: {
  destination: MoveDestination;
  label: string;
  checked: boolean;
  touch: boolean;
  disabled: boolean;
  onSelect: (destination: MoveDestination) => void;
}) {
  const select = useCallback(() => onSelect(destination), [destination, onSelect]);
  const indent = sidebarIndentStyle(destination.depth);
  return (
    <PressHighlight
      accessibilityRole="radio"
      accessibilityState={checked ? SELECTED : UNSELECTED}
      aria-checked={checked}
      accessibilityLabel={label}
      onPress={select}
      disabled={disabled}
      style={[
        styles.row,
        touch && styles.rowTouch,
        styles.rowHover,
        checked && styles.rowSelected,
        indent,
      ]}
      highlightStyle={styles.rowPressed}
      testID={`folder-sidebar-move-option-${destination.folderId ?? "top"}`}
    >
      <ThemedFolder size={15} uniProps={checked ? accentIcon : mutedIcon} />
      <Text style={[styles.name, EDGE_FADE]} numberOfLines={1} ellipsizeMode="clip">
        {label}
      </Text>
      {checked ? <ThemedCheck size={16} uniProps={accentIcon} /> : null}
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { padding: theme.spacing[4], gap: theme.spacing[3] },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    minHeight: 40,
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: 13.5,
    paddingVertical: theme.spacing[2],
    ...(isWeb ? { outlineWidth: 0 } : {}),
  },
  list: { maxHeight: 280 },
  listContent: { gap: theme.spacing[1] },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: "transparent",
  },
  rowTouch: { minHeight: 48 },
  rowHover: hoverStyle({
    backgroundColor: theme.appearance ? theme.colors.hoverFill : theme.colors.surface1,
  }),
  rowSelected: { backgroundColor: theme.colors.surface2, borderColor: theme.colors.accent },
  rowPressed: { opacity: 0.85 },
  name: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: 14.5,
    fontWeight: theme.fontWeight.semibold,
  },
  empty: {
    color: theme.colors.foregroundMuted,
    fontSize: 13,
    textAlign: "center",
    paddingVertical: theme.spacing[4],
  },
}));
