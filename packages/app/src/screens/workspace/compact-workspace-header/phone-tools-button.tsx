import { useCallback, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { FileDiff, FolderOpen, LayoutGrid, MessageSquare, Terminal } from "lucide-react-native";
import { DiffStat } from "@/components/diff-stat";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  useDropdownMenuClose,
} from "@/components/ui/dropdown-menu";
import {
  iconButtonChromeGlyphSize,
  mutedIconColorMapping,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useVisibleWorkspaceDiffStat } from "@/composer/workspace-diff-stat";
import type { WorkspaceTool } from "@/screens/workspace/workspace-tools";

// The trigger draws at 32pt beside its island neighbours, so only vertical slop is free.
const TRIGGER_HIT_SLOP = { top: 8, bottom: 8 } as const;

const TOOL_ICONS = {
  chat: withUnistyles(MessageSquare),
  files: withUnistyles(FolderOpen),
  changes: withUnistyles(FileDiff),
  terminal: withUnistyles(Terminal),
} as const;

const TOOL_LABELS = {
  chat: "settings.sections.chat",
  files: "workspace.tabs.actions.files",
  changes: "workspace.tabs.actions.changes",
  terminal: "workspace.tabs.fallback.terminal",
} as const;

const ThemedLayoutGrid = withUnistyles(LayoutGrid);

interface PhoneToolsProps {
  serverId: string;
  workspaceId: string;
  /** The tool on screen, or null when what is open is none of them. */
  activeTool: WorkspaceTool | null;
  showChanges: boolean;
  createTerminalDisabled: boolean;
  onSelectTool: (tool: WorkspaceTool) => void;
}

/**
 * The compact header's one button to Chat, Files, Changes and Terminal. A phone has no tab strip
 * and no Explorer toggle; elsewhere Files and Changes are tiles among the thread's cards. The sheet
 * and what it reads exist only while it is open.
 */
export function PhoneToolsButton(props: PhoneToolsProps) {
  const { t } = useTranslation();
  const label = t("workspace.header.actions.workspaceTools");
  const chrome = useIconButtonChromeStyle({ size: "large" });
  return (
    <DropdownMenu compactMode="sheet">
      <DropdownMenuTrigger
        style={chrome}
        hitSlop={TRIGGER_HIT_SLOP}
        accessibilityRole="button"
        accessibilityLabel={label}
        testID="phone-tools-button"
      >
        <ThemedLayoutGrid
          size={iconButtonChromeGlyphSize("large")}
          uniProps={mutedIconColorMapping}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent sheetTitle={label} testID="phone-tools-sheet">
        <PhoneToolsGrid {...props} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function PhoneToolsGrid({
  serverId,
  workspaceId,
  activeTool,
  showChanges,
  createTerminalDisabled,
  onSelectTool,
}: PhoneToolsProps) {
  const close = useDropdownMenuClose();
  const choose = useCallback(
    (tool: WorkspaceTool) => {
      close();
      onSelectTool(tool);
    },
    [close, onSelectTool],
  );
  return (
    <View style={styles.grid} accessibilityRole="tablist">
      <PhoneToolTile tool="chat" selected={activeTool === "chat"} onSelect={choose} />
      <PhoneToolTile tool="files" selected={activeTool === "files"} onSelect={choose} />
      {showChanges ? (
        <PhoneToolTile tool="changes" selected={activeTool === "changes"} onSelect={choose}>
          <ChangesCount serverId={serverId} workspaceId={workspaceId} />
        </PhoneToolTile>
      ) : null}
      <PhoneToolTile
        tool="terminal"
        selected={activeTool === "terminal"}
        disabled={createTerminalDisabled && activeTool !== "terminal"}
        onSelect={choose}
      />
    </View>
  );
}

function ChangesCount({ serverId, workspaceId }: { serverId: string; workspaceId: string }) {
  const diff = useVisibleWorkspaceDiffStat(serverId, workspaceId);
  return diff ? <DiffStat additions={diff.additions} deletions={diff.deletions} /> : null;
}

function PhoneToolTile({
  tool,
  selected,
  disabled = false,
  onSelect,
  children,
}: {
  tool: WorkspaceTool;
  selected: boolean;
  disabled?: boolean;
  onSelect: (tool: WorkspaceTool) => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const Icon = TOOL_ICONS[tool];
  const handlePress = useCallback(() => onSelect(tool), [onSelect, tool]);
  const accessibilityState = useMemo(() => ({ selected, disabled }), [selected, disabled]);
  return (
    <PressHighlight
      testID={`phone-tool-${tool}`}
      style={[styles.tile, selected && styles.selected, disabled && styles.disabled]}
      highlightStyle={styles.pressed}
      accessibilityRole="tab"
      accessibilityState={accessibilityState}
      // The web build does not carry `selected` over from accessibilityState.
      aria-selected={selected}
      disabled={disabled}
      onPress={handlePress}
    >
      <Icon size={18} uniProps={mutedIconColorMapping} />
      <Text style={styles.label} numberOfLines={1}>
        {t(TOOL_LABELS[tool])}
      </Text>
      {children}
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    // The menu sheet already insets its content; this lines the tiles up with its title.
    paddingHorizontal: theme.spacing[1],
    paddingVertical: theme.spacing[2],
  },
  tile: {
    flexBasis: "45%",
    flexGrow: 1,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  selected: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  pressed: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  disabled: {
    opacity: theme.opacity[50],
  },
  label: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
}));
