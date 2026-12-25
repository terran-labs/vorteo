import { isWeb } from "@/constants/platform";
import { isSystemFactoryRole } from "@/workspace/lifecycle/system-workspace";
import { WorkspacePreviewRows } from "@/components/workspace-preview-rows";
import { WorkspaceHoverCardContext } from "@/components/workspace-hover-card-scope";
import {
  WorkspaceHoverHostRow,
  WorkspaceHoverIconRows,
  type WorkspaceHoverThreadInfo,
} from "@/components/workspace-hover-icon-rows";

import { useVortonTouch } from "@/vorton-touch";
import {
  useCallback,
  useMemo,
  useState,
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
} from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  Activity,
  Check,
  Copy,
  ExternalLink,
  FileDiff,
  Folder,
  FolderTree,
  GitBranch,
} from "lucide-react-native";
import { getForgePresentation, normalizeForge } from "@/git/forge";
import { ForgeBrandIcon } from "@/git/forge-icon";
import type { Theme } from "@/styles/theme";
import { CAN_HOVER, groupHoverStyle, hoverGroup, hoverStyle } from "@/styles/hover";
import { DiffStat } from "@/components/diff-stat";
import { Pressable } from "react-native";
import type { GestureResponderEvent } from "react-native";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import type { PrHint } from "@/git/use-pr-status-query";
import { openExternalUrl } from "@/utils/open-external-url";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { PrBadge } from "@/components/sidebar-workspace-list";
import { useIsCompactFormFactor } from "@/constants/layout";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { useSidebarFoldersSupported } from "@/sidebar-folders/actions";
import { EMPTY_SIDEBAR_FOLDER_STATE, useSidebarFolderStore } from "@/sidebar-folders/store";
import { sidebarWorkspaceAncestry } from "@/sidebar-folders/tree";
import {
  COUNTED_CHECK_PRESENTATIONS,
  countCheckPresentations,
  type CountedCheckPresentation,
} from "@/git/check-presentation";
import { formatCheckPresentationCountsLabel } from "@/git/check-presentation-copy";
import { CheckPresentationIcon, getCheckPresentationTone } from "@/git/check-presentation.view";
import { buildForgeChecksUrl } from "@/git/forge-url";
import { useAppSettings } from "@/hooks/use-settings";
import { FactoryStatusLine, useWorkspaceStatusLine } from "@/components/sidebar/factory-status";
import { useProjectFactory } from "@/components/sidebar/factory-instructions";

const HOVER_CARD_WIDTH = 260;

export type { WorkspaceHoverThreadInfo };

interface WorkspaceHoverCardProps {
  workspace: SidebarWorkspaceEntry;
  loading?: boolean;
  prHint: PrHint | null;
  isDragging: boolean;
  disabled?: boolean;
  /** Whether the sidebar row shows a pin marker in its trailing cluster. */
  showPinMarker?: boolean;
  /** Whether the sidebar row has the thread count that folds its threads out. */
  showThreadFold?: boolean;
  /** When hovering a specific thread row (e.g. in the folder sidebar), show its title and state. */
  thread?: WorkspaceHoverThreadInfo;
}

export function WorkspaceHoverCard({
  workspace,
  loading,
  prHint,
  isDragging,
  disabled = false,
  showPinMarker = false,
  showThreadFold = false,
  thread,
  children,
}: PropsWithChildren<WorkspaceHoverCardProps>): ReactNode {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();

  // A touch-capable screen can still have a mouse or trackpad: the card opens for it, and a finger
  // keeps its tap. A narrow window's sidebar covers the screen, so there is no room for the card.
  const touch = useVortonTouch();
  if (!isWeb || isCompact) {
    return children;
  }

  return (
    <HoverCard disabled={isDragging || disabled} mouseOnly={touch}>
      <HoverCardTrigger>
        <WorkspaceHoverCardContext.Provider value={!isDragging && !disabled}>
          {children}
        </WorkspaceHoverCardContext.Provider>
      </HoverCardTrigger>
      <HoverCardContent
        placement="right"
        role="menu"
        accessibilityLabel={t("workspace.hoverCard.scriptsAccessibility")}
        testID="workspace-hover-card"
        style={styles.card}
      >
        <WorkspaceHoverCardContent
          workspace={workspace}
          loading={loading}
          prHint={prHint}
          showPinMarker={showPinMarker}
          showThreadFold={showThreadFold}
          thread={thread}
        />
      </HoverCardContent>
    </HoverCard>
  );
}

