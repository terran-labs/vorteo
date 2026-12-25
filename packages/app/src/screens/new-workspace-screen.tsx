import { guardDraftClientBeforeDispatch } from "@/agent-profiles/internal/draft-node-access-guard";
import { queryClient as appQueryClient } from "@/data/query-client";
import { retryAgentConfig } from "./new-workspace-retry";
import {
  launchedProfile,
  rememberLaunchedProfile,
} from "@/create-agent-preferences/last-used-profile";
import type { ReactElement } from "react";
import { withUnistyles } from "react-native-unistyles";
import type { TFunction } from "i18next";
import { FolderPlus, ChevronDown } from "lucide-react-native";
import { LaunchControl } from "@/screens/new-workspace/form/launch-control";
import type { PressableStateCallbackType } from "react-native";
import type { RefObject } from "react";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import { getHostProjectSourceDirectory } from "@/projects/host-projects";
import { useUnistyles } from "react-native-unistyles";
import { Folder } from "lucide-react-native";
import { projectIconPlaceholderLabelFromDisplayName } from "@/utils/project-display-name";
import { Pressable } from "react-native";
import { GitBranch } from "lucide-react-native";
import { GitPullRequest } from "lucide-react-native";
import { useNewWorkspaceProjectDirectory } from "./new-workspace/project-directory";
import { buildWorkspaceDraftAgentConfig } from "./workspace/workspace-draft-agent-config";
import { useAppSettings } from "@/hooks/use-settings";
import { transferTaskAttachments } from "@/task-environments/attachments";
import {
  clearAttachedNodes,
  replaceDraftAttachedNodeOptions,
} from "@/task-environments/attached-nodes-store";
import {
  readExecutionInstallation,
  installationDefaultServerId,
} from "@/execution-installation/policy";

import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardTranslateView } from "@/keyboard/shift";
import { HEADER_INNER_HEIGHT } from "@/constants/layout";
import type {
  CreateAgentRequestOptions,
  CreateWorkspaceRequestOptions,
} from "@getpaseo/client/internal/daemon-client";
import type {
  AgentSnapshotPayload,
  CreationSnapshot,
  WorkspaceMatch,
} from "@getpaseo/protocol/messages";
import { encodeImages } from "@/utils/encode-images";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { hoverStyle } from "@/styles/hover";
import { createNameId } from "mnemonic-id";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Composer } from "@/composer";

import { useComposerEditingSession, useComposerFullscreen } from "@/composer/editing-session";
import { useFullscreenSlotFrame } from "@/composer/dock";
import { FileDropZone } from "@/components/file-drop/file-drop-zone";
import {
  resolveComposerAttachmentSubmitFormat,
  splitComposerAttachmentsForSubmit,
} from "@/composer/attachments/submit";
import { ProjectIconView } from "@/components/project-icon-view";
import { Combobox, ComboboxItem } from "@/components/ui/combobox";
import type { ComboboxOption as ComboboxOptionType, ComboboxProps } from "@/components/ui/combobox";
import { ComboboxTrigger } from "@/components/ui/combobox-trigger";
import { Shortcut } from "@/components/ui/shortcut";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

import { isNative } from "@/constants/platform";
import { ScreenTitle } from "@/components/headers/screen-title";
import { ScreenHeader } from "@/components/headers/screen-header";
import { DroppedHeaderSpacer } from "@/components/headers/dropped-header-spacer";
import { SidebarMenuToggle } from "@/components/headers/menu-header";
import { TitlebarDragRegion } from "@/components/desktop/titlebar-drag-region";

