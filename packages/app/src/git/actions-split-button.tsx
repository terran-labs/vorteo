import { useIsHairlineAffordance } from "@/appearance/shape";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useVortonTouch } from "@/vorton-touch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useCallback, useMemo } from "react";
import { View, Text, Pressable, type PressableStateCallbackType } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { ChevronDown, GitBranch, MoreVertical } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Shortcut } from "@/components/ui/shortcut";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { hoverStyle } from "@/styles/hover";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { actionsWithoutPrimary, type GitAction, type GitActions } from "@/git/policy";
import { useGitActionRunner } from "@/git/use-actions";
import { CONTROL_HEIGHTS, HEADER_CONTROL_HEIGHT } from "@/components/ui/control-geometry";

interface GitActionsSplitButtonProps {
  gitActions: GitActions;
  hideLabels?: boolean;
  menuOnly?: boolean;
}

interface GitActionMenuItemProps {
  action: GitAction;
  onSelect: (action: GitAction) => void;
  archiveShortcutKeys?: ShortcutKey[][] | null;
  needsSeparator?: boolean;
  showSeparator?: boolean;
  closeOnSelect?: boolean;
}

function GitActionMenuItem({
  action,
  onSelect,
  archiveShortcutKeys,
  needsSeparator,
  showSeparator,
  closeOnSelect,
}: GitActionMenuItemProps) {
  const compact = useIsCompactFormFactor();
  const touch = useVortonTouch();
  const showHint = compact || touch;
  const handleSelect = useCallback(() => onSelect(action), [onSelect, action]);
  const trailing = useMemo(
    () =>
      action.id === "archive-workspace" && !action.disabled && archiveShortcutKeys ? (
        <Shortcut chord={archiveShortcutKeys} />
      ) : undefined,
    [action.id, action.disabled, archiveShortcutKeys],
  );
  return (
    <View>
      {needsSeparator && showSeparator ? <DropdownMenuSeparator /> : null}
      <DropdownMenuItem
        testID={
          action.id === "archive-workspace"
            ? "workspace-archive-action"
            : `changes-menu-${action.id}`
        }
        leading={action.icon}
        trailing={trailing}
        disabled={action.disabled}
        tooltip={action.tooltip}
        description={showHint ? action.tooltip : undefined}
        muted={Boolean(action.unavailableMessage)}
        status={action.status}
        pendingLabel={action.pendingLabel}
        successLabel={action.successLabel}
        closeOnSelect={closeOnSelect}
        onSelect={handleSelect}
      >
        {action.label}
      </DropdownMenuItem>
    </View>
  );
}