function useHasFactoryReview(workspace: SidebarWorkspaceEntry): boolean {
  const factoryState = useProjectFactory(
    workspace.serverId,
    workspace.projectId ?? "",
    Boolean(
      workspace.factoryMembership?.installationId.startsWith("project-factory:") ||
      isSystemFactoryRole(workspace.systemMembership?.role),
    ),
  );
  const factoryRole = factoryState.data?.roles.find(
    (candidate) => candidate.workspaceId === workspace.workspaceId,
  );
  return Boolean(factoryRole?.instructions && factoryRole.instructions.review !== "none");
}

export function WorkspaceHoverCardContent({
  workspace,
  loading,
  prHint,
  showPinMarker = false,
  showThreadFold = false,
  thread,
}: {
  workspace: SidebarWorkspaceEntry;
  loading?: boolean;
  prHint: PrHint | null;
  showPinMarker?: boolean;
  showThreadFold?: boolean;
  thread?: WorkspaceHoverThreadInfo;
}): ReactElement {
  const { t } = useTranslation();
  const hasFactoryReview = useHasFactoryReview(workspace);
  return (
    <>
      <View style={styles.cardHeader}>
        <Text style={styles.cardTitle} testID="hover-card-workspace-name">
          {thread?.title ?? workspace.name}
        </Text>
      </View>
      <HoverStatusLineRow workspace={workspace} />
      <WorkspaceHoverIconRows
        workspace={workspace}
        loading={loading}
        showPinMarker={showPinMarker || Boolean(thread?.isPinned)}
        showThreadFold={showThreadFold}
        hasFactoryReview={hasFactoryReview}
        thread={thread}
      />
      {prHint ? <PrBadge hint={prHint} style={styles.cardInfoRow} /> : null}
      {workspace.diffStat ? (
        <View style={styles.cardInfoRow}>
          <View style={styles.cardInfoIconSlot}>
            <ThemedFileDiff size={12} uniProps={foregroundMutedColorMapping} />
          </View>
          <DiffStat
            additions={workspace.diffStat.additions}
            deletions={workspace.diffStat.deletions}
          />
        </View>
      ) : null}
      <AncestryRow workspace={workspace} />
      <WorkspaceHoverHostRow serverId={workspace.serverId} />
      {workspace.currentBranch ? (
        <CopyableInfoRow
          icon={ThemedGitBranch}
          value={workspace.currentBranch}
          copyValue={workspace.currentBranch}
          copyLabel={t("workspace.hoverCard.copyBranchName")}
          testID="hover-card-workspace-branch"
        />
      ) : null}
      {workspace.workspaceDirectoryLabel ? (
        <CopyableInfoRow
          icon={ThemedFolder}
          value={workspace.workspaceDirectoryLabel}
          copyValue={workspace.workspaceDirectory}
          copyLabel={t("workspace.hoverCard.copyPath")}
          testID="hover-card-workspace-cwd"
        />
      ) : null}
      {/* Running services with preview URLs, lost in merge 51f16b39f (e4e3bca72). */}
      <WorkspacePreviewRows scripts={workspace.scripts} />
      {prHint?.checks && prHint.checks.length > 0 ? (
        <>
          <View style={styles.separator} />
          <ChecksSummaryPressable checks={prHint.checks} url={prHint.url} forge={prHint.forge} />
        </>
      ) : null}
    </>
  );
}

const ThemedGitBranch = withUnistyles(GitBranch);
const ThemedActivity = withUnistyles(Activity);
const ThemedFolder = withUnistyles(Folder);
const ThemedFolderTree = withUnistyles(FolderTree);
const ThemedFileDiff = withUnistyles(FileDiff);

type CardInfoIcon = React.ComponentType<React.ComponentProps<typeof ThemedGitBranch>>;

/**
 * The workspace's place in the sidebar, from its outermost folder through its project, so a
 * pinned or grouped row still says where it lives.
 */
