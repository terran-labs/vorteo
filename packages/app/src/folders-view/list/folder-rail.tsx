import { memo, useCallback, useContext, useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { RailRule, useReachesFooter } from "@/components/sidebar/compact-project-rail";
import { SidebarFolderIcon } from "@/components/sidebar/leading-slot";
import {
  SIDEBAR_EXPAND_NEEDS_ROOM,
  SidebarCanExpandContext,
} from "@/components/sidebar/sidebar-width";
import { Button } from "@/components/ui/button";
import { ScrollView } from "@/components/ui/scroll-view";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import type { FolderRailEntry } from "@/folders-view/model/rail";
import { COMPACT_RAIL_MARGIN } from "@/stores/panel-store/state";
import {
  FolderPreviewProvider,
  FolderRailPreview,
  useIsClassicTheme,
  type FolderRailPreviewData,
} from "./folder-rail-preview";
import { FolderPlaceIcon } from "./folder-row";

interface FolderRailProps {
  header: ReactNode;
  footer: ReactNode;
  /** `folderRailEntries`: the top-level folders in the list's order. */
  entries: readonly FolderRailEntry[];
  /** Names of the places an entry's icon can show, by place key. */
  placeNames: ReadonlyMap<string, string>;
  /** Expands the sidebar and shows the folder there. */
  onSelectFolder: (folderId: string) => void;
  /** Optional live folder tree data for floating hover previews in classic themes. */
  previewData?: FolderRailPreviewData;
}

const FolderRailItem = memo(function FolderRailItem({
  entry,
  placeName,
  onSelect,
  previewCount,
}: {
  entry: FolderRailEntry;
  placeName: string;
  onSelect: (folderId: string) => void;
  /** The threads in the folder where the tile opens a preview of them, or null for a plain tile. */
  previewCount: number | null;
}) {
  const select = useCallback(() => onSelect(entry.folderId), [entry.folderId, onSelect]);
  // The folder opens in the expanded sidebar, so without room for that the tile says why it is off.
  const canExpand = useContext(SidebarCanExpandContext);
  const { placeKey } = entry;
  // A place whose name is not known yet would draw an empty initial; the folder icon says more.
  const showsPlace = placeKey !== null && placeName.trim() !== "";
  const icon = useMemo(
    () =>
      showsPlace && placeKey !== null ? (
        <FolderPlaceIcon placeKey={placeKey} placeName={placeName} size={16} />
      ) : (
        <SidebarFolderIcon />
      ),
    [showsPlace, placeKey, placeName],
  );
  if (previewCount !== null) {
    return (
      <FolderRailPreview
        entry={entry}
        icon={icon}
        placeName={placeName}
        threadCount={previewCount}
        onSelect={onSelect}
      />
    );
  }
  return (
    <Tooltip enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          leftIcon={icon}
          accessibilityLabel={
            canExpand ? entry.name : `${entry.name}. ${SIDEBAR_EXPAND_NEEDS_ROOM}`
          }
          onPress={select}
          disabled={!canExpand}
          focusableWhenDisabled
          style={styles.tile}
          testID={`folder-rail-${entry.folderId}`}
        />
      </TooltipTrigger>
      <TooltipContent>
        <TooltipText
          label={entry.name}
          description={canExpand ? undefined : SIDEBAR_EXPAND_NEEDS_ROOM}
        />
      </TooltipContent>
    </Tooltip>
  );
});

/** The collapsed sidebar for the folder sidebar: one entry for each top-level folder. */
export function FolderRail({
  header,
  footer,
  entries,
  placeNames,
  onSelectFolder,
  previewData,
}: FolderRailProps) {
  const reach = useReachesFooter();
  const classicTheme = useIsClassicTheme();
  const previewCount = (folderId: string) =>
    classicTheme && previewData?.folders.has(folderId)
      ? (previewData.rollups.get(folderId)?.threadCount ?? 0)
      : null;
  const rail = (
    <View style={styles.rail} testID="folder-rail">
      {header}
      <RailRule testID="folder-rail-top-rule" />
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.entries}
        onLayout={reach.onLayout}
        onContentSizeChange={reach.onContentSizeChange}
        showsVerticalScrollIndicator={false}
        testID="folder-rail-scroll"
      >
        {entries.map((entry) => (
          <FolderRailItem
            key={entry.folderId}
            entry={entry}
            placeName={entry.placeKey === null ? "" : (placeNames.get(entry.placeKey) ?? "")}
            onSelect={onSelectFolder}
            previewCount={previewCount(entry.folderId)}
          />
        ))}
      </ScrollView>
      <RailRule hidden={!reach.reaches} testID="folder-rail-bottom-rule" />
      {footer}
    </View>
  );
  return previewData ? (
    <FolderPreviewProvider {...previewData}>{rail}</FolderPreviewProvider>
  ) : (
    rail
  );
}

// The same frame as the project rail, so the collapsed sidebar does not shift between the two.
const styles = StyleSheet.create({
  rail: {
    flex: 1,
    minHeight: 0,
    alignItems: "center",
    paddingHorizontal: COMPACT_RAIL_MARGIN,
    paddingBottom: COMPACT_RAIL_MARGIN,
    gap: 2,
  },
  scroll: { flex: 1, width: "100%" },
  entries: { alignItems: "center", gap: 2 },
  tile: { width: 44, height: 44, paddingHorizontal: 0 },
});