export function GitActionsSplitButton({
  gitActions,
  hideLabels,
  menuOnly = false,
}: GitActionsSplitButtonProps) {
  const { theme } = useUnistyles();
  const hairline = useIsHairlineAffordance();
  const { t } = useTranslation();
  const runGitAction = useGitActionRunner();
  const archiveShortcutKeys = useShortcutKeys("archive-workspace");

  const getActionDisplayLabel = useCallback((action: GitAction): string => {
    if (action.status === "pending") return action.pendingLabel;
    if (action.status === "success") return action.successLabel;
    return action.label;
  }, []);

  const handlePrimaryPress = useCallback(() => {
    if (!gitActions.primary) {
      return;
    }
    runGitAction(gitActions.primary);
  }, [gitActions.primary, runGitAction]);

  const overflowMenuButtonStyle = useMemo(() => [styles.iconButton, styles.overflowMenuButton], []);

  const primaryDisabled = gitActions.primary?.disabled;
  const primaryPressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.splitButtonPrimary,
      pressed && inlineUnistylesStyle({ backgroundColor: theme.colors.surface2 }),
      primaryDisabled && styles.splitButtonPrimaryDisabled,
    ],
    [primaryDisabled, theme.colors.surface2],
  );

  const caretTriggerStyle = useCallback(
    ({ pressed, open }: { pressed: boolean; open: boolean }) => [
      styles.splitButtonCaret,
      (pressed || open) && inlineUnistylesStyle({ backgroundColor: theme.colors.surface2 }),
    ],
    [theme.colors.surface2],
  );

  const menuOnlyTriggerStyle = useCallback(
    ({ pressed, open }: { pressed: boolean; open: boolean }) => [
      styles.menuOnlyTrigger,
      hairline && styles.hairlineFrame,
      (pressed || open) && inlineUnistylesStyle({ backgroundColor: theme.colors.surface2 }),
    ],
    [hairline, theme.colors.surface2],
  );

  const menuOnlyActions = [
    ...(gitActions.primary ? [gitActions.primary] : []),
    ...actionsWithoutPrimary(gitActions),
  ];

  if (menuOnly) {
    if (menuOnlyActions.length === 0) {
      return null;
    }

    return (
      <DropdownMenu>
        <DropdownMenuTrigger
          testID="changes-actions-menu-trigger"
          style={menuOnlyTriggerStyle}
          accessibilityRole="button"
          accessibilityLabel={t("workspace.header.actions.workspaceActions")}
        >
          <GitBranch size={16} color={theme.colors.foregroundMuted} />
          <ChevronDown size={12} color={theme.colors.foregroundExtraMuted} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" testID="changes-primary-cta-menu">
          {menuOnlyActions.map((action, index) => (
            <GitActionMenuItem
              key={action.id}
              action={action}
              onSelect={runGitAction}
              archiveShortcutKeys={archiveShortcutKeys}
              needsSeparator={action.startsGroup}
              showSeparator={index > 0}
              closeOnSelect={
                action.status === "idle" &&
                action.id === "pr" &&
                action.label === action.pendingLabel &&
                action.label === action.successLabel
              }
            />
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  if (!gitActions.primary && gitActions.secondary.length === 0 && gitActions.menu.length === 0) {
    return null;
  }

  const primaryButton = gitActions.primary ? (
    <Tooltip enabledOnDesktop={Boolean(gitActions.primary.tooltip)} enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <View>
          <Pressable
            testID="changes-primary-cta"
            style={primaryPressableStyle}
            onPress={handlePrimaryPress}
            disabled={gitActions.primary.disabled}
            accessibilityRole="button"
            accessibilityLabel={gitActions.primary.label}
          >
            {gitActions.primary.status === "pending" ? (
              <LoadingSpinner
                size="small"
                color={theme.colors.foreground}
                style={styles.splitButtonSpinnerOnly}
              />
            ) : (
              <View style={styles.splitButtonContent}>
                {gitActions.primary.icon}
                {!hideLabels && (
                  <Text style={styles.splitButtonText}>
                    {getActionDisplayLabel(gitActions.primary)}
                  </Text>
                )}
              </View>
            )}
          </Pressable>
        </View>
      </TooltipTrigger>
      <TooltipContent>
        <Text style={styles.tooltipText}>{gitActions.primary.tooltip}</Text>
      </TooltipContent>
    </Tooltip>
  ) : null;

  return (
    <View style={styles.row}>
      {gitActions.primary ? (
        <View style={[styles.splitButton, hairline && styles.hairlineFrame]}>
          {primaryButton}
          {gitActions.secondary.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                testID="changes-primary-cta-caret"
                style={caretTriggerStyle}
                accessibilityRole="button"
                accessibilityLabel={t("workspace.git.actions.moreOptions")}
              >
                <ChevronDown size={16} color={theme.colors.foregroundExtraMuted} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" testID="changes-primary-cta-menu">
                {gitActions.secondary.map((action, index) => (
                  <GitActionMenuItem
                    key={action.id}
                    action={action}
                    onSelect={runGitAction}
                    archiveShortcutKeys={archiveShortcutKeys}
                    needsSeparator={action.startsGroup}
                    showSeparator={index > 0}
                    closeOnSelect={
                      action.status === "idle" &&
                      action.id === "pr" &&
                      action.label === action.pendingLabel &&
                      action.label === action.successLabel
                    }
                  />
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </View>
      ) : null}
      {gitActions.menu.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            testID="changes-overflow-menu"
            hitSlop={8}
            style={overflowMenuButtonStyle}
            accessibilityRole="button"
            accessibilityLabel={t("workspace.git.actions.moreActions")}
          >
            <MoreVertical size={16} color={theme.colors.foregroundMuted} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" width={220} testID="changes-overflow-content">
            {gitActions.menu.map((action) => (
              <GitActionMenuItem
                key={action.id}
                action={action}
                onSelect={runGitAction}
                closeOnSelect={false}
              />
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  tooltipText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  // Hairline themes outline the split button and the menu-only trigger at rest.
  hairlineFrame: {
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
  },
  splitButton: {
    height: theme.shape.splitButtonHeight,
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "stretch",
    borderRadius: theme.shape.controlRadius,
    overflow: "hidden",
  },
  splitButtonPrimary: {
    minHeight: theme.shape.splitButtonHeight,
    borderRadius: theme.shape.controlRadius,
    flexShrink: 0,
    paddingHorizontal: theme.spacing[3],
    justifyContent: "center",
    position: "relative",
    ...hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  },
  menuOnlyTrigger: {
    width: {
      xs: 48,
      md: 42,
    },
    height: {
      xs: CONTROL_HEIGHTS.sm,
      md: HEADER_CONTROL_HEIGHT,
    },
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[1],
    borderRadius: theme.shape.controlRadius,
    ...hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  },
  splitButtonPrimaryDisabled: {
    opacity: 0.6,
  },
  splitButtonText: {
    fontSize: theme.fontSize.base,
    lineHeight: theme.fontSize.base * 1.5,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.normal,
  },
  splitButtonContent: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: {
      xs: theme.spacing[2],
      md: theme.spacing[1],
    },
  },
  splitButtonSpinnerOnly: {
    transform: [{ scale: 0.8 }],
  },
  splitButtonCaret: {
    width: theme.shape.splitButtonHeight,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.shape.controlRadius,
    ...hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  },
  iconButton: {
    width: {
      xs: CONTROL_HEIGHTS.sm,
      md: HEADER_CONTROL_HEIGHT,
    },
    height: {
      xs: CONTROL_HEIGHTS.sm,
      md: HEADER_CONTROL_HEIGHT,
    },
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.shape.controlRadius,
  },
  overflowMenuButton: {
    marginRight: -theme.spacing[2],
  },
}));