function AncestryRow({ workspace }: { workspace: SidebarWorkspaceEntry }): ReactElement {
  const foldersSupported = useSidebarFoldersSupported();
  const storedFolders = useSidebarFolderStore();
  const label = useMemo(
    () =>
      sidebarWorkspaceAncestry({
        state: foldersSupported ? storedFolders : EMPTY_SIDEBAR_FOLDER_STATE,
        projectKey: workspace.projectViewKey,
        projectName: workspace.projectName,
        workspaceKey: workspace.workspaceKey,
      }).join(" › "),
    [
      foldersSupported,
      storedFolders,
      workspace.projectViewKey,
      workspace.projectName,
      workspace.workspaceKey,
    ],
  );
  return (
    <View style={styles.cardInfoRow}>
      <View style={styles.cardInfoIconSlot}>
        <ThemedFolderTree size={12} uniProps={foregroundMutedColorMapping} />
      </View>
      <Text style={styles.cardInfoText} numberOfLines={2} testID="hover-card-workspace-ancestry">
        {label}
      </Text>
    </View>
  );
}

const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedCopy = withUnistyles(Copy);
const ThemedCheck = withUnistyles(Check);

const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const foregroundMutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** The workspace status line, when the sidebar shows it on hover. */
function HoverStatusLineRow({ workspace }: { workspace: SidebarWorkspaceEntry }) {
  const {
    settings: { workspaceStatusLine },
  } = useAppSettings();
  const status = useWorkspaceStatusLine(workspace, workspaceStatusLine === "hover");
  return status ? (
    <View style={styles.cardInfoRow} testID="hover-card-workspace-status-line">
      <View style={styles.cardInfoIconSlot}>
        <ThemedActivity size={12} uniProps={foregroundMutedColorMapping} />
      </View>
      <View style={styles.statusLineText}>
        <FactoryStatusLine status={status} />
      </View>
    </View>
  ) : null;
}

function renderChecksSummaryForgeIcon(icon: string, iconUniProps: typeof foregroundColorMapping) {
  return <ForgeBrandIcon iconKind={icon} size={12} uniProps={iconUniProps} />;
}

function CopyableInfoRow({
  icon: Icon,
  value,
  copyValue,
  copyLabel,
  testID,
}: {
  icon: CardInfoIcon;
  value: string;
  copyValue: string;
  copyLabel: string;
  testID: string;
}) {
  const [copied, setCopied] = useState(false);

  const handlePressIn = useCallback((event: GestureResponderEvent) => {
    event.stopPropagation();
  }, []);

  const handlePress = useCallback(() => {
    void copyToClipboard(copyValue);
    setCopied(true);
    setTimeout(() => {
      setCopied(false);
    }, 2000);
  }, [copyValue]);

  // CSS group hover swaps the row's icon for the copy icon and brightens the text.
  const textStyle = copied
    ? [styles.cardInfoText, styles.cardInfoTextHovered]
    : [styles.cardInfoText, styles.cardInfoTextGroupHover];

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={copyLabel}
      style={[styles.cardInfoRow, styles.cardInfoHoverGroup]}
      hitSlop={4}
      onPressIn={handlePressIn}
      onPress={handlePress}
    >
      {copied ? (
        <View style={styles.cardInfoIconSlot}>
          <ThemedCheck size={12} uniProps={foregroundColorMapping} />
        </View>
      ) : (
        <View style={styles.cardInfoIconSlot}>
          <View style={styles.cardInfoIdleIcon}>
            <Icon size={12} uniProps={foregroundMutedColorMapping} />
          </View>
          {CAN_HOVER ? (
            <View style={styles.cardInfoHoverIcon}>
              <ThemedCopy size={12} uniProps={foregroundColorMapping} />
            </View>
          ) : null}
        </View>
      )}
      <Text style={textStyle} numberOfLines={1} testID={testID}>
        {value}
      </Text>
    </Pressable>
  );
}

function ChecksSummaryPill({
  count,
  presentation,
}: {
  count: number;
  presentation: CountedCheckPresentation;
}) {
  if (count === 0) return null;
  return (
    <View style={styles.checksSummaryPill}>
      <CheckPresentationIcon presentation={presentation} size={12} />
      <Text style={checksSummaryTextStyle(presentation)}>{count}</Text>
    </View>
  );
}

function checksSummaryTextStyle(presentation: CountedCheckPresentation) {
  const tone = getCheckPresentationTone(presentation);
  if (tone === "success") return styles.checksStatusTextPassed;
  if (tone === "danger") return styles.checksStatusTextFailed;
  if (tone === "warning") return styles.checksStatusTextPending;
  return styles.checksStatusTextMuted;
}

