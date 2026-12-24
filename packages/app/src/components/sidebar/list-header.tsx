import { useCallback, useMemo, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { CircleDashed, Clock, Pin } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsDockedChrome } from "@/appearance/shape";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { NewButton } from "@/folders-view/dialogs/new-button";
import { useFolderDialogHostDrawn } from "@/folders-view/list/folder-dialog-presence";
import {
  folderRequestHandlers,
  useFolderSidebarRequest,
} from "@/folders-view/list/folder-requests";
import { useStartThreadInFolder } from "@/folders-view/list/folder-sidebar-controls";
import { useLayoutSetting } from "@/layout-settings/use-layout-setting";
import { usePanelStore } from "@/stores/panel-store";
import {
  selectPinsVisible,
  useSidebarPinsVisibilityStore,
} from "@/stores/sidebar-pins-visibility-store";
import { useSidebarThreadOrderStore } from "@/stores/sidebar-thread-order-store";
import { useSidebarViewStore, type SidebarGroupMode } from "@/stores/sidebar-view-store";
import type { Theme } from "@/styles/theme";
import {
  resolveThreadOrderToggleLabels,
  shouldShowProjectsHeaderThreadOrderToggle,
} from "./thread-order";
import { sidebarTrailingActionStyles } from "./trailing-actions";
import { useSidebarActionSize } from "./use-sidebar-action-size";

type HeaderIcon = ComponentType<{ size: number; uniProps: (theme: Theme) => { color: string } }>;
const PinGlyph = withUnistyles(Pin);
const StatusGlyph = withUnistyles(CircleDashed);
const ClockGlyph = withUnistyles(Clock);
const onColor = (theme: Theme) => ({ color: theme.colors.foreground });
const offColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** One header switch: filled while on, bare while off. Its label says what a press does. */
function HeaderToggle({
  icon: Icon,
  on,
  label,
  onPress,
  testID,
}: {
  icon: HeaderIcon;
  on: boolean;
  label: string;
  onPress: () => void;
  testID: string;
}) {
  const actionSize = useSidebarActionSize();
  const style = useMemo(
    () => [sidebarTrailingActionStyles.kebab, actionSize, on && styles.on],
    [actionSize, on],
  );
  return (
    <Tooltip delayDuration={300} enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          style={style}
          accessibilityRole="button"
          accessibilityLabel={label}
          aria-pressed={on}
          onPress={onPress}
          testID={testID}
        >
          <Icon size={14} uniProps={on ? onColor : offColor} />
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent>
        <TooltipText label={label} />
      </TooltipContent>
    </Tooltip>
  );
}

function PinsToggle({ groupMode }: { groupMode: SidebarGroupMode }) {
  const { t } = useTranslation();
  const visible = useSidebarPinsVisibilityStore((state) => selectPinsVisible(state, groupMode));
  const toggle = useCallback(() => {
    useSidebarPinsVisibilityStore.getState().togglePinsVisible(groupMode);
    // Asking for Pinned shows its rows, also when its heading was folded before it was hidden.
    if (!visible) {
      usePanelStore.getState().setSupportingCardExpanded("globalPinned", true, "sidebar");
    }
  }, [groupMode, visible]);
  return (
    <HeaderToggle
      icon={PinGlyph}
      on={visible}
      label={t(visible ? "sidebar.listHeader.hidePinned" : "sidebar.listHeader.showPinned")}
      onPress={toggle}
      testID="sidebar-header-pins"
    />
  );
}

function StatusToggle({ groupMode }: { groupMode: SidebarGroupMode }) {
  const { t } = useTranslation();
  const status = groupMode === "status";
  const toggle = useCallback(() => {
    useSidebarViewStore.getState().setGroupMode(status ? "project" : "status");
  }, [status]);
  return (
    <HeaderToggle
      icon={StatusGlyph}
      on={status}
      label={t(status ? "sidebar.listHeader.showFolders" : "sidebar.listHeader.showStatus")}
      onPress={toggle}
      testID="sidebar-header-status"
    />
  );
}

/** Newest first or recent activity, wherever the View menu offers the same choice. */
function ThreadOrderToggle({ groupMode }: { groupMode: SidebarGroupMode }) {
  const { t } = useTranslation();
  const offered =
    useLayoutSetting("threadOrder") === "newest" &&
    shouldShowProjectsHeaderThreadOrderToggle(groupMode);
  const mode = useSidebarThreadOrderStore((state) => state.mode);
  const toggle = useSidebarThreadOrderStore((state) => state.toggleMode);
  if (!offered) return null;
  return (
    <HeaderToggle
      icon={ClockGlyph}
      on={mode === "recent"}
      label={t(resolveThreadOrderToggleLabels(mode).actionKey)}
      onPress={toggle}
      testID="sidebar-header-thread-order"
    />
  );
}

/** The top New button. It follows the open workspace, so it is a part of its own. */
function HeaderNewButton({ onBeforeNavigate }: { onBeforeNavigate?: () => void }) {
  const startThread = useStartThreadInFolder(onBeforeNavigate);
  const open = useFolderSidebarRequest((state) => state.open);
  const { onNew } = useMemo(
    () => folderRequestHandlers({ open, startThread }),
    [open, startThread],
  );
  // The folder list's own dialog; the Demo draws none.
  const offersFolder = useFolderDialogHostDrawn();
  return <NewButton parentId={null} onNew={onNew} offersFolder={offersFolder} />;
}

/**
 * The folder sidebar's header row: which list is shown, and one press each for Pinned, thread
 * order, folders or status, and New where the toolbar has none. It stays above Pinned, so no button moves under the pointer.
 */
export function SidebarListHeader({
  groupMode,
  onBeforeNavigate,
}: {
  groupMode: SidebarGroupMode;
  onBeforeNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const docked = useIsDockedChrome();
  return (
    <View style={styles.row} testID="sidebar-list-header">
      <Text style={styles.title} numberOfLines={1}>
        {t(
          groupMode === "status" ? "sidebar.display.grouping.status" : "sidebar.listHeader.folders",
        )}
      </Text>
      <PinsToggle groupMode={groupMode} />
      <ThreadOrderToggle groupMode={groupMode} />
      <StatusToggle groupMode={groupMode} />
      {/* A floating frame has the same button in its toolbar. */}
      {docked ? <HeaderNewButton onBeforeNavigate={onBeforeNavigate} /> : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
    paddingLeft: theme.spacing[2],
    paddingBottom: 2,
  },
  title: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    userSelect: "none",
  },
  on: { backgroundColor: theme.colors.surfaceSidebarSelected },
}));