import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-context";
import { useAgentInputDraft } from "@/composer/draft/input-draft";
import { useForgeSearchQuery } from "@/git/use-forge-search-query";
import { useCheckoutStatusQuery } from "@/git/use-status-query";
import { ensureCheckoutStatus } from "@/git/checkout-status-cache";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { resolveTerminalProfiles } from "@getpaseo/protocol/terminal-profiles";
import type { TerminalProfile } from "@getpaseo/protocol/messages";
import { resolveLaunchTarget, type LaunchTarget } from "@/new-workspace-launch/target";
import { useTerminalComposerState } from "@/new-workspace-launch/composer-state";
import { runCreateTerminalWorkspace } from "./new-workspace-terminal";
import {
  useHostRuntimeClient,
  useHostRuntimeConnectionStatuses,
  useHostRuntimeIsConnected,
  useHosts,
  type HostRuntimeConnectionStatus,
} from "@/runtime/host-runtime";
import { useHostFeature, useHostFeatureMap } from "@/runtime/host-features";
import type { HostProfile } from "@/types/host-connection";
import {
  navigateToWorkspace,
  openWorkspaceTabWithoutNavigating,
  useLastWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { normalizeWorkspaceDescriptor, type WorkspaceDescriptor } from "@/stores/session-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { buildNewWorkspaceDraftKey, generateDraftId } from "@/stores/draft-keys";
import { useOpenAddProject } from "@/hooks/use-open-add-project";
import { isActiveCreateFlowForDraft, useCreateFlowStore } from "@/stores/create-flow-store";
import {
  useWorkspaceDraftSubmissionStore,
  type PendingWorkspaceDraftSetup,
} from "@/stores/workspace-draft-submission-store";
import { useKeyboardActionHandler } from "@/hooks/use-keyboard-action-handler";
import type { KeyboardActionId } from "@/keyboard/keyboard-action-dispatcher";
import { useFormPreferences } from "@/hooks/use-form-preferences";
import type { CreateAgentInitialValues } from "@/hooks/use-agent-form-state";
import { toErrorMessage } from "@/utils/error-messages";

import {
  getHostProjectId,
  getWorktreeSupportForHostProject,
  hostProjectFromRoute,
  hostProjectFromWorkspace,
  resolveRoutedHostProject,
  useHostProjects,
  type HostProjectListItem,
} from "@/projects/host-projects";
import { useProjectIcons } from "@/projects/icons";
import { useNewWorkspaceProjectStore } from "@/stores/new-workspace-project-store";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { ComposerAttachment } from "@/attachments/types";
import {
  useDraftWorkspaceAttachmentScopeKey,
  useWorkspaceAttachments,
} from "@/attachments/workspace-attachments-store";
import type { MessagePayload } from "@/composer/types";
import {
  RelatedWorkspacesCard,
  shouldAskBeforeCreating,
  type RelatedWorkspaceTarget,
} from "@/related-workspaces";
import type { UserComposerAttachment } from "@/attachments/types";
import type { AgentAttachment, ForgeSearchItem } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import type { WorkspaceDraftTabSetup, WorkspaceTabTarget } from "@/workspace-tabs/model";
import { isEmptyWorkspaceSubmission, runCreateEmptyWorkspace } from "./new-workspace-empty";
import {
  getWorkspaceNamingAttachments,
  remapDraftCwdToWorkspace,
} from "./new-workspace-fork-context";
import {
  buildPickerOptionData,
  defaultBasePickerItem,
  pickerItemLabel,
  pickerItemToCheckoutRequest,
  type BranchPickerDetail,
  type PickerCheckoutRequest,
  type PickerItem,
  type PickerOptionData,
} from "./new-workspace-picker-item";
import {
  clearPickerPrAttachmentForTargetChange,
  initialPickerSelectionState,
  reducePickerSelection,
  syncPickerPrAttachment,
} from "./new-workspace-picker-state";
import {
  resolveNewWorkspaceAutomaticServerId,
  resolveNewWorkspaceInitialServerId,
} from "./new-workspace-initial-context";
import { buildNewWorkspaceProjectIconTargets } from "./new-workspace/project-icon-targets";
import {
  NO_PROJECT_DIRECTORY,
  NO_PROJECT_OPTION_ID,
  useNewWorkspaceProjectPicker,
} from "./new-workspace/project-picker";

import { ImportSessionButton } from "./new-workspace/import-session-button";
import { LaunchPickerCollapse } from "@/composer/draft/launch-transition";
import { useImportSession } from "@/hooks/use-import-session";
import {
  buildTerminalsQueryKey,
  type ListTerminalsPayload,
  upsertCreatedTerminalPayload,
} from "./workspace/terminals/state";
import { placeCreatedWorkspaceInFolder } from "@/sidebar-folders/actions";
import {
  START_DIRECTORY_BROWSE,
  START_DIRECTORY_EMPTY,
  START_DIRECTORY_SEARCH,
  START_DIRECTORY_TITLE,
  START_DIRECTORY_TOOLTIP,
  START_FOLDER_EMPTY,
  START_FOLDER_MODE_LOST,
  START_FOLDER_SEARCH,
  START_FOLDER_TITLE,
  START_FOLDER_TOOLTIP,
  START_FOLDERS_SAVING,
  START_NEEDS_DIRECTORY,
} from "@/folders-view/dialogs/words";
import {
  fileByLabel,
  folderThreadOptions,
  labelledWorkspaceAgent,
  planFolderStart,
  sheetComposerDirectory,
  type FolderStartRequest,
} from "@/folders-view/start/folder-start";
import { FolderStartLines } from "@/folders-view/start/folder-start-lines";
import { useProjectScreensShown } from "@/projects/project-screens";
import { useSheetStart, type SheetPlaceChoice } from "./new-workspace/folder-choice";
import { captureWorkspaceDraftCleanup } from "./new-workspace/background-handoff";
import { useNewWorkspaceScreenPresence } from "./new-workspace/screen-presence";

function useIsNewWorkspaceDraftHandoffActive(input: {
  draftId: string | undefined;
  selectedServerId: string;
}): boolean {
  const normalizedDraftId = input.draftId?.trim() ?? "";
  return useCreateFlowStore((state) =>
    isActiveCreateFlowForDraft({
      draftId: normalizedDraftId,
      serverId: input.selectedServerId,
      pending: normalizedDraftId ? state.pendingByDraftId[normalizedDraftId] : null,
    }),
  );
}

function resolveVisibleDraftContextScopeKeys(input: {
  isDraftHandoffActive: boolean;
  draftContextScopeKey: string;
}): readonly string[] {
  if (input.isDraftHandoffActive || !input.draftContextScopeKey) {
    return [];
  }
  return [input.draftContextScopeKey];
}

function isNewWorkspacePending(input: {
  pendingAction: "chat" | "empty" | "terminal" | null;
  isDraftHandoffActive: boolean;
}): boolean {
  return input.pendingAction !== null || input.isDraftHandoffActive;
}

function buildFirstAgentContext(input: {
  prompt: string;
  attachments: AgentAttachment[];
}): { prompt?: string; attachments?: AgentAttachment[] } | undefined {
  const trimmedPrompt = input.prompt.trim();
  if (!trimmedPrompt && input.attachments.length === 0) {
    return undefined;
  }

  return {
    ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
    attachments: input.attachments,
  };
}

interface NewWorkspaceScreenProps {
  serverId: string;
  sourceDirectory?: string;
  projectId?: string;
  projectViewKey?: string;
  folderId?: string;
  displayName?: string;
  draftId?: string;
}

// A terminal launch sends argv, not a message: there is nothing to attach and
// no draft to persist, so the composer's attachment and draft seams are inert.
const NO_TERMINAL_ATTACHMENTS: UserComposerAttachment[] = [];
function useRelatedWorkspaceSuggestionsEnabled(): boolean {
  // Defaults enable suggestions. Wait for a saved opt-out before sharing any draft.
  const { settings, isLoading, error } = useAppSettings();
  return !isLoading && !error && settings.suggestRelatedWorkspaces;
}

/** The selected project's id on this host, for ranking its workspaces first. */
function resolveRelatedProjectId(
  project: HostProjectListItem | null,
  serverId: string,
): string | null {
  return project ? getHostProjectId(project, serverId) : null;
}

function noopChangeAttachments() {}
function noopClearDraft() {}

// Stable reference so the keyboard-action handler doesn't re-register each render.
const PROJECT_PICK_ACTIONS: readonly KeyboardActionId[] = ["workspace.project.pick"];
// Height of a single picker-trigger badge. The Base-row spacer reserves exactly
// this so toggling Isolation to Local hides the row without shifting the form.
const BADGE_HEIGHT = 28;

function RefPickerBadgeContent({
  selectedItem,
  triggerLabel,
  iconColor,
  iconSize,
}: {
  selectedItem: PickerItem | null;
  triggerLabel: string;
  iconColor: string;
  iconSize: number;
}) {
  return (
    <>
      <View style={styles.badgeIconBox}>
        {selectedItem?.kind === "github-pr" ? (
          <GitPullRequest size={iconSize} color={iconColor} />
        ) : (
          <GitBranch size={iconSize} color={iconColor} />
        )}
      </View>
      <Text style={styles.badgeText} numberOfLines={1}>
        {triggerLabel}
      </Text>
    </>
  );
}

function RefPickerTrigger({
  pickerAnchorRef,
  onPress,
  disabled,
  badgePressableStyle,
  selectedItem,
  triggerLabel,
  accessibilityLabel,
  tooltipLabel,
  iconColor,
  iconSize,
}: {
  pickerAnchorRef: React.RefObject<View | null>;
  onPress: () => void;
  disabled: boolean;
  badgePressableStyle: React.ComponentProps<typeof Pressable>["style"];
  selectedItem: PickerItem | null;
  triggerLabel: string;
  accessibilityLabel: string;
  tooltipLabel: string;
  iconColor: string;
  iconSize: number;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild triggerRefProp="ref">
        <ComboboxTrigger
          chevron={metaChevron}
          ref={pickerAnchorRef}
          testID="new-workspace-ref-picker-trigger"
          onPress={onPress}
          disabled={disabled}
          style={badgePressableStyle}
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
        >
          <RefPickerBadgeContent
            selectedItem={selectedItem}
            triggerLabel={triggerLabel}
            iconColor={iconColor}
            iconSize={iconSize}
          />
        </ComboboxTrigger>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <Text style={styles.tooltipText}>{tooltipLabel}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function ProjectPickerTrigger({
  pickerAnchorRef,
  onPress,
  disabled,
  badgePressableStyle,
  label,
  tooltipLabel,
  projectViewKey,
  iconDataUri,
  iconColor,
  iconSize,
  heading,
  testID = "new-workspace-project-picker-trigger",
  accessibilityLabel = "Thread project",
}: {
  pickerAnchorRef: React.RefObject<View | null>;
  onPress: () => void;
  disabled: boolean;
  badgePressableStyle: React.ComponentProps<typeof Pressable>["style"];
  label: string;
  tooltipLabel: string;
  /** The folder and directory controls reuse this trigger under their own names. */
  testID?: string;
  accessibilityLabel?: string;
  projectViewKey: string | null;
  iconDataUri: string | null;
  iconColor: string;
  iconSize: number;
  heading?: string;
}) {
  const placeholderLabel = projectIconPlaceholderLabelFromDisplayName(label);
  const placeholderInitial = placeholderLabel.charAt(0).toUpperCase() || "?";
  return (
    <Tooltip>
      <TooltipTrigger asChild triggerRefProp="ref">
        <ComboboxTrigger
          chevron={metaChevron}
          ref={pickerAnchorRef}
          testID={testID}
          onPress={onPress}
          disabled={disabled}
          style={badgePressableStyle}
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
        >
          <View style={heading ? styles.compactHeadingText : styles.projectLabelRow}>
            {heading ? (
              <ScreenTitle testID="new-workspace-header-title">{heading}</ScreenTitle>
            ) : null}
            <View style={styles.projectLabelRow}>
              <View style={styles.badgeIconBox}>
                {projectViewKey ? (
                  <ProjectIconView
                    iconDataUri={iconDataUri}
                    initial={placeholderInitial}
                    projectViewKey={projectViewKey}
                    size={ICON_SIZE.md}
                    textStyle={styles.projectIconFallbackText}
                  />
                ) : (
                  <Folder size={iconSize} color={iconColor} />
                )}
              </View>
              <Text style={styles.badgeText} numberOfLines={1}>
                {label}
              </Text>
            </View>
          </View>
        </ComboboxTrigger>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <Text style={styles.tooltipText}>{tooltipLabel}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function PickerOptionItem({
  testID,
  label,
  description,
  selected,
  active,
  disabled,
  onPress,
  isBranch,
  trailingLabel,
  accessibilityLabel,
  iconColor,
  iconSize,
}: {
  testID: string;
  label: string;
  description: string | undefined;
  selected: boolean;
  active: boolean;
  disabled: boolean;
  onPress: () => void;
  isBranch: boolean;
  trailingLabel?: string;
  accessibilityLabel?: string;
  iconColor: string;
  iconSize: number;
}) {
  const leadingSlot = useMemo(
    () => (
      <View style={styles.rowIconBox}>
        {isBranch ? (
          <GitBranch size={iconSize} color={iconColor} />
        ) : (
          <GitPullRequest size={iconSize} color={iconColor} />
        )}
      </View>
    ),
    [isBranch, iconSize, iconColor],
  );
  const trailingSlot = useMemo(
    () =>
      trailingLabel ? <Text style={styles.refDivergenceLabel}>{trailingLabel}</Text> : undefined,
    [trailingLabel],
  );
  return (
    <ComboboxItem
      testID={testID}
      label={label}
      description={description}
      selected={selected}
      active={active}
      disabled={disabled}
      onPress={onPress}
      leadingSlot={leadingSlot}
      trailingSlot={trailingSlot}
      accessibilityLabel={accessibilityLabel}
    />
  );
}

function IsolationOptionItem({
  optionId,
  label,
  selected,
  active,
  disabled,
  onPress,
  iconColor,
  iconSize,
}: {
  optionId: string;
  label: string;
  selected: boolean;
  active: boolean;
  disabled: boolean;
  onPress: () => void;
  iconColor: string;
  iconSize: number;
}) {
  const leadingSlot = useMemo(
    () => (
      <View style={styles.rowIconBox}>
        {optionId === "worktree" ? (
          <GitBranch size={iconSize} color={iconColor} />
        ) : (
          <Folder size={iconSize} color={iconColor} />
        )}
      </View>
    ),
    [optionId, iconSize, iconColor],
  );
  return (
    <ComboboxItem
      testID={`workspace-create-isolation-${optionId}`}
      label={label}
      selected={selected}
      active={active}
      disabled={disabled}
      onPress={onPress}
      leadingSlot={leadingSlot}
    />
  );
}

function ProjectOptionItem({
  testID,
  projectViewKey,
  iconDataUri,
  label,
  description,
  selected,
  active,
  disabled,
  onPress,
}: {
  testID: string;
  projectViewKey: string;
  iconDataUri: string | null;
  label: string;
  description: string | undefined;
  selected: boolean;
  active: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const placeholderLabel = projectIconPlaceholderLabelFromDisplayName(label);
  const placeholderInitial = placeholderLabel.charAt(0).toUpperCase() || "?";
  const leadingSlot = useMemo(
    () => (
      <View style={styles.rowIconBox}>
        <ProjectIconView
          iconDataUri={iconDataUri}
          initial={placeholderInitial}
          projectViewKey={projectViewKey}
          size={ICON_SIZE.md}
          textStyle={styles.projectIconFallbackText}
        />
      </View>
    ),
    [iconDataUri, placeholderInitial, projectViewKey],
  );

  return (
    <ComboboxItem
      testID={testID}
      label={label}
      description={description}
      selected={selected}
      active={active}
      disabled={disabled}
      onPress={onPress}
      leadingSlot={leadingSlot}
    />
  );
}

function NewWorkspacePickerOption({
  option,
  selected,
  active,
  onPress,
  itemById,
  isPending,
}: {
  option: ComboboxOptionType;
  selected: boolean;
  active: boolean;
  onPress: () => void;
  itemById: Map<string, PickerItem>;
  isPending: boolean;
}) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const item = itemById.get(option.id);
  if (!item) return <View key={option.id} />;

  const isBranch = item.kind === "branch";
  const testID = isBranch
    ? `new-workspace-ref-picker-branch-${item.name}`
    : `new-workspace-ref-picker-pr-${item.item.number}`;
  const description =
    !isBranch && item.item.baseRefName
      ? t("newWorkspace.refPicker.intoBase", { baseRef: item.item.baseRefName })
      : undefined;

  return (
    <PickerOptionItem
      testID={testID}
      label={pickerItemLabel(item)}
      description={description}
      selected={selected}
      active={active}
      disabled={isPending}
      onPress={onPress}
      isBranch={isBranch}
      trailingLabel={isBranch ? item.divergenceLabel : undefined}
      accessibilityLabel={isBranch ? item.accessibilityLabel : undefined}
      iconColor={theme.colors.foregroundMuted}
      iconSize={theme.iconSize.sm}
    />
  );
}

function NewWorkspaceProjectPickerOption({
  option,
  selected,
  active,
  onPress,
  projectByOptionId,
  projectIconDataByProjectViewKey,
  selectedServerId,
  isPending,
  supportsWorkspaceMultiplicity,
}: {
  option: ComboboxOptionType;
  selected: boolean;
  active: boolean;
  onPress: () => void;
  projectByOptionId: Map<string, HostProjectListItem>;
  projectIconDataByProjectViewKey: Map<string, string | null>;
  selectedServerId: string;
  isPending: boolean;
  supportsWorkspaceMultiplicity: boolean;
}) {
  if (option.id === NO_PROJECT_OPTION_ID) {
    return (
      <ComboboxItem
        testID="new-workspace-project-picker-option-none"
        label={option.label}
        description="A top-level thread with no starting folder"
        selected={selected}
        active={active}
        disabled={isPending}
        onPress={onPress}
      />
    );
  }
  const project = projectByOptionId.get(option.id);
  if (!project) return <View key={option.id} />;
  const sourceDirectory =
    getHostProjectSourceDirectory(project, selectedServerId) ?? project.iconWorkingDir;

  return (
    <ProjectOptionItem
      testID={`new-workspace-project-picker-option-${project.viewKey}`}
      projectViewKey={project.viewKey}
      iconDataUri={projectIconDataByProjectViewKey.get(project.viewKey) ?? null}
      label={project.projectName}
      description={sourceDirectory}
      selected={selected}
      active={active}
      disabled={
        isPending ||
        (!supportsWorkspaceMultiplicity &&
          !project.hosts.some((host) => host.worktreeSupport !== "unsupported"))
      }
      onPress={onPress}
    />
  );
}

function AddProjectPickerAction({ onPress }: { onPress: () => void }) {
  const { t } = useTranslation();
  const openProjectKeys = useShortcutKeys("new-agent");
  const shortcut = useMemo(
    () => (openProjectKeys ? <Shortcut chord={openProjectKeys} /> : null),
    [openProjectKeys],
  );

  return (
    <ComboboxItem
      testID="new-workspace-project-picker-add-project"
      label={t("sidebar.actions.addProject")}
      onPress={onPress}
      leadingSlot={addProjectIcon}
      trailingSlot={shortcut}
    />
  );
}

function IsolationPickerTrigger({
  pickerAnchorRef,
  onPress,
  disabled,
  badgePressableStyle,
  isolation,
  label,
  tooltipLabel,
  iconColor,
  iconSize,
}: {
  pickerAnchorRef: React.RefObject<View | null>;
  onPress: () => void;
  disabled: boolean;
  badgePressableStyle: React.ComponentProps<typeof Pressable>["style"];
  isolation: "local" | "worktree";
  label: string;
  tooltipLabel: string;
  iconColor: string;
  iconSize: number;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild triggerRefProp="ref">
        <ComboboxTrigger
          chevron={metaChevron}
          ref={pickerAnchorRef}
          testID="workspace-create-isolation-trigger"
          onPress={onPress}
          disabled={disabled}
          style={badgePressableStyle}
          accessibilityRole="button"
          accessibilityLabel="Thread isolation"
        >
          <View style={styles.badgeIconBox}>
            {isolation === "worktree" ? (
              <GitBranch size={iconSize} color={iconColor} />
            ) : (
              <Folder size={iconSize} color={iconColor} />
            )}
          </View>
          <Text style={styles.badgeText} numberOfLines={1}>
            {label}
          </Text>
        </ComboboxTrigger>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <Text style={styles.tooltipText}>{tooltipLabel}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

// Wraps a single argument control in the mobile vertical stack. On desktop the
// controls are laid out in one horizontal row, so no per-control wrapper is used.
// Decorative padding must not block the dock background from iOS hit testing.
function FormRow({ children }: { children: React.ReactNode }) {
  return (
    <View style={styles.row} pointerEvents="box-none">
      {children}
    </View>
  );
}

interface WorkspaceIsolationState {
  isolation: "local" | "worktree";
  setIsolation: (value: "local" | "worktree") => void;
  effectiveIsolation: "local" | "worktree";
  canCreateWorktree: boolean;
  showRefPicker: boolean;
}

// Preserve the user's worktree choice while route metadata is provisional. Once
// the authoritative placement arrives, unsupported projects fall back to local.
function useWorkspaceIsolation(input: {
  supportsMultiplicity: boolean;
  worktreeSupport: "supported" | "unsupported" | "unknown";
}): WorkspaceIsolationState {
  const { supportsMultiplicity, worktreeSupport } = input;
  // The last isolation choice is remembered alongside the other New Workspace
  // form preferences (provider, model, mode). A manual in-screen pick overrides
  // the remembered default until the screen remounts.
  const { preferences, updatePreferences } = useFormPreferences();
  const [manualIsolation, setManualIsolation] = useState<"local" | "worktree" | null>(null);
  const isolation = manualIsolation ?? preferences.isolation ?? "local";
  const canCreateWorktree = supportsMultiplicity && worktreeSupport !== "unsupported";
  const isWorktree = isolation === "worktree" && canCreateWorktree;

  const setIsolation = useCallback(
    (value: "local" | "worktree") => {
      setManualIsolation(value);
      void updatePreferences({ isolation: value });
    },
    [updatePreferences],
  );

  return {
    isolation,
    setIsolation,
    effectiveIsolation: isWorktree ? "worktree" : "local",
    canCreateWorktree,
    showRefPicker: !supportsMultiplicity || isWorktree,
  };
}

function normalizeBranchDetails(
  data: { branchDetails?: BranchPickerDetail[]; branches?: string[] } | undefined,
): BranchPickerDetail[] {
  const details = data?.branchDetails;
  if (details && details.length > 0) return details;
  const names = data?.branches ?? [];
  return names.map((name) => ({ name, committerDate: 0 }));
}

/**
 * "background" means the user left the New workspace screen mid-creation, so nothing navigated
 * and the screen — if still mounted under another route — has to drop its pending state itself.
 */
type SubmitOutcome = "navigated" | "background";

interface SubmitDraftInput {
  goal?: MessagePayload["goal"];
  agentCreation?: {
    result: Promise<AgentSnapshotPayload>;
    retry: (input: CreateAgentRequestOptions) => Promise<AgentSnapshotPayload>;
  };
  serverId: string;
  draftKey: string;
  clearDraft: (lifecycle: "sent" | "abandoned") => void;
  draftId?: string;
  draftContextScopeKey: string | null;
  initialSetup?: WorkspaceDraftTabSetup;
  workspaceId: string;
  workspaceDirectory: string;
  text: string;
  attachments: ComposerAttachment[];
  provider: AgentProvider;
  composerState: NewWorkspaceComposerState;
  supportsForgeSearch: boolean;
  resolveClient: () => DaemonClient;
  isStillOnCreateScreen: () => boolean;
  /** The folder label of a thread started from a folder; absent sends none. */
  labels?: Record<string, string>;
}

type NewWorkspaceComposerState = NonNullable<
  ReturnType<typeof useAgentInputDraft>["composerState"]
>;

interface WorkspaceDraftSubmissionConfig {
  profileId?: string;
  cwd: string;
  provider: AgentProvider;
  modeId: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  featureValues: Record<string, unknown> | undefined;
  target: WorkspaceTabTarget;
}

interface WorkspaceCreationResult {
  workspace: ReturnType<typeof normalizeWorkspaceDescriptor>;
  agent?: AgentSnapshotPayload;
}

async function createMultiplicityWorkspace(input: {
  idempotencyKey: string;
  worktreeSlug: string;
  client: NonNullable<ReturnType<typeof useHostRuntimeClient>>;
  isolation: "local" | "worktree";
  /** Null starts a top-level thread: the Host files it without a project the owner chose. */
  project: HostProjectListItem | null;
  sourceDirectory: string;
  checkoutRequest: PickerCheckoutRequest | undefined;
  withInitialAgent: boolean;
  agent?: CreateWorkspaceRequestOptions["agent"];
  onEvent?: (snapshot: CreationSnapshot) => void;
  prompt: string;
  attachments: AgentAttachment[];
  mergeWorkspaces: (
    serverId: string,
    workspaces: ReturnType<typeof normalizeWorkspaceDescriptor>[],
  ) => void;
  serverId: string;
  createFailedMessage: string;
}): Promise<WorkspaceCreationResult> {
  const project = input.project;
  const projectId = project ? getHostProjectId(project, input.serverId) : null;
  const membership = project
    ? (project.membership ??
      (!projectId ? { key: project.viewKey, name: project.projectName } : null))
    : null;

  const isWorktree = input.isolation === "worktree";
  const firstAgentContext = buildFirstAgentContext({
    prompt: input.prompt,
    attachments: input.attachments,
  });
  const payload = await input.client.createWorkspace({
    ...(membership ? { projectMembership: membership } : {}),
    idempotencyKey: input.idempotencyKey,
    agent: input.agent,
    onEvent: input.onEvent,
    source: isWorktree
      ? {
          kind: "worktree",
          cwd: input.sourceDirectory,
          ...(projectId ? { projectId } : {}),
          worktreeSlug: input.worktreeSlug,
          ...input.checkoutRequest,
        }
      : {
          kind: "directory",
          path: input.sourceDirectory,
          ...(projectId ? { projectId } : {}),
        },
    ...(firstAgentContext ? { firstAgentContext } : {}),
  });
  if (payload.error || !payload.workspace) {
    throw new Error(payload.error ?? input.createFailedMessage);
  }
  const normalizedWorkspace = normalizeWorkspaceDescriptor(payload.workspace);
  const workspaceForInitialMerge = input.withInitialAgent
    ? { ...normalizedWorkspace, status: "running" as const, statusEnteredAt: new Date() }
    : normalizedWorkspace;
  input.mergeWorkspaces(input.serverId, [workspaceForInitialMerge]);
  return { workspace: normalizedWorkspace, agent: payload.agent };
}

interface CreateChatAgentInput {
  payload: MessagePayload;
  composerState: ReturnType<typeof useAgentInputDraft>["composerState"];
  forkDraftSetup?: PendingWorkspaceDraftSetup | null;
  ensureWorkspace: (input: {
    cwd: string;
    prompt: string;
    attachments: AgentAttachment[];
    withInitialAgent: boolean;
    agent?: CreateWorkspaceRequestOptions["agent"];
    onEvent?: (snapshot: CreationSnapshot) => void;
    fileByLabel?: boolean;
  }) => Promise<WorkspaceCreationResult>;
  /** How folder mode sends this thread; `today` outside it. */
  folderPlan: FolderStartRequest;
  navigateToThread: (workspaceId: string, agentId: string) => void;
  serverId: string;
  draftKey: string;
  clearDraft: (lifecycle: "sent" | "abandoned") => void;
  draftId?: string;
  draftContextScopeKey: string | null;
  supportsForgeSearch: boolean;
  resolveClient: () => DaemonClient;
  isStillOnCreateScreen: () => boolean;
  labels: {
    composerStateRequired: string;
    selectModel: string;
  };
}

/** A saved profile, or a manual configuration with its account chosen, can start a thread. */
function hasStartConfiguration<
  T extends { selectedProfileId?: unknown; selectedProvider?: unknown },
>(state: T | null | undefined): state is T {
  return Boolean(state?.selectedProfileId || state?.selectedProvider);
}

function buildWorkspaceDraftSetupFromComposer(input: {
  cwd: string;
  provider: AgentProvider;
  composerState: NewWorkspaceComposerState;
}): WorkspaceDraftTabSetup {
  return {
    provider: input.provider,
    cwd: input.cwd,
    profileId: input.composerState.selectedProfileId,
    modeId: input.composerState.selectedMode || null,
    model: input.composerState.effectiveModelId || null,
    thinkingOptionId: input.composerState.effectiveThinkingOptionId || null,
    featureValues: input.composerState.featureValues ?? {},
  };
}

function buildWorkspaceDraftSetupForCreatedWorkspace(input: {
  forkDraftSetup: PendingWorkspaceDraftSetup | null | undefined;
  workspaceDirectory: string;
  provider: AgentProvider;
  composerState: NewWorkspaceComposerState;
}): WorkspaceDraftTabSetup | undefined {
  if (!input.forkDraftSetup) {
    return undefined;
  }
  return buildWorkspaceDraftSetupFromComposer({
    cwd: remapDraftCwdToWorkspace({
      cwd: input.forkDraftSetup.setup.cwd,
      sourceDirectory: input.forkDraftSetup.sourceDirectory,
      workspaceDirectory: input.workspaceDirectory,
    }),
    provider: input.provider,
    composerState: input.composerState,
  });
}

function buildComposerInitialValues(input: {
  initialSetup?: WorkspaceDraftTabSetup | null;
}): CreateAgentInitialValues | undefined {
  if (input.initialSetup) {
    return {
      provider: input.initialSetup.provider,
      profileId: input.initialSetup.profileId,
      modeId: input.initialSetup.modeId,
      model: input.initialSetup.model,
      thinkingOptionId: input.initialSetup.thinkingOptionId,
    };
  }
  return undefined;
}

const pendingWorkspaceSubmissions = new Map<string, Promise<SubmitOutcome>>();
function runCreateChatAgent(input: CreateChatAgentInput): Promise<SubmitOutcome> {
  const key = JSON.stringify([input.serverId, input.draftId]);
  const pending = pendingWorkspaceSubmissions.get(key);
  if (pending) return pending;
  const submission = Promise.resolve().then(() => createWorkspaceChatAgent(input));
  pendingWorkspaceSubmissions.set(key, submission);
  void submission.finally(() => pendingWorkspaceSubmissions.delete(key)).catch(() => undefined);
  return submission;
}

async function transferNewWorkspaceFiles(
  attachments: ComposerAttachment[],
  serverId: string,
  destination: DaemonClient,
) {
  const result: ComposerAttachment[] = [];
  for (const attachment of attachments) {
    if (
      attachment.kind !== "file" ||
      !attachment.sourceServerId ||
      attachment.sourceServerId === serverId
    ) {
      result.push(attachment);
      continue;
    }
    const source = getHostRuntimeStore().getClient(attachment.sourceServerId);
    if (!source)
      throw new Error(
        `Reconnect to the original environment to transfer ${attachment.attachment.fileName}.`,
      );
    const transferred = await transferTaskAttachments({
      attachments: [attachment.attachment],
      source,
      destination,
    });
    const file = transferred?.[0];
    if (!file || file.type !== "uploaded_file")
      throw new Error("The uploaded file could not be transferred.");
    result.push({ ...attachment, attachment: file, sourceServerId: serverId });
  }
  return result;
}

function withFreshAttachedNodeOptions(
  agent: NonNullable<CreateWorkspaceRequestOptions["agent"]>,
  serverId: string,
  client: DaemonClient,
): NonNullable<CreateWorkspaceRequestOptions["agent"]> {
  return replaceDraftAttachedNodeOptions(agent, serverId, {
    supportsExecutionNodes: client.supportsExecutionNodes(),
    supportsLiveAttach: client.supportsExecutionNodesLiveAttach(),
  });
}

async function createWorkspaceChatAgent(input: CreateChatAgentInput): Promise<SubmitOutcome> {
  const { payload, composerState, ensureWorkspace, serverId, clearDraft } = input;
  const clearConsumedDraft = captureWorkspaceDraftCleanup(input);
  const { text, cwd } = payload;
  const attachments = await transferNewWorkspaceFiles(
    payload.attachments,
    serverId,
    input.resolveClient(),
  );
  if (!composerState) {
    throw new Error(input.labels.composerStateRequired);
  }
  const provider = composerState.selectedProvider;
  if (!provider) {
    throw new Error(input.labels.selectModel);
  }
  const attachmentSubmitFormat = resolveComposerAttachmentSubmitFormat({
    supportsForgeAttachments: input.supportsForgeSearch,
  });
  const { attachments: reviewAttachments } = splitComposerAttachmentsForSubmit(attachments, {
    format: attachmentSubmitFormat,
  });
  const workspaceNamingAttachments = getWorkspaceNamingAttachments(reviewAttachments);
  const wirePayload = splitComposerAttachmentsForSubmit(attachments, {
    format: attachmentSubmitFormat,
  });
  const images = await encodeImages(wirePayload.images);
  let navigated = false;
  let outcome: SubmitOutcome = "background";
  const todayAgent: NonNullable<CreateWorkspaceRequestOptions["agent"]> = {
    config: buildWorkspaceDraftAgentConfig({
      provider,
      ...(composerState.selectedProfileId ? { profileId: composerState.selectedProfileId } : {}),
      cwd,
      modeId: composerState.effectiveModeId || undefined,
      model: composerState.effectiveModelId || undefined,
      thinkingOptionId: composerState.effectiveThinkingOptionId || undefined,
      featureValues: composerState.featureValues,
      accountChosenByOwner: composerState.accountChosenByOwner,
    }),
    initialPrompt: text,
    initialGoal: payload.goal,
    clientMessageId: `${input.draftId}:initial-message`,
    images: images?.length ? images : undefined,
    attachments: wirePayload.attachments?.length ? wirePayload.attachments : undefined,
  };
  const { folderPlan } = input;
  // A worktree has its own workspace; in folder mode its first thread carries the label.
  const initialAgent =
    folderPlan.route === "create-workspace"
      ? labelledWorkspaceAgent(todayAgent, folderPlan.labels)
      : todayAgent;
  const execute = async (requestedAgent = initialAgent): Promise<AgentSnapshotPayload> => {
    const sendingClient = await guardDraftClientBeforeDispatch({
      serverId,
      profileId: requestedAgent.config?.profileId,
      queryClient: appQueryClient,
      resolveClient: input.resolveClient,
      disconnectedMessage: "Host disconnected",
    });
    const guardedAgent = withFreshAttachedNodeOptions(requestedAgent, serverId, sendingClient);
    if (folderPlan.route === "create-agent") {
      // Folder mode: a thread in the place's live workspace, filed by its label. The sheet opens it
      // once the agent is ready, since an agent creation reports no workspace phase.
      const created = await sendingClient.createAgent({
        ...folderThreadOptions(guardedAgent, folderPlan),
        onEvent: (snapshot) => {
          if (navigated || snapshot.phase !== "agent_ready") return;
          if (!snapshot.workspaceId || !snapshot.agentId) return;
          navigated = true;
          if (!input.isStillOnCreateScreen()) return;
          outcome = "navigated";
          input.navigateToThread(snapshot.workspaceId, snapshot.agentId);
        },
      });
      if (!navigated && created.workspaceId && input.isStillOnCreateScreen()) {
        navigated = true;
        outcome = "navigated";
        input.navigateToThread(created.workspaceId, created.id);
      }
      void rememberLaunchedProfile(
        appQueryClient,
        ...launchedProfile(
          created,
          requestedAgent.config?.profileId,
          requestedAgent.config?.provider,
        ),
      );
      clearAttachedNodes(serverId);
      return created;
    }
    const { agent } = await ensureWorkspace({
      cwd,
      prompt: text,
      attachments: workspaceNamingAttachments,
      withInitialAgent: true,
      fileByLabel: fileByLabel(folderPlan),
      agent: guardedAgent,
      onEvent: (snapshot) => {
        if (!snapshot.workspace || navigated) return;
        navigated = true;
        if (!input.isStillOnCreateScreen()) return;
        const workspace = normalizeWorkspaceDescriptor(snapshot.workspace);
        getHostRuntimeStore().acceptWorkspaceSnapshots(serverId, [
          { ...workspace, status: "running" },
        ]);
        const initialSetup = buildWorkspaceDraftSetupForCreatedWorkspace({
          forkDraftSetup: input.forkDraftSetup,
          workspaceDirectory: workspace.workspaceDirectory,
          provider,
          composerState,
        });
        outcome = submitWorkspaceDraft({
          draftKey: input.draftKey,
          draftContextScopeKey: input.draftContextScopeKey,
          resolveClient: input.resolveClient,
          isStillOnCreateScreen: input.isStillOnCreateScreen,
          serverId,
          clearDraft,
          draftId: input.draftId,
          initialSetup,
          workspaceId: workspace.id,
          workspaceDirectory: workspace.workspaceDirectory,
          goal: payload.goal,
          text,
          attachments,
          provider,
          composerState,
          supportsForgeSearch: input.supportsForgeSearch,
          agentCreation,
        });
      },
    });
    if (!agent) throw new Error("Workspace creation returned no agent");
    // What the daemon created, which routing may have put on another account or profile.
    void rememberLaunchedProfile(
      appQueryClient,
      ...launchedProfile(agent, requestedAgent.config?.profileId, requestedAgent.config?.provider),
    );
    clearAttachedNodes(serverId);
    return agent;
  };
  const agentCreation = {
    result: Promise.resolve().then(() => execute()),
    retry: (request: CreateAgentRequestOptions) =>
      execute({
        ...initialAgent,
        config: retryAgentConfig(initialAgent.config, request.config!, cwd),
        initialPrompt: request.initialPrompt ?? "",
        initialGoal: request.initialGoal,
        clientMessageId: initialAgent.clientMessageId,
        images: request.images,
        attachments: request.attachments,
      }),
  };
  try {
    await agentCreation.result;
  } catch (error) {
    // The thread was opened before its prompt failed: that draft was sent, so it goes.
    if (navigated && folderPlan.route === "create-agent") clearConsumedDraft();
    throw error;
  }
  // In folder mode no draft tab takes the draft over, so it is cleared here either way.
  if (outcome === "background" || folderPlan.route === "create-agent") clearConsumedDraft();
  return outcome;
}

function buildComposerConfig(input: {
  serverId: string;
  workspaceDirectory: string | null;
  sourceDirectory: string | null;
  initialSetup?: WorkspaceDraftTabSetup | null;
}): Parameters<typeof useAgentInputDraft>[0]["composer"] {
  const { serverId, workspaceDirectory, sourceDirectory, initialSetup } = input;
  const workingDir = workspaceDirectory || sourceDirectory || undefined;
  return {
    initialServerId: serverId || null,
    initialValues: buildComposerInitialValues({ initialSetup }),
    initialFeatureValues: initialSetup?.featureValues,
    isVisible: true,
    lockedWorkingDir: workingDir,
  };
}

function usePendingWorkspaceDraftSetup(
  draftId: string | undefined,
): PendingWorkspaceDraftSetup | null {
  const normalizedDraftId = draftId?.trim() ?? "";
  return useWorkspaceDraftSubmissionStore((state) => {
    if (!normalizedDraftId) {
      return null;
    }
    return state.setupByDraftId[normalizedDraftId] ?? null;
  });
}

function resolveWorkspaceDraftSubmissionConfig(input: {
  draftId: string;
  workspaceDirectory: string;
  provider: AgentProvider;
  composerState: NewWorkspaceComposerState;
  initialSetup?: WorkspaceDraftTabSetup;
}): WorkspaceDraftSubmissionConfig {
  const { draftId, workspaceDirectory, provider, composerState, initialSetup } = input;
  if (initialSetup) {
    return {
      cwd: initialSetup.cwd,
      provider: initialSetup.provider,
      profileId: initialSetup.profileId,
      modeId: initialSetup.modeId,
      model: initialSetup.model,
      thinkingOptionId: initialSetup.thinkingOptionId,
      featureValues: initialSetup.featureValues,
      target: { kind: "draft", draftId, setup: initialSetup },
    };
  }
  return {
    cwd: workspaceDirectory,
    provider,
    profileId: composerState.selectedProfileId,
    modeId: composerState.selectedMode || null,
    model: composerState.effectiveModelId || null,
    thinkingOptionId: composerState.effectiveThinkingOptionId || null,
    featureValues: composerState.featureValues,
    target: { kind: "draft", draftId },
  };
}

function submitWorkspaceDraft(input: SubmitDraftInput): SubmitOutcome {
  const {
    serverId,
    clearDraft,
    draftId: draftIdInput,
    workspaceId,
    workspaceDirectory,
    text,
    attachments,
    provider,
    composerState,
    initialSetup,
  } = input;
  const draftId = draftIdInput?.trim() || generateDraftId();
  const clientMessageId = `${draftId}:initial-message`;
  const timestamp = Date.now();
  const wirePayload = splitComposerAttachmentsForSubmit(attachments, {
    format: resolveComposerAttachmentSubmitFormat({
      supportsForgeAttachments: input.supportsForgeSearch,
    }),
  });
  const submission = resolveWorkspaceDraftSubmissionConfig({
    draftId,
    workspaceDirectory,
    provider,
    composerState,
    initialSetup,
  });
  const started = useCreateFlowStore.getState().trySetPending({
    serverId,
    draftId,
    workspaceId,
    agentId: null,
    clientMessageId,
    text: text.trim(),
    goal: input.goal,
    timestamp,
    ...(wirePayload.images.length > 0 ? { images: wirePayload.images } : {}),
    ...(wirePayload.attachments.length > 0 ? { attachments: wirePayload.attachments } : {}),
  });
  if (!started) return "navigated";
  useWorkspaceDraftSubmissionStore.getState().setPending({
    serverId,
    workspaceId,
    draftId,
    text: text.trim(),
    goal: input.goal,
    attachments,
    cwd: submission.cwd,
    provider: submission.provider,
    profileId: submission.profileId,
    clientMessageId,
    timestamp,
    ...(submission.modeId ? { modeId: submission.modeId } : {}),
    ...(submission.model ? { model: submission.model } : {}),
    ...(submission.thinkingOptionId ? { thinkingOptionId: submission.thinkingOptionId } : {}),
    ...(submission.featureValues ? { featureValues: submission.featureValues } : {}),
    allowEmptyText: true,
    agentCreation: input.agentCreation,
    ...(input.labels ? { labels: input.labels } : {}),
  });
  clearDraft("sent");
  navigateToWorkspace({
    serverId,
    workspaceId,
    target: submission.target,
  });
  return "navigated";
}

function useNewWorkspaceHostSelector(input: {
  initialServerId: string;
  allServerIds: string[];
  projects: HostProjectListItem[];
  lastActiveProject: HostProjectListItem | null;
  hostConnectionStatusByServerId: ReadonlyMap<string, HostRuntimeConnectionStatus>;
  workspaceMultiplicityByServerId: ReadonlyMap<string, boolean>;
}) {
  const { settings } = useAppSettings();
  const preferredServerId =
    settings.workspaceDefaults.environment ??
    installationDefaultServerId(readExecutionInstallation());
  const routeServerId = input.initialServerId.trim();
  const defaultServerId = useMemo(
    () =>
      resolveNewWorkspaceInitialServerId({
        defaultExecutionServerId: preferredServerId,
        allServerIds: input.allServerIds,
        routeServerId: input.initialServerId,
        lastActiveProject: input.lastActiveProject,
        projects: input.projects,
        hostConnectionStatusByServerId: input.hostConnectionStatusByServerId,
        workspaceMultiplicityByServerId: input.workspaceMultiplicityByServerId,
      }),
    [
      preferredServerId,
      input.allServerIds,
      input.hostConnectionStatusByServerId,
      input.initialServerId,
      input.lastActiveProject,
      input.projects,
      input.workspaceMultiplicityByServerId,
    ],
  );
  const [automaticSelection, setAutomaticSelection] = useState(() => ({
    routeServerId,
    serverId: defaultServerId,
  }));
  const [manualSelection, setManualSelection] = useState<{
    routeServerId: string;
    serverId: string;
  } | null>(null);
  const [hostPickerOpen, setHostPickerOpen] = useState(false);

  useEffect(() => {
    setAutomaticSelection((current) => {
      const nextServerId =
        current.routeServerId === routeServerId
          ? resolveNewWorkspaceAutomaticServerId({
              defaultExecutionServerId: preferredServerId,
              allServerIds: input.allServerIds,
              routeServerId: input.initialServerId,
              lastActiveProject: input.lastActiveProject,
              projects: input.projects,
              hostConnectionStatusByServerId: input.hostConnectionStatusByServerId,
              workspaceMultiplicityByServerId: input.workspaceMultiplicityByServerId,
              currentServerId: current.serverId,
              nextServerId: defaultServerId,
            })
          : defaultServerId;

      if (current.routeServerId === routeServerId && current.serverId === nextServerId) {
        return current;
      }

      return { routeServerId, serverId: nextServerId };
    });
  }, [
    preferredServerId,
    defaultServerId,
    input.allServerIds,
    input.hostConnectionStatusByServerId,
    input.initialServerId,
    input.lastActiveProject,
    input.projects,
    input.workspaceMultiplicityByServerId,
    routeServerId,
  ]);

  const automaticServerId =
    automaticSelection.routeServerId === routeServerId &&
    input.allServerIds.includes(automaticSelection.serverId)
      ? automaticSelection.serverId
      : defaultServerId;
  const selectedServerId =
    manualSelection?.routeServerId === routeServerId &&
    input.allServerIds.includes(manualSelection.serverId)
      ? manualSelection.serverId
      : automaticServerId;

  const handleSelectHost = useCallback(
    (id: string) => {
      setManualSelection({ routeServerId, serverId: id });
      setHostPickerOpen(false);
    },
    [routeServerId],
  );

  const handleHostPickerOpenChange = useCallback((open: boolean) => {
    setHostPickerOpen(open);
  }, []);

  const openHostPicker = useCallback(() => {
    setHostPickerOpen(true);
  }, []);

  return {
    selectedServerId,
    hostPickerOpen,
    handleSelectHost,
    handleHostPickerOpenChange,
    openHostPicker,
  };
}

interface NewWorkspaceInitialContextState {
  allHosts: HostProfile[];
  selectedServerId: string;
  hostPickerOpen: boolean;
  handleSelectHost: (id: string) => void;
  handleHostPickerOpenChange: (open: boolean) => void;
  openHostPicker: () => void;
  projects: HostProjectListItem[];
  routeProject: HostProjectListItem | null;
  routeProjectContextViewKey: string | null;
  lastActiveProject: HostProjectListItem | null;
}

function useNewWorkspaceInitialContext({
  serverId,
  sourceDirectory: sourceDirectoryProp,
  projectId,
  projectViewKey,
  displayName: displayNameProp,
}: NewWorkspaceScreenProps): NewWorkspaceInitialContextState {
  const allHosts = useHosts();
  const allServerIds = useMemo(() => allHosts.map((h) => h.serverId), [allHosts]);
  const projects = useHostProjects(allServerIds);
  const routeDisplayName = displayNameProp?.trim() ?? "";
  const routePlacement = useMemo(
    () =>
      hostProjectFromRoute({
        serverId,
        projectId,
        displayName: routeDisplayName,
        sourceDirectory: sourceDirectoryProp,
      }),
    [projectId, routeDisplayName, serverId, sourceDirectoryProp],
  );
  const routeProject = useMemo(
    () =>
      resolveRoutedHostProject({
        projectViewKey,
        placement: routePlacement,
        projects,
        serverId,
      }),
    [projectViewKey, projects, routePlacement, serverId],
  );
  const lastWorkspaceSelection = useLastWorkspaceSelection();
  const lastWorkspaceServerId = useMemo(
    () =>
      lastWorkspaceSelection && allServerIds.includes(lastWorkspaceSelection.serverId)
        ? lastWorkspaceSelection.serverId
        : null,
    [allServerIds, lastWorkspaceSelection],
  );
  const lastWorkspaceId = lastWorkspaceServerId ? lastWorkspaceSelection!.workspaceId : null;
  const lastWorkspace = useWorkspace(lastWorkspaceServerId, lastWorkspaceId);
  const lastActiveProject = useMemo(
    () =>
      lastWorkspaceServerId
        ? hostProjectFromWorkspace({ serverId: lastWorkspaceServerId, workspace: lastWorkspace })
        : null,
    [lastWorkspace, lastWorkspaceServerId],
  );
  const hostConnectionStatusByServerId = useHostRuntimeConnectionStatuses(allServerIds);
  const workspaceMultiplicityByServerId = useHostFeatureMap(allServerIds, "workspaceMultiplicity");
  const {
    selectedServerId,
    hostPickerOpen,
    handleSelectHost,
    handleHostPickerOpenChange,
    openHostPicker,
  } = useNewWorkspaceHostSelector({
    initialServerId: serverId,
    allServerIds,
    projects,
    lastActiveProject,
    hostConnectionStatusByServerId,
    workspaceMultiplicityByServerId,
  });

  return {
    allHosts,
    selectedServerId,
    hostPickerOpen,
    handleSelectHost,
    handleHostPickerOpenChange,
    openHostPicker,
    projects,
    routeProject,
    routeProjectContextViewKey: projectViewKey?.trim() || routePlacement?.viewKey || null,
    lastActiveProject,
  };
}

type RefPickerRenderOption = NonNullable<ComboboxProps["renderOption"]>;

interface FormPickerControl {
  anchorRef: RefObject<View | null>;
  open: () => void;
  openState: boolean;
  onOpenChange: (open: boolean) => void;
}

type SheetChoiceControl = FormPickerControl & {
  options: ComboboxOptionType[];
  selectedOptionId: string;
  triggerLabel: string;
  onSelect: (id: string) => void;
};

interface SheetChoiceWords {
  title: string;
  tooltip: string;
  search: string;
  empty: string;
}
const FOLDER_CHOICE_WORDS: SheetChoiceWords = {
  title: START_FOLDER_TITLE,
  tooltip: START_FOLDER_TOOLTIP,
  search: START_FOLDER_SEARCH,
  empty: START_FOLDER_EMPTY,
};
const DIRECTORY_CHOICE_WORDS: SheetChoiceWords = {
  title: START_DIRECTORY_TITLE,
  tooltip: START_DIRECTORY_TOOLTIP,
  search: START_DIRECTORY_SEARCH,
  empty: START_DIRECTORY_EMPTY,
};

/** The folder or directory choice: the project choice's trigger and list, under its own name. */
function SheetChoiceControlView({
  control,
  words,
  testID,
  heading,
  isCompact,
  disabled,
  badgePressableStyle,
  iconColor,
  iconSize,
  onBrowse,
}: {
  control: SheetChoiceControl;
  iconColor: string;
  iconSize: number;
  words: SheetChoiceWords;
  testID: string;
  heading: string | undefined;
  isCompact: boolean;
  disabled: boolean;
  badgePressableStyle: React.ComponentProps<typeof Pressable>["style"];
  /** Offers a directory that is not listed. */
  onBrowse?: () => void;
}) {
  const footer = useMemo(
    () =>
      onBrowse ? (
        <ComboboxItem
          testID="new-thread-directory-browse"
          label={START_DIRECTORY_BROWSE}
          onPress={onBrowse}
          leadingSlot={addProjectIcon}
        />
      ) : undefined,
    [onBrowse],
  );
  return (
    <View style={isCompact ? undefined : styles.desktopControl}>
      <ProjectPickerTrigger
        testID={testID}
        accessibilityLabel={words.title}
        pickerAnchorRef={control.anchorRef}
        onPress={control.open}
        disabled={disabled}
        badgePressableStyle={heading ? styles.compactProjectTrigger : badgePressableStyle}
        heading={heading}
        label={control.triggerLabel}
        tooltipLabel={words.tooltip}
        projectViewKey={null}
        iconDataUri={null}
        iconColor={iconColor}
        iconSize={iconSize}
      />
      <Combobox
        options={control.options}
        value={control.selectedOptionId}
        onSelect={control.onSelect}
        searchable
        searchPlaceholder={words.search}
        title={words.title}
        open={control.openState}
        onOpenChange={control.onOpenChange}
        desktopPlacement="bottom-start"
        desktopMinWidth={360}
        anchorRef={control.anchorRef}
        emptyText={words.empty}
        footer={footer}
      />
    </View>
  );
}

/**
 * The folder and directory controls as the form lays them out. On a compact layout the first
 * control carries the screen title in the header; the directory joins the rows below when a folder
 * leads. Both are null while the project choice stands.
 */
function sheetPlaceElements(input: {
  place: NewWorkspaceFormStackInput["place"];
  title: string;
  isCompact: boolean;
  disabled: boolean;
  badgePressableStyle: React.ComponentProps<typeof Pressable>["style"];
  iconColor: string;
  iconSize: number;
}): { heading: ReactElement | null; row: ReactElement | null } {
  const { place, title, isCompact, ...shared } = input;
  if (place === null) return { heading: null, row: null };
  const compactTitle = isCompact ? title : undefined;
  const directory = (
    <SheetChoiceControlView
      {...shared}
      isCompact={isCompact}
      control={place.directory}
      words={DIRECTORY_CHOICE_WORDS}
      testID="new-thread-directory-trigger"
      heading={place.folder ? undefined : compactTitle}
      onBrowse={place.directory.onBrowse}
    />
  );
  if (!place.folder) return { heading: directory, row: null };
  const folder = (
    <SheetChoiceControlView
      {...shared}
      isCompact={isCompact}
      control={place.folder}
      words={FOLDER_CHOICE_WORDS}
      testID="new-thread-folder-trigger"
      heading={compactTitle}
    />
  );
  return { heading: folder, row: directory };
}

/**
 * The folder and directory controls for the form, or null while the project choice stands. A
 * directory that is not listed is asked for in the directory sheet.
 */
function useSheetPlaceControls(input: {
  choice: SheetPlaceChoice | null;
  browse: (client: DaemonClient, title: string) => Promise<string | null>;
  resolveClient: () => DaemonClient;
  onDirectoryChange: (currentOptionId: string, nextOptionId: string) => void;
}): NewWorkspaceFormStackInput["place"] {
  const { choice, browse, resolveClient, onDirectoryChange } = input;
  const toast = useToast();
  const folderAnchorRef = useRef<View>(null);
  const directoryAnchorRef = useRef<View>(null);
  return useMemo(() => {
    if (choice === null) return null;
    const { directory } = choice;
    return {
      folder: choice.folder ? { ...choice.folder, anchorRef: folderAnchorRef } : null,
      directory: {
        ...directory,
        anchorRef: directoryAnchorRef,
        onSelect: (id: string) => {
          onDirectoryChange(directory.selectedOptionId, id);
          directory.onSelect(id);
        },
        onBrowse: () => {
          directory.onOpenChange(false);
          void (async () => {
            try {
              const picked = await browse(resolveClient(), START_DIRECTORY_BROWSE);
              if (picked) directory.pick(picked);
            } catch (error) {
              toast.error(toErrorMessage(error));
            }
          })();
        },
      },
    };
  }, [browse, choice, onDirectoryChange, resolveClient, toast]);
}

interface NewWorkspaceFormStackInput {
  isCompact: boolean;
  isPending: boolean;
  title: string;
  project: FormPickerControl & {
    options: ComboboxOptionType[];
    triggerLabel: string;
    selectedProject: HostProjectListItem | null;
    iconDataByProjectViewKey: Map<string, string | null>;
    selectedOptionId: string;
    onSelect: (id: string) => void;
    onAddProject: () => void;
    renderOption: RefPickerRenderOption;
  };
  /** Stands where the project choice does when folders stand in for projects; null keeps it. */
  place: {
    /** Null when the folder sidebar is not drawn, so there is no folder to choose. */
    folder: SheetChoiceControl | null;
    directory: SheetChoiceControl & { onBrowse: () => void };
  } | null;
  host: FormPickerControl & {
    allHosts: HostProfile[];
    selectedServerId: string;
    onSelect: (id: string) => void;
  };
  isolation: FormPickerControl & {
    effectiveIsolation: "local" | "worktree";
    options: ComboboxOptionType[];
    onSelect: (id: string) => void;
    renderOption: RefPickerRenderOption;
    canCreateWorktree: boolean;
  };
  base: FormPickerControl & {
    selectedSourceDirectory: string | null;
    selectedItem: PickerItem | null;
    triggerLabel: string;
    options: ComboboxOptionType[];
    selectedOptionId: string;
    onSelect: (id: string) => void;
    setSearchQuery: (query: string) => void;
    emptyText: string;
    renderOption: RefPickerRenderOption;
    showRefPicker: boolean;
  };
  launch: {
    serverId: string;
    target: LaunchTarget;
    onChange: (target: LaunchTarget) => void;
    profiles: readonly TerminalProfile[];
    disabled: boolean;
  };
}

function useNewWorkspaceFormStack(input: NewWorkspaceFormStackInput) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const { isCompact, isPending, title, project, place, isolation, base, launch } = input;

  const isolationTriggerLabel = isolationLabel(t, isolation.effectiveIsolation);
  const addProjectAction = useMemo(
    () => <AddProjectPickerAction onPress={project.onAddProject} />,
    [project.onAddProject],
  );

  const badgePressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.badge,
      !pressed && !isPending && styles.badgeHovered,
      pressed && !isPending && styles.badgePressed,
      isPending && styles.badgeDisabled,
    ],
    [isPending],
  );

  const desktopControlStyle = isCompact ? undefined : styles.desktopControl;

  const projectControl = (
    <View style={desktopControlStyle}>
      <ProjectPickerTrigger
        pickerAnchorRef={project.anchorRef}
        onPress={project.open}
        disabled={isPending}
        badgePressableStyle={isCompact ? styles.compactProjectTrigger : badgePressableStyle}
        heading={isCompact ? title : undefined}
        label={project.triggerLabel}
        tooltipLabel={t("newWorkspace.tooltips.project")}
        projectViewKey={project.selectedProject?.viewKey ?? null}
        iconDataUri={
          project.selectedProject
            ? (project.iconDataByProjectViewKey.get(project.selectedProject.viewKey) ?? null)
            : null
        }
        iconColor={theme.colors.foregroundMuted}
        iconSize={theme.iconSize.sm}
      />
      <Combobox
        options={project.options}
        value={project.selectedOptionId}
        onSelect={project.onSelect}
        searchable
        searchPlaceholder="Search projects"
        title="Project"
        open={project.openState}
        onOpenChange={project.onOpenChange}
        desktopPlacement="bottom-start"
        desktopMinWidth={360}
        anchorRef={project.anchorRef}
        emptyText="No projects available."
        renderOption={project.renderOption}
        footer={addProjectAction}
      />
    </View>
  );

  const placeControls = sheetPlaceElements({
    place,
    title,
    isCompact,
    disabled: isPending,
    badgePressableStyle,
    iconColor: theme.colors.foregroundMuted,
    iconSize: theme.iconSize.sm,
  });
  const headingControl = placeControls.heading ?? projectControl;
  const directoryRow = placeControls.row;

  const isolationControl = isolation.canCreateWorktree ? (
    <View style={desktopControlStyle}>
      <IsolationPickerTrigger
        pickerAnchorRef={isolation.anchorRef}
        onPress={isolation.open}
        disabled={isPending}
        badgePressableStyle={badgePressableStyle}
        isolation={isolation.effectiveIsolation}
        label={isolationTriggerLabel}
        tooltipLabel={t("newWorkspace.tooltips.isolation")}
        iconColor={theme.colors.foregroundMuted}
        iconSize={theme.iconSize.sm}
      />
      <Combobox
        options={isolation.options}
        value={isolation.effectiveIsolation}
        onSelect={isolation.onSelect}
        title={t("newWorkspace.isolation.label")}
        open={isolation.openState}
        onOpenChange={isolation.onOpenChange}
        desktopPlacement="bottom-start"
        anchorRef={isolation.anchorRef}
        renderOption={isolation.renderOption}
      />
    </View>
  ) : null;

  const baseControl = base.showRefPicker ? (
    <View style={desktopControlStyle}>
      <RefPickerTrigger
        pickerAnchorRef={base.anchorRef}
        onPress={base.open}
        disabled={isPending || !base.selectedSourceDirectory}
        badgePressableStyle={badgePressableStyle}
        selectedItem={base.selectedItem}
        triggerLabel={base.triggerLabel}
        accessibilityLabel={t("newWorkspace.refPicker.startingRef")}
        tooltipLabel={t("newWorkspace.tooltips.startingRef")}
        iconColor={theme.colors.foregroundMuted}
        iconSize={theme.iconSize.sm}
      />
      <Combobox
        options={base.options}
        value={base.selectedOptionId}
        onSelect={base.onSelect}
        searchable
        searchPlaceholder={t("newWorkspace.refPicker.searchPlaceholder")}
        title={t("newWorkspace.refPicker.title")}
        open={base.openState}
        onOpenChange={base.onOpenChange}
        onSearchQueryChange={base.setSearchQuery}
        desktopPlacement="bottom-start"
        anchorRef={base.anchorRef}
        emptyText={base.emptyText}
        renderOption={base.renderOption}
      />
    </View>
  ) : null;

  const launchControl = (
    <LaunchControl
      variant="badge"
      serverId={launch.serverId}
      target={launch.target}
      onChange={launch.onChange}
      profiles={launch.profiles}
      disabled={launch.disabled}
    />
  );

  const fields = isCompact ? (
    <View testID="new-workspace-ref-picker-row" style={styles.formStack} pointerEvents="box-none">
      {directoryRow ? <FormRow>{directoryRow}</FormRow> : null}
      {isolationControl ? <FormRow>{isolationControl}</FormRow> : null}
      {baseControl ? <FormRow>{baseControl}</FormRow> : null}
      <FormRow>{launchControl}</FormRow>
    </View>
  ) : (
    <View
      testID="new-workspace-ref-picker-row"
      style={styles.formStackDesktop}
      pointerEvents="box-none"
    >
      {headingControl}
      {directoryRow}
      {isolationControl}
      {baseControl}
      <View style={styles.launchSpacer} pointerEvents="none" />
      {launchControl}
    </View>
  );
  return { fields, projectControl: headingControl };
}

/** In folder mode, a sheet with no directory, or one whose folder mode is gone, sends nothing. */
function assertFolderPlanSendable(plan: FolderStartRequest): void {
  if (plan.route === "needs-directory") throw new Error(START_NEEDS_DIRECTORY);
  if (plan.route === "folder-mode-lost") throw new Error(START_FOLDER_MODE_LOST);
  if (plan.route === "folders-saving") throw new Error(START_FOLDERS_SAVING);
}

export function NewWorkspaceScreen({
  serverId,
  sourceDirectory: sourceDirectoryProp,
  projectId,
  projectViewKey,
  folderId,
  displayName: displayNameProp,
  draftId,
}: NewWorkspaceScreenProps) {
  const { theme } = useUnistyles();
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const toast = useToast();
  const composerEditing = useNewWorkspaceComposerEditing();
  const { leaveFullscreen } = composerEditing;
  const mergeWorkspaces = useCallback(
    (targetServerId: string, workspaces: Iterable<WorkspaceDescriptor>) => {
      getHostRuntimeStore().acceptWorkspaceSnapshots(targetServerId, Array.from(workspaces));
    },
    [],
  );
  const {
    allHosts,
    selectedServerId,
    hostPickerOpen,
    handleSelectHost,
    handleHostPickerOpenChange,
    openHostPicker,
    projects,
    routeProject,
    routeProjectContextViewKey,
    lastActiveProject,
  } = useNewWorkspaceInitialContext({
    serverId,
    sourceDirectory: sourceDirectoryProp,
    projectId,
    projectViewKey,
    displayName: displayNameProp,
  });
  // COMPAT(workspaceMultiplicity): added in v0.1.97, drop the gate when floor >= v0.1.97
  const supportsWorkspaceMultiplicity = useHostFeature(selectedServerId, "workspaceMultiplicity");
  const supportsForgeSearch = useHostFeature(selectedServerId, "forgeSearch");
  const [creationIdentity] = useState(() => ({
    draftId: draftId ?? generateDraftId(),
    worktreeSlug: createNameId(),
  }));
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [creationResult, setCreationResult] = useState<
    WorkspaceCreationResult | { workspace: null }
  >({ workspace: null });
  const [pendingAction, setPendingAction] = useState<"chat" | "empty" | "terminal" | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const openAddProjectPicker = useOpenAddProject();
  const [isolationPickerOpen, setIsolationPickerOpen] = useState(false);
  const [pickerSearchQuery, setPickerSearchQuery] = useState("");
  const [debouncedPickerSearchQuery, setDebouncedPickerSearchQuery] = useState("");
  const pickerAnchorRef = useRef<View>(null);
  const projectPickerAnchorRef = useRef<View>(null);
  const isolationPickerAnchorRef = useRef<View>(null);
  const hostPickerAnchorRef = useRef<View | null>(null);
  const isDraftHandoffActive = useIsNewWorkspaceDraftHandoffActive({ draftId, selectedServerId });
  const isStillOnCreateScreen = useNewWorkspaceScreenPresence();

  // Launch target: what the composer submits to (chat agent, or a terminal
  // profile). Mirrors useWorkspaceIsolation's pattern below: the derived
  // value reads live from preferences until the user manually picks
  // something in this screen, so the async preferences load doesn't race a
  // frozen useState initializer.
  const { preferences: formPreferences, updatePreferences: updateFormPreferences } =
    useFormPreferences();
  const { config: daemonConfig } = useDaemonConfig(selectedServerId);
  const terminalProfiles: readonly TerminalProfile[] = useMemo(
    () => resolveTerminalProfiles(daemonConfig?.terminalProfiles),
    [daemonConfig?.terminalProfiles],
  );
  // Manual selection wins once the user picks something; until then the target
  // reads live from preferences so the async load can't race a frozen
  // initializer. Both go through `resolveLaunchTarget`, so a profile deleted
  // daemon-side falls back to chat rather than leaving a dead selection.
  const [manualLaunchTarget, setManualLaunchTarget] = useState<LaunchTarget | null>(null);
  const launchTarget = useMemo(
    () => resolveLaunchTarget(manualLaunchTarget ?? formPreferences.launchTarget, terminalProfiles),
    [manualLaunchTarget, formPreferences.launchTarget, terminalProfiles],
  );
  const [terminalPromptText, setTerminalPromptText] = useState("");
  const {
    isTerminalLaunch,
    selectedTerminalProfile,
    terminalTakesPrompt,
    terminalComposerValue,
    terminalPlaceholder,
    terminalSubmitLabel,
    launchFocusKey,
  } = useTerminalComposerState({ launchTarget, terminalProfiles, terminalPromptText });
  const terminalTextSource = useMemo(
    () => ({
      getSnapshot: () => terminalComposerValue,
      subscribe: (_listener: () => void) => () => {},
    }),
    [terminalComposerValue],
  );
  const terminalTextReplacement = useMemo(
    () => ({ kind: "replace" as const, key: launchFocusKey, text: terminalComposerValue }),
    [launchFocusKey, terminalComposerValue],
  );

  useEffect(() => {
    const trimmed = pickerSearchQuery.trim();
    const timer = setTimeout(() => setDebouncedPickerSearchQuery(trimmed), 180);
    return () => clearTimeout(timer);
  }, [pickerSearchQuery]);

  const { workspace } = creationResult;
  const client = useHostRuntimeClient(selectedServerId);
  const isConnected = useHostRuntimeIsConnected(selectedServerId);
  const lastManualProjectViewKey = useNewWorkspaceProjectStore((state) => state.lastManualViewKey);
  const rememberManualProject = useNewWorkspaceProjectStore((state) => state.rememberManualProject);
  const projectScreensShown = useProjectScreensShown();
  const {
    selectedProject: pickedProject,
    selectedSourceDirectory: pickedSourceDirectory,
    projectPickerOptions,
    projectByOptionId,
    selectedProjectOptionId,
    projectTriggerLabel,
    handleSelectProjectOption: selectProjectOption,
  } = useNewWorkspaceProjectPicker({
    selectedServerId,
    projects,
    routeProject,
    routeProjectContextViewKey,
    lastActiveProject,
    lastManualProjectViewKey,
    onManualProjectSelected: rememberManualProject,
    allowAllProjects: supportsWorkspaceMultiplicity,
  });
  // Folder mode: a thread opened from a tree folder starts in the folder's place unless the owner
  // picks another here. Without the project screens the sheet asks for a folder and a directory,
  // and the project is whichever is rooted in that directory.
  const {
    folderStart,
    folderModeLost,
    folderPlace,
    placeStart,
    sidebarSaving,
    title: screenTitle,
    notePickedProject,
    sheetFolderId,
    selectedProject,
    selectedSourceDirectory,
    place: sheetPlaceChoice,
  } = useSheetStart({
    projectScreensShown,
    routeFolderId: folderId,
    routeServerId: serverId,
    routeProject,
    routeDirectory: sourceDirectoryProp,
    serverId: selectedServerId,
    pickedProject,
    pickedSourceDirectory,
    projects,
    defaultTitle: t("newWorkspace.title"),
  });
  // Each failed thread attempt from this sheet sends the next one under a new key.
  const folderAttempt = useRef(0);
  const projectIconTargets = useMemo(
    () => buildNewWorkspaceProjectIconTargets(projects, selectedServerId),
    [projects, selectedServerId],
  );

  const projectIconDataByProjectViewKey = useProjectIcons({
    projects: projectIconTargets,
  });
  const draftKey = buildNewWorkspaceDraftKey(draftId);
  const forkDraftSetup = usePendingWorkspaceDraftSetup(draftId);
  const draftContextScopeKey = useDraftWorkspaceAttachmentScopeKey(draftId);
  const visibleDraftContextScopeKeys = useMemo(
    () => resolveVisibleDraftContextScopeKeys({ isDraftHandoffActive, draftContextScopeKey }),
    [draftContextScopeKey, isDraftHandoffActive],
  );
  const chatDraft = useAgentInputDraft({
    draftKey,
    composer: buildComposerConfig({
      serverId: selectedServerId,
      workspaceDirectory: workspace?.workspaceDirectory ?? null,
      sourceDirectory: selectedSourceDirectory,
      initialSetup: forkDraftSetup?.setup,
    }),
  });
  const composerState = chatDraft.composerState;
  const [pickerSelection, dispatchPickerSelection] = useReducer(
    reducePickerSelection,
    initialPickerSelectionState,
  );
  const selectedItem = pickerSelection.selectedItem;

  const handleForgeChangeRequestDetected = useCallback(() => {
    dispatchPickerSelection({ type: "pr-detected" });
  }, []);

  const handleForgeChangeRequestAutoAttach = useCallback((item: ForgeSearchItem) => {
    dispatchPickerSelection({
      type: "pr-added",
      item: { kind: "github-pr", item },
    });
  }, []);

  const withConnectedClient = useCallback(() => {
    const connectedClient = getHostRuntimeStore().getClient(selectedServerId);
    if (!connectedClient?.isConnected) {
      throw new Error(t("newWorkspace.errors.hostDisconnected"));
    }
    return connectedClient;
  }, [selectedServerId, t]);

  const clientReady = isConnected && Boolean(client);
  const hasSelectedSourceDirectory = selectedSourceDirectory !== null;
  const pickerQueryEnabled = pickerOpen && clientReady && hasSelectedSourceDirectory;

  const { status: checkoutStatus } = useCheckoutStatusQuery({
    serverId: selectedServerId,
    cwd: selectedSourceDirectory ?? "",
  });

  const worktreeSupport = selectedProject
    ? getWorktreeSupportForHostProject({ project: selectedProject, serverId: selectedServerId })
    : "unsupported";
  const isPending = isNewWorkspacePending({ pendingAction, isDraftHandoffActive });
  const { effectiveIsolation, setIsolation, canCreateWorktree, showRefPicker } =
    useWorkspaceIsolation({
      supportsMultiplicity: supportsWorkspaceMultiplicity,
      worktreeSupport,
    });

  const branchSuggestionsQuery = useQuery({
    queryKey: [
      "branch-suggestions",
      selectedServerId,
      selectedSourceDirectory,
      debouncedPickerSearchQuery,
    ],
    queryFn: async () => {
      if (!selectedSourceDirectory) {
        throw new Error("Choose a project");
      }
      const connectedClient = withConnectedClient();
      return connectedClient.getBranchSuggestions({
        cwd: selectedSourceDirectory,
        query: debouncedPickerSearchQuery || undefined,
        limit: 20,
      });
    },
    enabled: pickerQueryEnabled,
    staleTime: 15_000,
  });

  const githubPrSearchQuery = useForgeSearchQuery({
    client,
    serverId: selectedServerId,
    cwd: selectedSourceDirectory ?? "",
    query: debouncedPickerSearchQuery,
    kinds: ["change_request"],
    supportsForgeSearch,
    enabled: pickerQueryEnabled,
  });

  const branchDetails = useMemo(
    () => normalizeBranchDetails(branchSuggestionsQuery.data),
    [branchSuggestionsQuery.data],
  );
  const forgeSearchAuthenticated =
    !githubPrSearchQuery.data || githubPrSearchQuery.data.authState === "authenticated";
  const prItems: ForgeSearchItem[] = useMemo(() => {
    if (!forgeSearchAuthenticated) return [];
    return githubPrSearchQuery.data?.items ?? [];
  }, [forgeSearchAuthenticated, githubPrSearchQuery.data?.items]);

  const baseItem = useMemo(
    () => selectedItem ?? (checkoutStatus ? defaultBasePickerItem(checkoutStatus) : null),
    [checkoutStatus, selectedItem],
  );
  const { options, itemById, selectedOptionId }: PickerOptionData = useMemo(
    () =>
      buildPickerOptionData({
        branchDetails,
        prItems,
        baseItem,
      }),
    [baseItem, branchDetails, prItems],
  );
  const triggerLabel = useMemo(() => {
    const displayItem = itemById.get(selectedOptionId);
    return displayItem ? pickerItemLabel(displayItem) : "main";
  }, [itemById, selectedOptionId]);
  const selectPickerItem = useCallback(
    (item: PickerItem) => {
      const nextAttachments = syncPickerPrAttachment({
        attachments: chatDraft.attachments,
        item,
      });

      dispatchPickerSelection({ type: "picker-selected", item });
      chatDraft.setAttachments(nextAttachments);
      setPickerOpen(false);
    },
    [chatDraft],
  );

  const handleSelectOption = useCallback(
    (id: string) => {
      const item = itemById.get(id);
      if (!item) return;
      selectPickerItem(item);
    },
    [itemById, selectPickerItem],
  );

  const clearPickerSelectionForTargetChange = useCallback(
    (currentTargetId: string, nextTargetId: string) => {
      const nextAttachments = clearPickerPrAttachmentForTargetChange({
        attachments: chatDraft.attachments,
        currentTargetId,
        nextTargetId,
      });
      if (nextAttachments === chatDraft.attachments) return;
      chatDraft.setAttachments(nextAttachments);
      dispatchPickerSelection({ type: "target-changed" });
    },
    [chatDraft],
  );

  const handleSelectProjectOption = useCallback(
    (id: string) => {
      // selectProjectOption enforces selectability (worktree-only when
      // multiplicity is off, any project when it's on); don't re-gate here on
      // canCreateWorktree or non-git projects become unselectable.
      selectProjectOption(id);
      const pickedViewKey = projectByOptionId.get(id)?.viewKey;
      if (pickedViewKey) notePickedProject(pickedViewKey);
      setProjectPickerOpen(false);
      clearPickerSelectionForTargetChange(selectedProjectOptionId, id);
    },
    [
      clearPickerSelectionForTargetChange,
      notePickedProject,
      projectByOptionId,
      selectProjectOption,
      selectedProjectOptionId,
    ],
  );

  const handleSelectWorkspaceHost = useCallback(
    (id: string) => {
      if (
        id !== selectedServerId &&
        chatDraft.attachments.some(
          (attachment) =>
            attachment.kind === "workspace_file" || attachment.kind === "plugin_resource",
        )
      ) {
        setErrorMessage(
          "Remove thread file references and plugin attachments before changing environments. The draft stays here.",
        );
        return;
      }
      chatDraft.setAttachments((current) =>
        current.map((attachment) =>
          attachment.kind === "file"
            ? { ...attachment, sourceServerId: attachment.sourceServerId ?? selectedServerId }
            : attachment,
        ),
      );
      handleSelectHost(id);
      clearPickerSelectionForTargetChange(selectedServerId, id);
    },
    [clearPickerSelectionForTargetChange, handleSelectHost, selectedServerId, chatDraft],
  );

  const handleAddProject = useCallback(() => {
    setProjectPickerOpen(false);
    openAddProjectPicker(selectedServerId);
  }, [openAddProjectPicker, selectedServerId]);

  const openPicker = useCallback(() => {
    setPickerOpen(true);
  }, []);

  const openProjectPicker = useCallback(() => {
    setProjectPickerOpen(true);
  }, []);

  // Cmd/Ctrl+P opens the project picker with its search focused so the user can
  // switch projects from the keyboard. Registered only while this screen is
  // mounted, so the shortcut doesn't swallow the browser's native print
  // elsewhere; gated on having projects to pick.
  const openSheetPlace = sheetPlaceChoice?.openFirst;
  const handleProjectPick = useCallback(() => {
    (openSheetPlace ?? openProjectPicker)();
    return true;
  }, [openProjectPicker, openSheetPlace]);
  useKeyboardActionHandler({
    handlerId: "new-workspace-project-pick",
    actions: PROJECT_PICK_ACTIONS,
    enabled: projectPickerOptions.length > 0,
    priority: 0,
    handle: handleProjectPick,
  });

  const openIsolationPicker = useCallback(() => {
    setIsolationPickerOpen(true);
  }, []);

  const handleIsolationPickerOpenChange = useCallback((nextOpen: boolean) => {
    setIsolationPickerOpen(nextOpen);
  }, []);

  const handleClearDraft = useCallback(() => {
    // No-op: screen navigates away on success, text should stay for retry on error
  }, []);

  const handlePickerOpenChange = useCallback((nextOpen: boolean) => {
    setPickerOpen(nextOpen);
    if (!nextOpen) {
      setPickerSearchQuery("");
    }
  }, []);

  const handleProjectPickerOpenChange = useCallback((nextOpen: boolean) => {
    setProjectPickerOpen(nextOpen);
  }, []);

  const projectDirectory = useNewWorkspaceProjectDirectory();
  const resolveProjectDirectory = projectDirectory.resolve;
  const ensureWorkspace = useCallback(
    async (input: {
      cwd: string;
      prompt: string;
      attachments: AgentAttachment[];
      withInitialAgent: boolean;
      agent?: CreateWorkspaceRequestOptions["agent"];
      onEvent?: (snapshot: CreationSnapshot) => void;
      /** In folder mode the thread's label files it, so the workspace is not placed here. */
      fileByLabel?: boolean;
    }) => {
      if (creationResult.workspace) {
        return creationResult;
      }
      const connectedClient = withConnectedClient();
      // No project: never a worktree. It starts in the sheet's directory when folders gave one,
      // else in the node's home folder.
      const sourceDirectory =
        selectedSourceDirectory ??
        (selectedProject
          ? await resolveProjectDirectory(selectedProject, connectedClient)
          : NO_PROJECT_DIRECTORY);
      const createsWorktree =
        selectedProject !== null &&
        (!supportsWorkspaceMultiplicity || effectiveIsolation === "worktree");
      const checkoutStatusForCreate = createsWorktree
        ? await ensureCheckoutStatus({
            queryClient,
            client: connectedClient,
            serverId: selectedServerId,
            cwd: sourceDirectory,
          })
        : null;
      const checkoutRequest = checkoutStatusForCreate
        ? pickerItemToCheckoutRequest(
            selectedItem ?? defaultBasePickerItem(checkoutStatusForCreate),
          )
        : undefined;
      const sendingClient = await guardDraftClientBeforeDispatch({
        serverId: selectedServerId,
        profileId: input.withInitialAgent ? input.agent?.config?.profileId : undefined,
        queryClient,
        resolveClient: withConnectedClient,
        disconnectedMessage: t("newWorkspace.errors.hostDisconnected"),
      });
      const preparedAgent = input.agent
        ? withFreshAttachedNodeOptions(
            input.agent.config && !selectedSourceDirectory
              ? { ...input.agent, config: { ...input.agent.config, cwd: sourceDirectory } }
              : input.agent,
            selectedServerId,
            sendingClient,
          )
        : undefined;
      const normalizedWorkspace = await createMultiplicityWorkspace({
        idempotencyKey: creationIdentity.draftId,
        worktreeSlug: creationIdentity.worktreeSlug,
        client: sendingClient,
        isolation: createsWorktree ? "worktree" : "local",
        project: selectedProject,
        sourceDirectory,
        checkoutRequest,
        withInitialAgent: input.withInitialAgent,
        prompt: input.prompt,
        attachments: input.attachments,
        agent: preparedAgent,
        onEvent: input.onEvent,
        mergeWorkspaces,
        serverId: selectedServerId,
        createFailedMessage: t("newWorkspace.errors.createWorktreeFailed"),
      });
      if (sheetFolderId && selectedProject && !input.fileByLabel) {
        placeCreatedWorkspaceInFolder({
          folderId: sheetFolderId,
          projectKey: selectedProject.viewKey,
          workspaceKey: `${selectedServerId}:${normalizedWorkspace.workspace.id}`,
        });
      }
      setCreationResult(normalizedWorkspace);
      return normalizedWorkspace;
    },
    [
      resolveProjectDirectory,
      creationIdentity,
      creationResult,
      sheetFolderId,
      effectiveIsolation,
      mergeWorkspaces,
      queryClient,
      selectedItem,
      selectedProject,
      selectedServerId,
      selectedSourceDirectory,
      supportsWorkspaceMultiplicity,
      t,
      withConnectedClient,
    ],
  );

  const suggestionsEnabled = useRelatedWorkspaceSuggestionsEnabled();
  const relatedProjectId = resolveRelatedProjectId(selectedProject, selectedServerId);
  const [relatedStrongMatch, setRelatedStrongMatch] = useState<WorkspaceMatch | null>(null);
  const [relatedDecisionPayload, setRelatedDecisionPayload] = useState<MessagePayload | null>(null);
  const submittingDraft = useRef(false);
  const draftSubmissionRef = useRef<() => MessagePayload | null>(null);
  const draftContext = useWorkspaceAttachments(draftContextScopeKey);

  // Edits invalidate a held payload, including its captured uploads and goal.
  useEffect(() => {
    setRelatedDecisionPayload(null);
    return chatDraft.textSource.subscribe(() => setRelatedDecisionPayload(null));
  }, [
    chatDraft.textSource,
    chatDraft.attachments,
    draftContext,
    suggestionsEnabled,
    draftKey,
    selectedServerId,
    relatedProjectId,
    launchTarget.kind,
  ]);

  const handleSubmitNewWorkspace = useCallback(
    async (incoming: MessagePayload): Promise<void | "deferred"> => {
      if (submittingDraft.current) return "deferred";
      let sentThread = false;
      // Send again accepts the pending choice, including an objective edited in the goal dialog.
      const payload =
        !incoming.goal && relatedDecisionPayload?.goal ? relatedDecisionPayload : incoming;
      submittingDraft.current = true;
      try {
        setErrorMessage(null);
        // A manual configuration has no saved profile; its chosen account is enough to start.
        if (!hasStartConfiguration(composerState)) {
          throw new Error("Select a configuration before starting a Vorteo thread.");
        }
        // Sending never waits on a suggestion. It only pauses when one already arrived, and the
        // draft is held here so the choice does not depend on what the composer kept. Pressing
        // Send again with the question open answers it: Send must never look inert.
        if (
          shouldAskBeforeCreating({
            strongMatch: relatedStrongMatch,
            alreadyAsked: relatedDecisionPayload !== null,
            isEmptySubmission: isEmptyWorkspaceSubmission(payload),
          })
        ) {
          setRelatedDecisionPayload(payload);
          return "deferred";
        }
        const launch = isEmptyWorkspaceSubmission(payload) ? "empty" : "chat";
        const folderPlan = planFolderStart({
          start: folderStart?.start ?? null,
          launch,
          createsWorktree:
            selectedProject !== null &&
            (!supportsWorkspaceMultiplicity || effectiveIsolation === "worktree"),
          sheetDirectory: selectedSourceDirectory ?? "",
          noProject: selectedProject === null,
          draftId: creationIdentity.draftId,
          attempt: folderAttempt.current,
          folderModeLost,
          sidebarSaving,
        });
        assertFolderPlanSendable(folderPlan);
        sentThread = folderPlan.route === "create-agent";
        setPendingAction(launch);
        await composerState.persistFormPreferences();
        await updateFormPreferences({ launchTarget });
        // In folder mode an empty send still creates a thread, so that a filed thread exists.
        if (launch === "empty" && folderPlan.route !== "create-agent") {
          let outcome: SubmitOutcome = "background";
          await runCreateEmptyWorkspace({
            payload,
            ensureWorkspace: async (request) =>
              (await ensureWorkspace({ ...request, fileByLabel: fileByLabel(folderPlan) }))
                .workspace,
            serverId: selectedServerId,
            navigate: (targetServerId, workspaceId) => {
              if (!isStillOnCreateScreen()) {
                return;
              }
              outcome = "navigated";
              leaveFullscreen();
              navigateToWorkspace({ serverId: targetServerId, workspaceId });
            },
          });
          // Nothing navigated, so this screen may still be mounted under another route. Release
          // the pending lock it would otherwise keep forever.
          if (outcome === "background") {
            setPendingAction(null);
          }
          return;
        }

        const outcome = await runCreateChatAgent({
          payload,
          composerState,
          forkDraftSetup,
          ensureWorkspace,
          folderPlan,
          navigateToThread: (workspaceId, agentId) => {
            leaveFullscreen();
            navigateToWorkspace({
              serverId: selectedServerId,
              workspaceId,
              target: { kind: "agent", agentId },
            });
          },
          serverId: selectedServerId,
          clearDraft: chatDraft.clear,
          draftKey,
          draftId: creationIdentity.draftId,
          draftContextScopeKey,
          supportsForgeSearch,
          resolveClient: withConnectedClient,
          isStillOnCreateScreen,
          labels: {
            composerStateRequired: t("newWorkspace.errors.composerStateRequired"),
            selectModel: t("newWorkspace.errors.selectModel"),
          },
        });
        if (outcome === "background") {
          setPendingAction(null);
        }
      } catch (error) {
        folderAttempt.current += Number(sentThread);
        setPendingAction(null);
        toast.error(toErrorMessage(error));
        if (payload.goal) throw error;
        return "deferred";
      } finally {
        submittingDraft.current = false;
      }
    },
    [
      composerState,
      draftContextScopeKey,
      creationIdentity,
      chatDraft.clear,
      draftKey,
      effectiveIsolation,
      ensureWorkspace,
      folderModeLost,
      folderStart,
      forkDraftSetup,
      isStillOnCreateScreen,
      launchTarget,
      relatedDecisionPayload,
      relatedStrongMatch,
      selectedProject,
      selectedSourceDirectory,
      sidebarSaving,
      supportsWorkspaceMultiplicity,
      leaveFullscreen,
      selectedServerId,
      supportsForgeSearch,
      t,
      toast,
      updateFormPreferences,
      withConnectedClient,
    ],
  );

  const handleContinueInRelatedWorkspace = useCallback(
    async (target: RelatedWorkspaceTarget) => {
      const provider = composerState?.selectedProvider;
      if (!provider) {
        toast.error(t("newWorkspace.errors.selectModel"));
        return;
      }
      if (submittingDraft.current || isPending) return;
      const current = draftSubmissionRef.current?.();
      if (!current) {
        toast.error("Wait for the composer to finish preparing your draft.");
        return;
      }
      const payload = relatedDecisionPayload ?? current;
      if (isEmptyWorkspaceSubmission(payload)) return;
      submittingDraft.current = true;
      setPendingAction("chat");
      try {
        setErrorMessage(null);
        const related = planFolderStart({
          start: folderStart?.start ?? null,
          launch: "related",
          createsWorktree: false,
          sheetDirectory: target.workspaceDirectory,
          draftId: creationIdentity.draftId,
          folderModeLost,
          sidebarSaving,
        });
        assertFolderPlanSendable(related);
        const clearConsumedDraft = captureWorkspaceDraftCleanup({
          draftId: creationIdentity.draftId,
          draftKey,
          draftContextScopeKey,
          clearDraft: chatDraft.clear,
        });
        const attachments = await transferNewWorkspaceFiles(
          payload.attachments,
          selectedServerId,
          withConnectedClient(),
        );
        if (!isStillOnCreateScreen()) return;
        await composerState.persistFormPreferences();
        if (!isStillOnCreateScreen()) return;
        // The chosen workspace owns the directory the chat runs in, so the isolation and branch
        // picked for a new workspace no longer apply. In folder mode the thread carries its label.
        submitWorkspaceDraft({
          ...(related.route === "existing-workspace" ? { labels: related.labels } : {}),
          draftKey,
          draftContextScopeKey,
          resolveClient: withConnectedClient,
          isStillOnCreateScreen,
          serverId: selectedServerId,
          clearDraft: clearConsumedDraft,
          draftId: creationIdentity.draftId,
          workspaceId: target.workspaceId,
          workspaceDirectory: target.workspaceDirectory,
          text: payload.text,
          attachments,
          provider,
          composerState,
          supportsForgeSearch,
          goal: payload.goal,
        });
        setRelatedDecisionPayload(null);
        setRelatedStrongMatch(null);
        leaveFullscreen();
      } catch (error) {
        toast.error(toErrorMessage(error));
      } finally {
        setPendingAction(null);
        submittingDraft.current = false;
      }
    },
    [
      isPending,
      chatDraft.clear,
      composerState,
      creationIdentity,
      draftContextScopeKey,
      draftKey,
      folderModeLost,
      folderStart,
      isStillOnCreateScreen,
      leaveFullscreen,
      relatedDecisionPayload,
      selectedServerId,
      sidebarSaving,
      supportsForgeSearch,
      t,
      toast,
      withConnectedClient,
    ],
  );

  const handleCreateNewWorkspaceInstead = useCallback(() => {
    const held = relatedDecisionPayload;
    if (!held) return;
    if (!draftSubmissionRef.current?.()) {
      toast.error("Wait for the composer to finish preparing your draft.");
      return;
    }
    // The original goal submit has already returned. The handler displays any failure here.
    void handleSubmitNewWorkspace(held).catch(() => {});
  }, [handleSubmitNewWorkspace, relatedDecisionPayload, toast]);

  const handleSubmitTerminalLaunch = useCallback(async () => {
    try {
      setErrorMessage(null);
      await updateFormPreferences({ launchTarget });
      setPendingAction("terminal");
      let outcome: SubmitOutcome = "background";
      await runCreateTerminalWorkspace({
        cwd: selectedSourceDirectory ?? "",
        prompt: terminalPromptText,
        profile: selectedTerminalProfile,
        profileName: selectedTerminalProfile?.name,
        ensureWorkspace: async (request) => (await ensureWorkspace(request)).workspace,
        createTerminal: async (input) => {
          const connectedClient = withConnectedClient();
          const createdTerminal = await connectedClient.createTerminal(
            input.workspaceDirectory,
            input.name,
            undefined,
            { command: input.command, args: input.args, workspaceId: input.workspaceId },
          );
          const terminal = createdTerminal.terminal;
          if (!terminal) {
            throw new Error(createdTerminal.error ?? t("newWorkspace.errors.createWorktreeFailed"));
          }
          queryClient.setQueryData<ListTerminalsPayload>(
            buildTerminalsQueryKey(selectedServerId, input.workspaceDirectory, input.workspaceId),
            (current) =>
              upsertCreatedTerminalPayload({
                current,
                terminal,
                workspaceDirectory: input.workspaceDirectory,
              }),
          );
          return { terminalId: terminal.id };
        },
        sendTerminalInput: (terminalId, data) => {
          withConnectedClient().sendTerminalInput(terminalId, { type: "input", data });
        },
        serverId: selectedServerId,
        // The terminal is spawned and fed its command before this runs. A workspace never opens a
        // terminal on its own, so the tab is opened here even when the user has moved on.
        navigate: (targetServerId, workspaceId, target) => {
          if (!isStillOnCreateScreen()) {
            openWorkspaceTabWithoutNavigating({ serverId: targetServerId, workspaceId, target });
            return;
          }
          outcome = "navigated";
          leaveFullscreen();
          navigateToWorkspace({ serverId: targetServerId, workspaceId, target });
        },
      });
      if (outcome === "background") {
        setPendingAction(null);
      }
    } catch (error) {
      setPendingAction(null);
      toast.error(toErrorMessage(error));
    }
  }, [
    ensureWorkspace,
    isStillOnCreateScreen,
    launchTarget,
    queryClient,
    selectedServerId,
    selectedSourceDirectory,
    selectedTerminalProfile,
    t,
    terminalPromptText,
    toast,
    leaveFullscreen,
    updateFormPreferences,
    withConnectedClient,
  ]);

  const agentControlsWithDisabled = useMemo(
    () =>
      composerState
        ? {
            ...composerState.agentControls,
            project: selectedProject,
            onSelectEnvironment: handleSelectWorkspaceHost,
            disabled: isPending,
          }
        : undefined,
    [composerState, isPending, selectedProject, handleSelectWorkspaceHost],
  );

  const pickerEmptyText =
    branchSuggestionsQuery.isFetching || githubPrSearchQuery.isFetching
      ? t("newWorkspace.refPicker.searching")
      : t("newWorkspace.refPicker.noMatchingRefs");

  const sheetPlace = useSheetPlaceControls({
    choice: sheetPlaceChoice,
    browse: projectDirectory.browse,
    resolveClient: withConnectedClient,
    onDirectoryChange: clearPickerSelectionForTargetChange,
  });

  const { fields: formStack, projectControl } = useNewWorkspaceFormStack({
    isCompact,
    isPending,
    title: screenTitle,
    project: {
      anchorRef: projectPickerAnchorRef,
      open: openProjectPicker,
      openState: projectPickerOpen,
      onOpenChange: handleProjectPickerOpenChange,
      options: projectPickerOptions,
      renderOption: (props) => (
        <NewWorkspaceProjectPickerOption
          {...props}
          projectByOptionId={projectByOptionId}
          projectIconDataByProjectViewKey={projectIconDataByProjectViewKey}
          selectedServerId={selectedServerId}
          isPending={isPending}
          supportsWorkspaceMultiplicity={supportsWorkspaceMultiplicity}
        />
      ),
      iconDataByProjectViewKey: projectIconDataByProjectViewKey,
      selectedProject,
      selectedOptionId: selectedProjectOptionId,
      triggerLabel: projectTriggerLabel,
      onSelect: handleSelectProjectOption,
      onAddProject: handleAddProject,
    },
    place: sheetPlace,
    host: {
      anchorRef: hostPickerAnchorRef,
      open: openHostPicker,
      openState: hostPickerOpen,
      onOpenChange: handleHostPickerOpenChange,
      allHosts,
      selectedServerId,
      onSelect: handleSelectWorkspaceHost,
    },
    isolation: {
      anchorRef: isolationPickerAnchorRef,
      open: openIsolationPicker,
      openState: isolationPickerOpen,
      onOpenChange: handleIsolationPickerOpenChange,
      effectiveIsolation,
      canCreateWorktree,
      options: [
        { id: "local", label: isolationLabel(t, "local") },
        { id: "worktree", label: isolationLabel(t, "worktree") },
      ],
      renderOption: ({ option, ...props }) => (
        <IsolationOptionItem
          {...props}
          optionId={option.id}
          label={option.label}
          disabled={isPending}
          iconColor={theme.colors.foregroundMuted}
          iconSize={theme.iconSize.sm}
        />
      ),
      onSelect: (id) => {
        if (id === "local" || id === "worktree") setIsolation(id);
      },
    },
    base: {
      anchorRef: pickerAnchorRef,
      open: openPicker,
      openState: pickerOpen,
      onOpenChange: handlePickerOpenChange,
      selectedSourceDirectory,
      selectedItem,
      triggerLabel,
      options,
      renderOption: (props) => (
        <NewWorkspacePickerOption {...props} itemById={itemById} isPending={isPending} />
      ),
      selectedOptionId,
      onSelect: handleSelectOption,
      setSearchQuery: setPickerSearchQuery,
      emptyText: pickerEmptyText,
      showRefPicker,
    },
    launch: {
      serverId: selectedServerId,
      target: launchTarget,
      onChange: setManualLaunchTarget,
      profiles: terminalProfiles,
      disabled: isPending,
    },
  });

  const screenHeaderLeft = useMemo(
    () => <NewWorkspaceHeaderLeft isCompact={isCompact} projectControl={projectControl} />,
    [isCompact, projectControl],
  );
  const importSession = useImportSession({ serverId: selectedServerId });

  const isComposerFullscreen = composerEditing.isFullscreen(isTerminalLaunch);
  const composerDirectory = sheetComposerDirectory({
    folderPlace,
    isolation: effectiveIsolation,
    multiplicity: supportsWorkspaceMultiplicity,
    selectedSourceDirectory,
  });
  const composer = isTerminalLaunch ? (
    <Composer
      key="terminal"
      externalKeyboardShift={true}
      inputMode="terminal"
      editingSession={composerEditing.terminal}
      readOnly={!terminalTakesPrompt}
      placeholder={terminalPlaceholder}
      submitLabel={terminalSubmitLabel}
      agentId={draftKey}
      serverId={selectedServerId}
      isPaneFocused={true}
      onSubmitMessage={handleSubmitTerminalLaunch}
      allowEmptySubmit={true}
      submitButtonAccessibilityLabel={t("newWorkspace.launch.submit")}
      submitButtonTestID="new-workspace-launch-submit"
      isSubmitLoading={isPending}
      submitBehavior="preserve-and-lock"
      blurOnSubmit={true}
      textSource={terminalTextSource}
      onChangeText={setTerminalPromptText}
      textReplacement={terminalTextReplacement}
      attachments={NO_TERMINAL_ATTACHMENTS}
      onChangeAttachments={noopChangeAttachments}
      cwd={selectedSourceDirectory ?? ""}
      clearDraft={noopClearDraft}
      autoFocus={terminalTakesPrompt}
      autoFocusKey={launchFocusKey}
    />
  ) : (
    <Composer
      key="chat"
      externalKeyboardShift={true}
      editingSession={composerEditing.chat}
      agentId={draftKey}
      serverId={selectedServerId}
      isPaneFocused={true}
      onSubmitMessage={handleSubmitNewWorkspace}
      draftSubmissionRef={draftSubmissionRef}
      onSubmitGoal={handleSubmitNewWorkspace}
      allowEmptySubmit={true}
      submitButtonAccessibilityLabel={t("newWorkspace.create")}
      submitButtonTestID="workspace-create-submit"
      submitIcon="return"
      isSubmitLoading={isPending}
      waitForForgeAutoAttachOnSubmit
      submitBehavior="preserve-and-lock"
      blurOnSubmit={true}
      textSource={chatDraft.textSource}
      onChangeText={chatDraft.editText}
      textReplacement={chatDraft.textReplacement}
      attachments={chatDraft.attachments}
      attachmentScopeKeys={visibleDraftContextScopeKeys}
      onChangeAttachments={chatDraft.setAttachments}
      onForgeChangeRequestDetected={handleForgeChangeRequestDetected}
      onForgeChangeRequestAutoAttach={handleForgeChangeRequestAutoAttach}
      cwd={composerDirectory}
      clearDraft={handleClearDraft}
      autoFocus
      autoFocusKey={launchFocusKey}
      commandDraft={composerState?.commandDraft}
      agentControls={agentControlsWithDisabled}
    />
  );
  return (
    <FileDropZone style={styles.container}>
      <NewWorkspaceLayout
        isCompact={isCompact}
        fullscreen={isComposerFullscreen}
        headerLeft={screenHeaderLeft}
        title={screenTitle}
        formStack={formStack}
        onImportSession={importSession.open}
        submitting={isPending}
      >
        <RelatedWorkspacesCard
          key={draftKey}
          serverId={selectedServerId}
          projectId={relatedProjectId}
          textSource={chatDraft.textSource}
          enabled={suggestionsEnabled}
          launchTargetKind={launchTarget.kind}
          submitting={isPending}
          deciding={relatedDecisionPayload !== null}
          onStrongMatchChange={setRelatedStrongMatch}
          onContinue={handleContinueInRelatedWorkspace}
          onCreateNew={handleCreateNewWorkspaceInstead}
        />
        <FolderStartLines
          folderStart={placeStart}
          projectScreensShown={projectScreensShown}
          isolation={effectiveIsolation}
          multiplicity={supportsWorkspaceMultiplicity}
          folderModeLost={folderModeLost}
        />
        {composer}
        {errorMessage ? <Text style={styles.errorText}>{errorMessage}</Text> : null}
      </NewWorkspaceLayout>
      {importSession.sheet}
      {projectDirectory.sheet}
    </FileDropZone>
  );
}

function NewWorkspaceHeaderLeft({
  isCompact,
  projectControl,
}: {
  isCompact: boolean;
  projectControl: ReactNode;
}) {
  return (
    <>
      <SidebarMenuToggle />
      {isCompact ? <View style={styles.compactHeading}>{projectControl}</View> : null}
    </>
  );
}

/** Terminal and chat launches edit in separate sessions; the screen follows the mounted one. */
function useNewWorkspaceComposerEditing() {
  const terminal = useComposerEditingSession("terminal");
  const chat = useComposerEditingSession("chat");
  const isTerminalFullscreen = useComposerFullscreen(terminal);
  const isChatFullscreen = useComposerFullscreen(chat);
  // The sessions outlive the screen (its draft keeps them), so a launch that leaves
  // the screen also leaves fullscreen; the next draft starts inline.
  const leaveFullscreen = useCallback(() => {
    terminal.setFullscreen(false);
    chat.setFullscreen(false);
  }, [chat, terminal]);
  return {
    terminal,
    chat,
    leaveFullscreen,
    isFullscreen: (isTerminalLaunch: boolean) =>
      isTerminalLaunch ? isTerminalFullscreen : isChatFullscreen,
  };
}

function NewWorkspaceLayout({
  isCompact,
  fullscreen,
  headerLeft,
  title,
  formStack,
  onImportSession,
  submitting,
  children,
}: {
  isCompact: boolean;
  /** The composer covers the screen, so the header leaves. */
  fullscreen: boolean;
  /** The menu toggle, and on compact layouts the title and project picker. */
  headerLeft: ReactNode;
  title: string;
  formStack: ReactNode;
  onImportSession: () => void;
  /** The first message is submitting; Import session leaves with the composer's launch controls. */
  submitting: boolean;
  children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  // At the top of the screen on compact layouts, under the composer otherwise.
  // Shares the composer's collapse and pending flag so both tuck away together.
  const importSessionButton = (
    <LaunchPickerCollapse collapsed={submitting} stackGap={0}>
      <ImportSessionButton compact={isCompact} onPress={onImportSession} />
    </LaunchPickerCollapse>
  );
  // Compact carries its title in the header. The free space above pushes the fields down onto
  // the composer, where the thumb is.
  // Merge 51f16b39f took upstream's compact fields, whose import button lives in a header this
  // screen does not render; keep Vorteo's top placement.
  const setupFields = isCompact ? (
    <>
      <View style={styles.compactTopActions}>{importSessionButton}</View>
      <View style={styles.compactSetupSpace} pointerEvents="none" />
      {formStack}
    </>
  ) : (
    <>
      <View style={styles.composerTitleContainer} pointerEvents="none">
        <Text style={styles.composerTitle}>{title}</Text>
      </View>
      {formStack}
    </>
  );

  // Fullscreen covers the visible content with the composer alone, as the dock does elsewhere.
  // The slot is always mounted so entering fullscreen restyles the composer instead of
  // remounting it, which keeps the live draft and its selection.
  const contentRef = useRef<View>(null);
  const [contentSize, setContentSize] = useState<{ width: number; height: number }>();
  const measureContent = useCallback((event: import("react-native").LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (height > 0) setContentSize({ width, height });
  }, []);
  const fullscreenFrame = useFullscreenSlotFrame(fullscreen, contentRef, contentSize);
  return (
    <>
      {fullscreen ? <DroppedHeaderSpacer /> : <ScreenHeader left={headerLeft} borderless />}
      <View style={styles.content}>
        <TitlebarDragRegion />
        <View
          ref={contentRef}
          onLayout={measureContent}
          style={[
            styles.content,
            styles.vortonContent,
            isCompact
              ? [styles.contentCompact, { paddingBottom: isNative ? insets.bottom : 0 }]
              : styles.contentCentered,
          ]}
        >
          <KeyboardTranslateView style={[styles.centered, isCompact && styles.centeredCompact]}>
            {setupFields}
            <View
              style={
                fullscreen ? [styles.fullscreenComposer, fullscreenFrame] : styles.composerSlot
              }
            >
              {children}
            </View>
            {isCompact || fullscreen ? null : importSessionButton}
          </KeyboardTranslateView>
        </View>
      </View>
    </>
  );
}

const PROJECT_ICON_FALLBACK_FONT_SIZE = 10;

const styles = StyleSheet.create((theme) => ({
  composerSlot: { width: "100%", flexShrink: 1, minHeight: 0 },
  // Fixed, not absolute, for the dock's reason: touch pans must reach the visual viewport.
  // React Native Web renders `fixed`; React Native's style type omits it.
  fullscreenComposer: {
    position: "fixed" as "absolute",
    zIndex: 1,
    backgroundColor: theme.colors.surface0,
  },
  compactSetupSpace: { flex: 1, minHeight: theme.spacing[4] },

  compactHeading: { flex: 1, minWidth: 0 },
  compactHeadingText: { flexShrink: 1, minWidth: 0 },
  projectLabelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minWidth: 0,
    flexShrink: 1,
  },
  compactProjectTrigger: {
    height: 52,
    justifyContent: "center",
    borderRadius: theme.borderRadius.full,
  },
  centeredCompact: { flex: 1, minHeight: 0, justifyContent: "flex-end" },
  centered: { width: "100%", maxWidth: theme.contentMaxWidth },
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
    userSelect: "none",
  },
  content: {
    position: "relative",
    flex: 1,
    minHeight: 0,
  },
  vortonContent: { alignItems: "center" },
  contentCentered: {
    justifyContent: "center",
    paddingBottom: HEADER_INNER_HEIGHT + theme.spacing[6],
  },
  contentCompact: { justifyContent: "flex-end" },
  // Align the import action with the setup controls without reserving blank rows.
  compactTopActions: {
    paddingHorizontal: theme.spacing[3],
  },
  composerTitleContainer: {
    marginBottom: theme.spacing[8],
    // Shares its left edge with the profile selector inside the composer below.
    paddingLeft: theme.spacing[4],
    paddingRight: theme.spacing[4],
  },
  composerTitle: {
    fontSize: theme.fontSize["2xl"],
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foreground,
  },
  errorText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.destructive,
    lineHeight: 20,
  },
  formStack: {
    flexDirection: "row",
    flexWrap: "wrap",
    marginBottom: theme.spacing[3],
    gap: theme.spacing[2],
  },
  formStackDesktop: {
    flexDirection: "row",
    alignItems: "center",
    // Matches the gap between the composer and the Import session pill below it.
    marginBottom: theme.spacing[4],
    // The badge adds its own left padding; offset it so the project icon's left
    // edge lands exactly on the "New thread" title's left edge. The trailing
    // inset stops the launch chip on the composer's inner content rather than
    // running out to the composer's border.
    paddingLeft: theme.spacing[2],
    paddingRight: theme.spacing[4],
    gap: theme.spacing[2],
  },
  desktopControl: {
    minWidth: 0,
    flexShrink: 1,
  },
  // The row's left inset matches the heading's text x (composerTitleContainer
  // paddingLeft) so the control aligns with the "New thread" glyph. The badge
  // adds its own left padding, so the row inset is reduced by that amount.
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: theme.spacing[2],
    gap: theme.spacing[1],
  },
  // Pushes the launch control to the trailing edge of the desktop meta row,
  // next to project/host/branch. The row's own right inset (formStackDesktop)
  // lands it on the composer's inner content, matching the left chips.
  launchSpacer: {
    flex: 1,
  },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    height: BADGE_HEIGHT,
    maxWidth: 240,
    overflow: "hidden",
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius["2xl"],
    gap: theme.spacing[1],
  },
  badgeHovered: hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  badgePressed: {
    backgroundColor: theme.colors.surface0,
  },
  badgeDisabled: {
    opacity: 0.6,
  },
  badgeText: {
    minWidth: 0,
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
  refDivergenceLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  chevronContainer: {
    flexShrink: 0,
    transform: [{ translateY: 1 }],
  },
  badgeIconBox: {
    width: theme.iconSize.md,
    height: theme.iconSize.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  projectIconFallbackText: {
    // Single uppercase initial inside an iconSize.md (16px) square — below the
    // smallest font-size token, so it stays a literal sized to the box.
    fontSize: PROJECT_ICON_FALLBACK_FONT_SIZE,
    fontWeight: "600",
  },
  rowIconBox: {
    width: theme.iconSize.md,
    height: theme.iconSize.md,
    alignItems: "center",
    justifyContent: "center",
  },
  hostStatusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
}));

const ThemedChevronDown = withUnistyles(ChevronDown);
const chevronExtraMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });
const ThemedFolderPlus = withUnistyles(FolderPlus);

const foregroundMutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function MetaChevron(): ReactElement {
  return (
    <View style={styles.chevronContainer}>
      <ThemedChevronDown size={ICON_SIZE.sm} uniProps={chevronExtraMutedMapping} />
    </View>
  );
}
const addProjectIcon = (
  <ThemedFolderPlus size={ICON_SIZE.sm} uniProps={foregroundMutedColorMapping} />
);

const metaChevron = <MetaChevron />;

function isolationLabel(t: TFunction, isolation: "local" | "worktree"): string {
  return isolation === "worktree"
    ? t("newWorkspace.isolation.worktree")
    : t("newWorkspace.isolation.local");
}