/** CSS group hover swaps the forge icon for an external link icon and brightens the label. */
function ChecksSummaryContent({
  checks,
  forge,
}: {
  checks: NonNullable<PrHint["checks"]>;
  forge: PrHint["forge"];
}) {
  const { t } = useTranslation();
  const counts = countCheckPresentations(checks);
  const icon = getForgePresentation(normalizeForge(forge)).icon;

  return (
    <>
      <View style={styles.checksSummaryIdleIcon}>
        {renderChecksSummaryForgeIcon(icon, foregroundMutedColorMapping)}
      </View>
      {CAN_HOVER ? (
        <View style={styles.checksSummaryHoverIcon}>
          <ThemedExternalLink size={12} uniProps={foregroundColorMapping} />
        </View>
      ) : null}
      <Text style={[styles.checksSummaryLabel, styles.checksSummaryLabelHovered]}>
        {t("workspace.git.pr.sections.checks")}
      </Text>
      <View style={styles.checksSummaryCounts}>
        {COUNTED_CHECK_PRESENTATIONS.map((presentation) => (
          <ChecksSummaryPill
            key={presentation}
            count={counts[presentation]}
            presentation={presentation}
          />
        ))}
      </View>
    </>
  );
}

function ChecksSummaryPressable({
  checks,
  forge,
  url,
}: {
  checks: NonNullable<PrHint["checks"]>;
  forge: PrHint["forge"];
  url: string;
}) {
  const { t } = useTranslation();
  const counts = countCheckPresentations(checks);
  const accessibilityLabel = formatCheckPresentationCountsLabel(
    counts,
    t("workspace.git.pr.sections.checks"),
    t,
  );
  const handlePress = useCallback(() => {
    void openExternalUrl(buildForgeChecksUrl(forge, url) ?? url);
  }, [forge, url]);

  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="link"
      style={[styles.checksSummaryRow, styles.listRowHovered, styles.checksSummaryHoverGroup]}
      onPress={handlePress}
    >
      <ChecksSummaryContent checks={checks} forge={forge} />
    </Pressable>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    // The classic themes float it as menus and tooltips float: the popover fill, no hard border.
    backgroundColor: theme.appearance ? theme.colors.popover : theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.appearance ? theme.colors.popoverBorder : theme.colors.borderAccent,
    borderRadius: theme.borderRadius.lg,
    paddingTop: theme.spacing[2],
    width: HOVER_CARD_WIDTH,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 8,
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[2],
  },
  cardTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    flex: 1,
    minWidth: 0,
  },
  statusLineText: { flex: 1, minWidth: 0 },
  cardInfoRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[2],
  },
  cardInfoIconSlot: {
    width: 16,
    minHeight: 16,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  cardInfoText: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  cardInfoTextHovered: {
    color: theme.colors.foreground,
  },
  cardInfoHoverGroup: hoverGroup("workspace-card-info"),
  cardInfoTextGroupHover: groupHoverStyle("workspace-card-info", {
    color: theme.colors.foreground,
  }),
  cardInfoIdleIcon: groupHoverStyle("workspace-card-info", { display: "none" }),
  // Rendered only with hover capability, and hidden until the row is hovered.
  cardInfoHoverIcon: groupHoverStyle(
    "workspace-card-info",
    { display: "flex" },
    { display: "none" },
  ),
  separator: {
    height: 1,
    backgroundColor: theme.colors.border,
  },
  listRowHovered: hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  checksSummaryHoverGroup: hoverGroup("workspace-card-checks"),
  checksSummaryIdleIcon: groupHoverStyle("workspace-card-checks", { display: "none" }),
  checksSummaryHoverIcon: groupHoverStyle(
    "workspace-card-checks",
    { display: "flex" },
    { display: "none" },
  ),
  checksSummaryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: 6,
    minHeight: 28,
  },
  checksSummaryLabel: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  checksSummaryLabelHovered: groupHoverStyle("workspace-card-checks", {
    color: theme.colors.foreground,
  }),
  checksSummaryCounts: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    justifyContent: "flex-end",
  },
  checksSummaryPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  checksStatusTextFailed: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.statusDanger,
  },
  checksStatusTextPending: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.statusWarning,
  },
  checksStatusTextPassed: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.statusSuccess,
  },
  checksStatusTextMuted: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
}));
