import { newThreadConfigurationReady } from "@/agent-profiles/library/new-thread-start";
import { FLOATING_PANEL_INSET } from "@/styles/floating-panel";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { resolveVoiceUnavailableMessage } from "@/utils/server-info-capabilities";
import { startRealtimeVoiceIfAvailable } from "./realtime-voice-start";
import { ComposerSendError } from "@/execution-installation/maintenance-status";
import type { NativeSessionRefusal } from "@getpaseo/protocol/messages";
import { NativeSessionBusyNotice } from "./native-session-busy-notice";
import { ComposerQueuedNotice, requestQueueReview } from "@/message-queue/queue-review";
import { COLUMN_COMPOSER_INSET } from "@/agent-stream/columns/geometry";
import { StreamColumnWidthContext } from "@/agent-stream/columns/layout";

import { ProfilePermissionWarning } from "@/agent-profiles/permission-warning";
import { commitComposerQueue } from "@/message-queue/commit-composer";
import { LegacyQueueImport } from "@/message-queue/legacy-import";

import { splitComposerAttachmentsForSubmit } from "@/composer/attachments/submit";
import { useMobileComposerLayout, MOBILE_COMPOSER_MARGIN } from "./mobile-layout";
import { usePhoneComposerCapsule } from "@/phone-layout/hooks";
import { PhoneComposerThreadRow } from "@/phone-layout/thread-row";
import { useVortonTouch } from "@/vorton-touch";
import { GoalBar } from "@/goals/goal-bar";
import { GoalDetails } from "@/goals/goal-details";
import { useAgentGoal } from "@/goals/use-agent-goal";

import {
  useComposerEditingSession,
  useComposerFullscreen,
  type ComposerEditingSession,
} from "./editing-session";
import type { ComposerTextSource } from "./text-source";
import { createStore, type StoreApi } from "zustand/vanilla";
import { useStore } from "zustand";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import {
  View,
  Text,
  StyleSheet as RNStyleSheet,
  type PressableStateCallbackType,
} from "react-native";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import type { TFunction } from "i18next";
import {
  useState,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
  useSyncExternalStore,
  useImperativeHandle,
  memo,
  type ReactElement,
} from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { NEW_WORKSPACE_CARD_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { usePanelStore } from "@/stores/panel-store";
import { useHasFinePointer } from "@/hooks/use-fine-pointer";
import { useShallow } from "zustand/shallow";
import {
  Square,
  AudioLines,
  CircleDot,
  FileText,
  GitPullRequest,
  Image as ImageIcon,
  ClipboardPaste,
  Paperclip,
  Target,
} from "lucide-react-native";
import * as Clipboard from "expo-clipboard";
import { FOOTER_HEIGHT } from "@/constants/layout";
import {
  AgentControls,
  DraftAgentControls,
  type DraftAgentControlsProps,
} from "@/composer/agent-controls";
import { useImageAttachmentPicker } from "@/hooks/use-image-attachment-picker";
import {
  selectAgentSentMessages,
  selectAgentTurnPresentation,
  selectRewindAgent,
  useSessionStore,
} from "@/stores/session-store";
import { useFilePicker } from "@/hooks/use-file-picker";
import { useFileDrop } from "@/components/file-drop/use-file-drop";
import type { DroppedItem } from "@/components/file-drop/types";
import {
  MessageInput,
  type AttachmentMenuItem,
  type ComposerKeyPressEvent,
  type MessageInputRef,
} from "./input/input";
import type { ImageAttachment, MessagePayload, TextReplacement } from "./types";
import { hoverStyle } from "@/styles/hover";
import { ICON_SIZE, SPACING, type Theme } from "@/styles/theme";
import { LaunchPickerCollapse } from "@/composer/draft/launch-transition";
import type { DraftCommandTarget } from "@/agent-commands";
import { encodeImages } from "@/utils/encode-images";
import { focusWithRetries } from "@/utils/web-focus";
import {
  cancelComposerAgent,
  dispatchComposerAgentMessage,
  findForgeItemByOption,
  isAttachmentSelectedForForgeItem,
  openComposerAttachment,
  pickAndPersistImages,
  removeComposerAttachmentAtIndex,
  toggleForgeAttachmentFromPicker,
  uploadFileAttachments,
  type AttachmentPersister,
} from "@/composer/actions";
import { useVoiceOptional } from "@/contexts/voice-context";
import { useToast } from "@/contexts/toast-context";
import { useReportActionError, useResetOnReconnect } from "@/hooks/use-action-error";
import { toErrorMessage } from "@/utils/error-messages";
import { isRequestOutcomeUnknown } from "@getpaseo/client/internal/daemon-client";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Shortcut } from "@/components/ui/shortcut";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import { AutocompletePopover } from "@/components/ui/autocomplete-popover";
import type { AutocompleteOption } from "@/components/ui/autocomplete";
import { useAgentAutocomplete } from "@/hooks/use-agent-autocomplete";
import { usePluginClientSlashCommands } from "@/plugins/client-slash-commands";
import {
  executePluginClientSlashCommand,
  resolvePluginClientSlashCommand,
} from "@/plugins/client-slash-commands/model";
import { useOfflineOutboxStore } from "@/offline-outbox/store";
import { OfflineComposerOutboxBanner } from "@/offline-outbox/outbox-banner";
import {
  useHostRuntimeAgentDirectoryStatus,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import {
  deleteAttachments,
  persistAttachmentFromBlob,
  persistAttachmentFromDataUrl,
  persistAttachmentFromFileUri,
} from "@/attachments/service";
import { resolveAgentControlsMode } from "@/composer/agent-controls/mode";
import { resolveComposerInputMode, type ComposerInputMode } from "@/composer/input-mode";

import { useKeyboardActionHandler } from "@/hooks/use-keyboard-action-handler";
import type { KeyboardActionDefinition } from "@/keyboard/keyboard-action-dispatcher";
import type { MessageInputKeyboardActionKind } from "@/keyboard/actions";
import { submitAgentInput } from "@/composer/submit";
import { ComposerRecall } from "@/composer/recall";
import { createMessageSubmissionWriter } from "@/composer/submission/writer";
import { ComposerKeyboardScopeProvider, useComposerKeyboardScope } from "@/composer/keyboard-scope";
import { useAppSettings } from "@/hooks/use-settings";
import { RenderProfile } from "@/utils/render-profiler";
import { AfterPaintPublication } from "@/composer/after-paint-publication";
import { isWeb, isNative } from "@/constants/platform";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useFloatingNoticeClearance } from "@/contexts/floating-notice-layout";
import type { ForgeSearchItem } from "@getpaseo/protocol/messages";
import type {
  AttachmentMetadata,
  ComposerAttachment,
  UserComposerAttachment,
  WorkspaceFileComposerAttachment,
  WorkspaceComposerAttachment,
} from "@/attachments/types";
import type { SelectedFile } from "@/attachments/selected-file";
import { resolveComposerAttachmentSubmitFormat } from "@/composer/attachments/submit";
import { composerWorkspaceAttachment } from "@/composer/attachments/workspace";
import { useWorkspaceAttachmentsForScopes } from "@/attachments/workspace-attachments-store";
import { droppedItemsToSelectedFiles } from "@/composer/attachments/drop";
import { getFileTypeLabel } from "@/attachments/file-types";
import { Combobox, ComboboxItem, type ComboboxOption } from "@/components/ui/combobox";
import {
  AttachmentFrame,
  AttachmentLabel,
  AttachmentPill,
  AttachmentThumbnail,
} from "@/components/attachment-pill";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import { openExternalUrl } from "@/utils/open-external-url";
import { useIsDictationReady } from "@/hooks/use-is-dictation-ready";
import { useForgeSearchQuery } from "@/git/use-forge-search-query";
import { useCheckoutStatusQuery } from "@/git/use-status-query";
import { useCheckoutPrStatusQuery } from "@/git/use-pr-status-query";
import { getForgePresentation } from "@/git/forge";
import { ForgeBrandIcon } from "@/git/forge-icon";
import { useComposerForgeAutoAttach } from "./forge-auto-attach";
import { readClipboardImage } from "./clipboard-image";
import { normalizeNativePastedImages, type NativePastedFile } from "./native-pasted-image";
import { PluginResourceAttachmentPill, usePluginAttachmentPicker } from "@/plugins";
import { resolveClientSlashCommand, type ClientSlashCommand } from "@/client-slash-commands";
import { decideOwnerCommand, ownerCommandSubmission } from "./owner-command";
import { useOwnerCommandConfirmation } from "./owner-command-confirm";
import {
  ComposerOwnerCommandNotice,
  useOwnerCommandIntent,
  useOwnerCommandTarget,
} from "./owner-command-notice";
import {
  appendWorkspaceFileAttachment,
  getWorkspaceFileAttachmentKey,
  getWorkspaceFileAttachmentSubtitle,
} from "@/attachments/workspace-file";
import {
  resolveWorkspaceFileDrop,
  type WorkspaceFileDragPayload,
} from "@/attachments/workspace-file-drag";

const composerImageAttachmentPersister: Pick<
  AttachmentPersister,
  "persistFromBlob" | "persistFromDataUrl" | "persistFromFileUri"
> = {
  persistFromBlob: persistAttachmentFromBlob,
  persistFromDataUrl: persistAttachmentFromDataUrl,
  persistFromFileUri: persistAttachmentFromFileUri,
};

type AttachmentListUpdater =
  | UserComposerAttachment[]
  | ((prev: UserComposerAttachment[]) => UserComposerAttachment[]);

const EMPTY_ATTACHMENT_SCOPE_KEYS: readonly string[] = [];

function noop() {}
const noopCallback = () => {};

function resolveComposerButtonIconSize(touch: boolean): number {
  return touch || !isWeb ? ICON_SIZE.lg : ICON_SIZE.md;
}

function isTextLocked(isSubmitLoading: boolean, isSubmitWaiting: boolean | undefined): boolean {
  return isSubmitLoading || isSubmitWaiting === true;
}

function resolveIsComposerLocked(
  submitBehavior: "clear" | "preserve-and-lock",
  isSubmitLoading: boolean,
): boolean {
  return submitBehavior === "preserve-and-lock" && isSubmitLoading;
}

function resolveIsVoiceModeForAgent(
  voice: ReturnType<typeof useVoiceOptional>,
  serverId: string,
  agentId: string,
): boolean {
  return voice?.isVoiceModeForAgent(serverId, agentId) ?? false;
}

function resolveKeyboardPriority(isMessageInputFocused: boolean): number {
  return isMessageInputFocused ? 200 : 100;
}

function resolveIsDesktopWebBreakpoint(isMobile: boolean): boolean {
  return isWeb && !isMobile;
}

function resolveCompactLayout(override: boolean | undefined, formFactor: boolean): boolean {
  return override ?? formFactor;
}

function resolveMessagePlaceholder(
  inputMode: ComposerInputMode,
  isDesktopWebBreakpoint: boolean,
  t: TFunction,
  override: string | undefined,
): string {
  // A terminal placeholder names what it launches ("Prompt Codex", "Run a
  // command"), which depends on the selected profile. Only the caller knows
  // that, so it wins when supplied.
  if (override !== undefined) {
    return override;
  }
  if (inputMode === "terminal") {
    return t("composer.placeholders.terminal");
  }
  return isDesktopWebBreakpoint
    ? t("composer.placeholders.desktop")
    : t("composer.placeholders.mobile");
}

function resolveGithubSearchEnabled(
  isGithubPickerOpen: boolean,
  isConnected: boolean,
  cwd: string,
): boolean {
  return isGithubPickerOpen && isConnected && cwd.trim().length > 0;
}

function resolveCheckoutRemoteUrl(
  checkoutStatus: ReturnType<typeof useCheckoutStatusQuery>["status"],
): string | null {
  return checkoutStatus?.remoteUrl ?? null;
}

function buildCancelButtonStyle(
  isConnected: boolean,
  isCancellingAgent: boolean,
  touch: boolean,
): object[] {
  const isDisabled = !isConnected || isCancellingAgent;
  const disabled = isDisabled ? styles.buttonDisabled : undefined;
  const hoverable = isDisabled ? undefined : styles.cancelButtonHoverable;
  return [
    styles.cancelButton,
    touch ? styles.touchActionButton : undefined,
    hoverable,
    disabled,
  ].filter((value): value is object => Boolean(value));
}

function buildRealtimeVoiceButtonStyle(
  voiceButtonDisabled: boolean,
  reserveLeadingSpace: boolean,
  touch: boolean,
): object[] {
  // Browser-owned hover; a disabled button keeps its rest look.
  const hoveredStyle = voiceButtonDisabled ? styles.iconButtonRest : styles.iconButtonHoverable;
  const disabledStyle = voiceButtonDisabled ? styles.buttonDisabled : undefined;
  const reserveStyle =
    !touch && reserveLeadingSpace ? styles.realtimeVoiceButtonCompactReserve : undefined;
  return [
    styles.realtimeVoiceButton,
    touch ? styles.touchActionButton : undefined,
    reserveStyle,
    hoveredStyle,
    disabledStyle,
  ].filter((value): value is object => Boolean(value));
}

function buildAgentStateSelector(serverId: string, agentId: string) {
  return (state: ReturnType<typeof useSessionStore.getState>) => {
    const agent = state.sessions[serverId]?.agents?.get(agentId) ?? null;
    return {
      status: agent?.status ?? null,
      contextWindowMaxTokens: agent?.lastUsage?.contextWindowMaxTokens ?? null,
      contextWindowUsedTokens: agent?.lastUsage?.contextWindowUsedTokens ?? null,
      totalCostUsd: agent?.lastUsage?.totalCostUsd ?? null,
      estimatedCostUsd: agent?.lastUsage?.estimatedCostUsd ?? null,
      model: agent?.model ?? null,
    };
  };
}

interface RenderLeftContentArgs {
  agentControls: DraftAgentControlsProps | undefined;
  agentId: string;
  serverId: string;
  focusInput: () => void;
  isCompactLayout: boolean;
  showAgentControls: boolean;
}

function renderLeftContent(args: RenderLeftContentArgs): ReactElement | null {
  const { agentControls, agentId, serverId, focusInput, isCompactLayout } = args;
  if (!args.showAgentControls) return null;
  if (resolveAgentControlsMode(agentControls) === "draft" && agentControls) {
    return <DraftAgentControls {...agentControls} isCompactLayout={isCompactLayout} />;
  }
  return (
    <AgentControls
      agentId={agentId}
      serverId={serverId}
      onDropdownClose={focusInput}
      isCompactLayout={isCompactLayout}
    />
  );
}

interface PendingFileAttachment {
  id: number;
  file: SelectedFile;
}

interface RenderAttachmentTrayArgs {
  serverId: string;
  selectedAttachments: ComposerAttachment[];
  pendingFiles: PendingFileAttachment[];
  isComposerLocked: boolean;
  handleOpenAttachment: (attachment: ComposerAttachment) => void;
  handleRemoveAttachment: (index: number) => void;
  labels: {
    openImage: string;
    removeImage: string;
    removeFile: string;
    openGithub: (kind: string, numberLabel: string) => string;
    removeGithub: (kind: string, numberLabel: string) => string;
  };
}

function renderAttachmentTray(args: RenderAttachmentTrayArgs): ReactElement | null {
  const {
    serverId,
    selectedAttachments,
    pendingFiles,
    isComposerLocked,
    handleOpenAttachment,
    handleRemoveAttachment,
    labels,
  } = args;
  if (selectedAttachments.length === 0 && pendingFiles.length === 0) return null;
  return (
    <View style={styles.attachmentTray} testID="composer-attachment-tray">
      {selectedAttachments.map((attachment, index) =>
        renderComposerAttachmentPill({
          serverId,
          attachment,
          index,
          disabled: isComposerLocked,
          onOpen: handleOpenAttachment,
          onRemove: handleRemoveAttachment,
          labels,
        }),
      )}
      {pendingFiles.map(({ id, file }) => (
        <AttachmentFrame key={id} testID="composer-pending-file-attachment">
          <AttachmentLabel
            icon={pendingFilePillIcon}
            title={file.fileName}
            subtitle={getFileTypeLabel(file.fileName) ?? ""}
          />
        </AttachmentFrame>
      ))}
    </View>
  );
}

interface RenderComposerAttachmentPillArgs {
  serverId: string;
  attachment: ComposerAttachment;
  index: number;
  disabled: boolean;
  onOpen: (attachment: ComposerAttachment) => void;
  onRemove: (index: number) => void;
  labels: RenderAttachmentTrayArgs["labels"];
}

function renderComposerAttachmentPill(args: RenderComposerAttachmentPillArgs): ReactElement {
  const { attachment, index, disabled, onOpen, onRemove, labels } = args;
  if (attachment.kind === "image") {
    return (
      <ImageAttachmentPill
        key={attachment.metadata.id}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onOpen={onOpen}
        onRemove={onRemove}
        openLabel={labels.openImage}
        removeLabel={labels.removeImage}
      />
    );
  }
  if (attachment.kind === "file") {
    return (
      <FileAttachmentPill
        key={attachment.attachment.id}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onRemove={onRemove}
        removeLabel={labels.removeFile}
      />
    );
  }
  if (attachment.kind === "workspace_file") {
    return (
      <WorkspaceFileAttachmentPill
        key={`workspace-file:${getWorkspaceFileAttachmentKey(attachment)}`}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onRemove={onRemove}
        removeLabel={labels.removeFile}
      />
    );
  }
  if (composerWorkspaceAttachment.is(attachment)) {
    return composerWorkspaceAttachment.renderPill({
      attachment,
      index,
      disabled,
      onOpen,
      onRemove,
    });
  }
  if (attachment.kind === "plugin_resource") {
    return (
      <PluginResourceAttachmentPill
        serverId={args.serverId}
        key={`${attachment.pluginId}:${attachment.sourceId}:${attachment.item.id}`}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onOpen={onOpen}
        onRemove={onRemove}
        openLabel={labels.openGithub}
        removeLabel={labels.removeGithub}
      />
    );
  }
  return (
    <GithubAttachmentPill
      key={`${attachment.item.kind}:${attachment.item.number}`}
      attachment={attachment}
      index={index}
      disabled={disabled}
      onOpen={onOpen}
      onRemove={onRemove}
      openLabel={labels.openGithub}
      removeLabel={labels.removeGithub}
    />
  );
}

function ignoreSubmitFailure(): void {}

function resolveErrorMessage(error: unknown): string | null {
  if (error instanceof Error) return toErrorMessage(error);
  if (typeof error === "string") return error;
  return null;
}

interface AttemptStartRealtimeVoiceArgs {
  voice: ReturnType<typeof useVoiceOptional>;
  isConnected: boolean;
  hasAgent: boolean;
  serverId: string;
  agentId: string;
  voiceUnavailableMessage?: string | null;
  toastErrorRef: { current: (message: string) => void };
}

function attemptStartRealtimeVoice(args: AttemptStartRealtimeVoiceArgs): void {
  const {
    voice,
    isConnected,
    hasAgent,
    serverId,
    agentId,
    voiceUnavailableMessage,
    toastErrorRef,
  } = args;
  if (!voice || !isConnected || !hasAgent) return;
  if (voice.isVoiceSwitching) return;
  if (voice.isVoiceModeForAgent(serverId, agentId)) return;
  startRealtimeVoiceIfAvailable({
    voice,
    serverId,
    agentId,
    unavailableMessage: voiceUnavailableMessage,
    logPrefix: "[Composer] Failed to start voice mode",
    formatError: resolveErrorMessage,
    onErrorToast: (message) => toastErrorRef.current(message),
  });
}

function focusMessageInputWithPlatformStrategy(messageInputRef: {
  current: MessageInputRef | null;
}): void {
  if (isNative) {
    messageInputRef.current?.focus();
    return;
  }
  focusWithRetries({
    focus: () => messageInputRef.current?.focus(),
    isFocused: () => {
      const el = messageInputRef.current?.getNativeElement?.() ?? null;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      return Boolean(el) && active === el;
    },
  });
}

interface DispatchComposerKeyboardActionArgs {
  action: KeyboardActionDefinition;
  isPaneFocused: boolean;
  messageInputRef: { current: MessageInputRef | null };
  isAgentRunning: boolean;
  isCancellingAgent: boolean;
  isConnected: boolean;
  handleCancelAgent: () => void;
  focusMessageInputForKeyboardAction: () => void;
}

function dispatchComposerKeyboardAction(args: DispatchComposerKeyboardActionArgs): boolean {
  const {
    action,
    isPaneFocused,
    messageInputRef,
    isAgentRunning,
    isCancellingAgent,
    isConnected,
    handleCancelAgent,
    focusMessageInputForKeyboardAction,
  } = args;
  if (!isPaneFocused) return false;

  if (action.id === "agent.interrupt") {
    if (messageInputRef.current?.runKeyboardAction("dictation-cancel")) return true;
    if (!isAgentRunning || isCancellingAgent || !isConnected) return false;
    handleCancelAgent();
    return true;
  }

  if (action.id === "message-input.focus") {
    focusMessageInputForKeyboardAction();
    return true;
  }

  const passthroughAction = resolveMessageInputPassthroughAction(action.id);
  if (!passthroughAction) return false;
  const result = messageInputRef.current?.runKeyboardAction(passthroughAction);
  if (passthroughAction === "send" || passthroughAction === "dictation-confirm") {
    return result ?? false;
  }
  return true;
}

function ComposerKeyboardRegistration({
  messageInputRef,
  isAgentRunning,
  isCancellingAgent,
  isConnected,
  handleCancelAgent,
  focusMessageInputForKeyboardAction,
  isMessageInputFocused,
  handlerId,
}: Omit<DispatchComposerKeyboardActionArgs, "action" | "isPaneFocused"> & {
  isMessageInputFocused: boolean;
  handlerId: string;
}) {
  const { isActiveComposer } = useComposerKeyboardScope();
  const handleKeyboardAction = useCallback(
    (action: KeyboardActionDefinition): boolean =>
      dispatchComposerKeyboardAction({
        action,
        isPaneFocused: isActiveComposer,
        messageInputRef,
        isAgentRunning,
        isCancellingAgent,
        isConnected,
        handleCancelAgent,
        focusMessageInputForKeyboardAction,
      }),
    [
      focusMessageInputForKeyboardAction,
      handleCancelAgent,
      isActiveComposer,
      isAgentRunning,
      isCancellingAgent,
      isConnected,
      messageInputRef,
    ],
  );

  useKeyboardActionHandler({
    handlerId,
    actions: [
      "agent.interrupt",
      "message-input.focus",
      "message-input.send",
      "message-input.dictation-toggle",
      "message-input.dictation-insert-toggle",
      "message-input.dictation-cancel",
      "message-input.dictation-confirm",
      "message-input.voice-toggle",
      "message-input.voice-mute-toggle",
    ],
    enabled: isActiveComposer,
    priority: resolveKeyboardPriority(isMessageInputFocused),
    isActive: () => isActiveComposer,
    handle: handleKeyboardAction,
  });
  return null;
}

function ComposerAutocomplete(props: React.ComponentProps<typeof AutocompletePopover>) {
  const { isActiveComposer } = useComposerKeyboardScope();
  return <AutocompletePopover {...props} visible={isActiveComposer && props.visible} />;
}

function resolveMessageInputPassthroughAction(
  actionId: string,
): MessageInputKeyboardActionKind | null {
  switch (actionId) {
    case "message-input.send":
      return "send";
    case "message-input.dictation-confirm":
      return "dictation-confirm";
    case "message-input.dictation-toggle":
      return "dictation-toggle";
    case "message-input.dictation-insert-toggle":
      return "dictation-insert-toggle";
    case "message-input.dictation-cancel":
      return "dictation-cancel";
    case "message-input.voice-toggle":
      return "voice-toggle";
    case "message-input.voice-mute-toggle":
      return "voice-mute-toggle";
    default:
      return null;
  }
}

interface ImageAttachmentPillProps {
  attachment: Extract<ComposerAttachment, { kind: "image" }>;
  index: number;
  disabled: boolean;
  onOpen: (attachment: ComposerAttachment) => void;
  onRemove: (index: number) => void;
  openLabel: string;
  removeLabel: string;
}

function ImageAttachmentPill({
  attachment,
  index,
  disabled,
  onOpen,
  onRemove,
  openLabel,
  removeLabel,
}: ImageAttachmentPillProps) {
  const handleOpen = useCallback(() => {
    onOpen(attachment);
  }, [onOpen, attachment]);
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [onRemove, index]);
  return (
    <AttachmentPill
      testID="composer-image-attachment-pill"
      onOpen={handleOpen}
      onRemove={handleRemove}
      openAccessibilityLabel={openLabel}
      removeAccessibilityLabel={removeLabel}
      disabled={disabled}
    >
      <AttachmentThumbnail metadata={attachment.metadata} />
    </AttachmentPill>
  );
}

interface GithubAttachmentPillProps {
  attachment: Extract<
    ComposerAttachment,
    { kind: "forge_change_request" | "forge_issue" | "github_pr" | "github_issue" }
  >;
  index: number;
  disabled: boolean;
  onOpen: (attachment: ComposerAttachment) => void;
  onRemove: (index: number) => void;
  openLabel: (kind: string, numberLabel: string) => string;
  removeLabel: (kind: string, numberLabel: string) => string;
}

function GithubAttachmentPill({
  attachment,
  index,
  disabled,
  onOpen,
  onRemove,
  openLabel,
  removeLabel,
}: GithubAttachmentPillProps) {
  const item = attachment.item;
  const presentation = getForgePresentation(item.forge ?? "github");
  const isChangeRequest = item.kind === "change_request";
  const kindLabel = isChangeRequest ? presentation.changeRequestAbbrev : "issue";
  const subtitleKind = isChangeRequest ? presentation.changeRequestAbbrev : "Issue";
  const numberPrefix = isChangeRequest ? presentation.numberPrefix : presentation.issueNumberPrefix;
  const handleOpen = useCallback(() => {
    onOpen(attachment);
  }, [onOpen, attachment]);
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [onRemove, index]);
  return (
    <AttachmentPill
      testID="composer-github-attachment-pill"
      onOpen={handleOpen}
      onRemove={handleRemove}
      openAccessibilityLabel={openLabel(kindLabel, `${numberPrefix}${item.number}`)}
      removeAccessibilityLabel={removeLabel(kindLabel, `${numberPrefix}${item.number}`)}
      disabled={disabled}
    >
      <AttachmentLabel
        icon={isChangeRequest ? githubPrPillIcon : githubIssuePillIcon}
        title={item.title}
        subtitle={`${subtitleKind} ${numberPrefix}${item.number}`}
      />
    </AttachmentPill>
  );
}

interface FileAttachmentPillProps {
  attachment: Extract<ComposerAttachment, { kind: "file" }>;
  index: number;
  disabled: boolean;
  onRemove: (index: number) => void;
  removeLabel: string;
}

function FileAttachmentPill({
  attachment,
  index,
  disabled,
  onRemove,
  removeLabel,
}: FileAttachmentPillProps) {
  const { t } = useTranslation();
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [onRemove, index]);
  const fileName = attachment.attachment.fileName;
  return (
    <AttachmentPill
      testID="composer-file-attachment-pill"
      onOpen={noopCallback}
      onRemove={handleRemove}
      openAccessibilityLabel={fileName}
      removeAccessibilityLabel={removeLabel}
      disabled={disabled}
    >
      <AttachmentLabel
        icon={filePillIcon}
        title={fileName}
        subtitle={getFileTypeLabel(fileName) ?? t("message.attachments.file")}
      />
    </AttachmentPill>
  );
}

interface WorkspaceFileAttachmentPillProps {
  attachment: WorkspaceFileComposerAttachment;
  index: number;
  disabled: boolean;
  onRemove: (index: number) => void;
  removeLabel: string;
}

function WorkspaceFileAttachmentPill({
  attachment,
  index,
  disabled,
  onRemove,
  removeLabel,
}: WorkspaceFileAttachmentPillProps) {
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [index, onRemove]);
  const fileName = attachment.path.split("/").pop() ?? attachment.path;
  return (
    <AttachmentPill
      testID="composer-workspace-file-attachment-pill"
      onOpen={noopCallback}
      onRemove={handleRemove}
      openAccessibilityLabel={fileName}
      removeAccessibilityLabel={removeLabel}
      disabled={disabled}
    >
      <AttachmentLabel
        icon={filePillIcon}
        title={fileName}
        subtitle={getWorkspaceFileAttachmentSubtitle(attachment)}
      />
    </AttachmentPill>
  );
}

interface GithubPickerOptionProps {
  label: string;
  testID: string;
  active: boolean;
  selected: boolean;
  item: ForgeSearchItem;
  onToggle: (item: ForgeSearchItem) => void;
}

function GithubPickerOption({
  label,
  testID,
  active,
  selected,
  item,
  onToggle,
}: GithubPickerOptionProps) {
  const handlePress = useCallback(() => {
    onToggle(item);
  }, [onToggle, item]);
  const leadingSlot = useMemo(
    () =>
      item.kind === "change_request" ? (
        <ThemedGitPullRequest size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
      ) : (
        <ThemedCircleDot size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
      ),
    [item.kind],
  );
  return (
    <ComboboxItem
      testID={testID}
      label={label}
      selected={selected}
      active={active}
      onPress={handlePress}
      leadingSlot={leadingSlot}
    />
  );
}

interface ComposerProps {
  taskCardsInHistory?: boolean;
  agentId: string;
  serverId: string;
  workspaceId?: string | null;
  isPaneFocused: boolean;
  onSubmitMessage?: (payload: MessagePayload) => Promise<void | "deferred">;
  /** External destinations must use the same editor text, attachment selection and upload gate. */
  draftSubmissionRef?: React.Ref<() => MessagePayload | null>;
  onSubmitGoal?: (payload: MessagePayload) => Promise<void | "deferred">;
  onClientSlashCommand?: (command: ClientSlashCommand) => Promise<void>;
  /** When true, the submit button is enabled even without text or images (e.g. external attachment selected). */
  hasExternalContent?: boolean;
  /** When true, the composer can submit even with no text or attachments. */
  allowEmptySubmit?: boolean;
  /** Optional accessibility label for the primary submit button. */
  submitButtonAccessibilityLabel?: string;
  /** Optional testID for the primary submit button. */
  submitButtonTestID?: string;
  submitIcon?: "arrow" | "return";
  /** Externally controlled loading state. When true, disables the submit button. */
  isSubmitLoading?: boolean;
  /** A sent prompt is held until it can start: the text is locked, the pickers stay in place. */
  isSubmitWaiting?: boolean;
  /** When true, waits for pasted forge links to resolve before enabling submit. */
  waitForForgeAutoAttachOnSubmit?: boolean;
  submitBehavior?: "clear" | "preserve-and-lock";
  /** When true, blurs the input immediately when submitting. */
  blurOnSubmit?: boolean;
  textSource: ComposerTextSource;
  onChangeText: (text: string) => void;
  textReplacement: TextReplacement;
  attachments: UserComposerAttachment[];
  attachmentScopeKeys?: readonly string[];
  onOpenWorkspaceAttachment?: (attachment: WorkspaceComposerAttachment) => void;
  onChangeAttachments: (updater: AttachmentListUpdater) => void;
  onForgeChangeRequestDetected?: () => void;
  onForgeChangeRequestAutoAttach?: (item: ForgeSearchItem) => void;
  cwd: string;
  clearDraft: (lifecycle: "sent" | "abandoned") => void;
  /** When true, auto-focuses the text input on web. */
  autoFocus?: boolean;
  /** Changing this value requests focus again while autoFocus remains true. */
  autoFocusKey?: string;
  /** Callback to expose a focus function to parent components (desktop only). */
  onFocusInput?: (focus: () => void) => void;
  /** Draft context for listing commands before an agent exists. Omitted for running agents. */
  commandDraft?: DraftCommandTarget;
  /** Called when a message is about to be sent (any path: keyboard, dictation, queued). */
  onMessageSent?: () => void;
  onComposerHeightChange?: (height: number) => void;
  onAttentionInputFocus?: () => void;
  onAttentionPromptSend?: () => void;
  /** Controlled agent controls rendered in input area (draft flows). */
  agentControls?: DraftAgentControlsProps;
  /** Extra styles merged onto the message input wrapper (e.g. elevated background). */
  inputWrapperStyle?: import("react-native").ViewStyle;
  /** Vorton parents retain their original keyboard positioning. */
  externalKeyboardShift?: boolean;
  /** Optional panel/container layout breakpoint. Defaults to the screen breakpoint. */
  isCompactLayout?: boolean;
  /**
   * What this composer is for. Terminal drops the chat-agent affordances and
   * uses the terminal font; see `@/composer/input-mode`. Callers set the mode
   * and nothing else — never branch on it at the call site.
   */
  inputMode?: ComposerInputMode;
  /** Renders the current text as static text on the same surface, for content there is nothing to type into. */
  readOnly?: boolean;
  /** Replaces the submit icon with this label, still inside the composer's own toolbar row. */
  submitLabel?: string;
  /** Overrides the mode's default placeholder, for text only the caller can build. */
  placeholder?: string;
  /**
   * The host that also lays out the dock and chrome shares this session so its
   * fullscreen state and the composer's agree. Defaults to the tab's session for
   * `inputMode`.
   */
  editingSession?: ComposerEditingSession;
}

const StableMessageInput = memo(MessageInput);

interface ComposerAutocompleteHandle {
  onKeyPress: (event: ComposerKeyPressEvent) => boolean;
}

function ComposerAutocompleteBinding({
  text,
  cursor,
  recall,
  configuration,
  inputRef,
  children,
  anchorStyle,
  show,
  ref,
}: {
  text: ComposerTextSource;
  cursor: StoreApi<number>;
  recall: ComposerRecall;
  configuration: Omit<
    Parameters<typeof useAgentAutocomplete>[0],
    "userInput" | "cursorIndex" | "onAutocompleteApplied"
  >;
  inputRef: React.RefObject<MessageInputRef | null>;
  children: React.ReactNode;
  anchorStyle: React.ComponentProps<typeof View>["style"];
  show: boolean;
  ref: React.Ref<ComposerAutocompleteHandle>;
}) {
  const userInput = useSyncExternalStore(text.subscribe, text.getSnapshot, text.getSnapshot);
  const cursorIndex = useStore(cursor);
  const autocomplete = useAgentAutocomplete({
    ...configuration,
    userInput,
    cursorIndex: Math.min(cursorIndex, userInput.length),
    onAutocompleteApplied: () => inputRef.current?.focus(),
  });
  // A recalled message is sent as is; its leading `/command` must not open the picker.
  const isShown = show && !recall.isShowing(userInput);
  const handleKeyPress = autocomplete.onKeyPress;
  useImperativeHandle(ref, () => ({ onKeyPress: (event) => isShown && handleKeyPress(event) }), [
    isShown,
    handleKeyPress,
  ]);
  const selectOption = autocomplete.onSelectOption;
  const onSelect = useCallback(
    (option: AutocompleteOption) => selectOption(option, inputRef.current?.getInputSnapshot()),
    [selectOption, inputRef],
  );
  return (
    <ComposerAutocomplete
      visible={autocomplete.isVisible && isShown}
      anchorStyle={anchorStyle}
      options={autocomplete.options}
      selectedIndex={autocomplete.selectedIndex}
      onSelect={onSelect}
      isLoading={autocomplete.isLoading}
      errorMessage={autocomplete.errorMessage}
      loadingText={autocomplete.loadingText}
      emptyText={autocomplete.emptyText}
    >
      {children}
    </ComposerAutocomplete>
  );
}

function ComposerForgeBinding({
  text,
  configuration,
  ref,
  onResolvingChange,
}: {
  text: ComposerTextSource;
  configuration: Omit<Parameters<typeof useComposerForgeAutoAttach>[0], "text">;
  ref: React.Ref<ReturnType<typeof useComposerForgeAutoAttach>>;
  onResolvingChange: (resolving: boolean) => void;
}) {
  const value = useSyncExternalStore(text.subscribe, text.getSnapshot, text.getSnapshot);
  const binding = useComposerForgeAutoAttach({ ...configuration, text: value });
  useImperativeHandle(ref, () => binding, [binding]);
  useLayoutEffect(
    () => onResolvingChange(binding.isResolving),
    [binding.isResolving, onResolvingChange],
  );
  return null;
}

interface ComposerCancelButtonProps {
  buttonIconSize: number;
  cancelButtonStyle: (object | undefined)[];
  handleCancelAgent: () => void;
  isConnected: boolean;
  isCancellingAgent: boolean;
  agentInterruptKeys: ReturnType<typeof useShortcutKeys>;
  t: TFunction;
}

function ComposerCancelButton({
  buttonIconSize,
  cancelButtonStyle,
  handleCancelAgent,
  isConnected,
  isCancellingAgent,
  agentInterruptKeys,
  t,
}: ComposerCancelButtonProps) {
  const accessibilityLabel = isCancellingAgent
    ? t("composer.cancel.cancelingAgent")
    : t("composer.cancel.stopAgent");
  const icon = isCancellingAgent ? (
    <LoadingSpinner size="small" color="white" prominent />
  ) : (
    <Square size={buttonIconSize} color="white" fill="white" />
  );
  const shortcutNode = agentInterruptKeys ? <Shortcut chord={agentInterruptKeys} /> : null;
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        onPress={handleCancelAgent}
        disabled={!isConnected || isCancellingAgent}
        accessibilityLabel={accessibilityLabel}
        accessibilityRole="button"
        style={cancelButtonStyle}
      >
        {icon}
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <View style={styles.tooltipRow}>
          <Text style={styles.tooltipText}>{t("composer.cancel.interrupt")}</Text>
          {shortcutNode}
        </View>
      </TooltipContent>
    </Tooltip>
  );
}

interface ComposerVoiceModeButtonProps {
  buttonIconSize: number;
  handleToggleRealtimeVoice: () => void;
  isConnected: boolean;
  isVoiceSwitching: boolean;
  realtimeVoiceButtonStyle: (
    state: PressableStateCallbackType & { hovered?: boolean },
  ) => (object | undefined)[];
  voiceToggleKeys: ReturnType<typeof useShortcutKeys>;
  t: TFunction;
}

interface ComposerRightControlsSlotProps extends ComposerVoiceModeButtonProps {
  isVoiceModeForAgent: boolean;
  hasAgent: boolean;
  isAgentRunning: boolean;
  hasSendableContent: boolean;
  isCompact: boolean;
  showVoice: boolean;
}

function ComposerRightControlsSlot({
  isVoiceModeForAgent,
  hasAgent,
  isAgentRunning,
  hasSendableContent,
  isCompact,
  showVoice,
  ...voiceProps
}: ComposerRightControlsSlotProps) {
  const hideVoiceForCompactInput = isCompact && hasSendableContent;
  const showVoiceModeButton =
    showVoice && !isVoiceModeForAgent && hasAgent && !isAgentRunning && !hideVoiceForCompactInput;
  if (!showVoiceModeButton) return null;
  return (
    <View style={styles.rightControls}>
      <ComposerVoiceModeButton {...voiceProps} />
    </View>
  );
}

function ComposerVoiceModeButton({
  buttonIconSize,
  handleToggleRealtimeVoice,
  isConnected,
  isVoiceSwitching,
  realtimeVoiceButtonStyle,
  voiceToggleKeys,
  t,
}: ComposerVoiceModeButtonProps) {
  const shortcutNode = voiceToggleKeys ? <Shortcut chord={voiceToggleKeys} /> : null;
  const renderTriggerContent = useCallback(() => {
    if (isVoiceSwitching) {
      return <LoadingSpinner size="small" color="white" prominent />;
    }
    return <ThemedAudioLines size={buttonIconSize} uniProps={iconInheritedColorMapping} />;
  }, [buttonIconSize, isVoiceSwitching]);
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        onPress={handleToggleRealtimeVoice}
        disabled={!isConnected || isVoiceSwitching}
        accessibilityLabel={t("composer.voice.enableVoiceMode")}
        accessibilityRole="button"
        style={realtimeVoiceButtonStyle}
      >
        {renderTriggerContent}
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <View style={styles.tooltipRow}>
          <Text style={styles.tooltipText}>{t("composer.voice.voiceMode")}</Text>
          {shortcutNode}
        </View>
      </TooltipContent>
    </Tooltip>
  );
}

export function Composer({ isPaneFocused, ...props }: ComposerProps) {
  // A compact overlay panel (agent list, explorer) covers the pane without taking its
  // focus. The composer gives up input from the moment the user asks for the panel,
  // not when its motion settles, so the exit action and autocomplete never race it.
  // Pane focus stays put, so the keyboard the panel dismisses is a blur in the
  // user's own pane: closing the panel does not bring focus back.
  const isCompact = useIsCompactFormFactor();
  const overlayPanelRequested = usePanelStore((state) => state.mobilePanel.target !== "agent");
  const coveredByOverlayPanel = isCompact && overlayPanelRequested;
  return (
    <ComposerKeyboardScopeProvider
      isPaneFocused={isPaneFocused}
      isActiveComposer={isPaneFocused && !coveredByOverlayPanel}
    >
      <RenderProfile id="ComposerContent">
        <ComposerContent {...props} />
      </RenderProfile>
    </ComposerKeyboardScopeProvider>
  );
}

type ComposerContentProps = Omit<ComposerProps, "isPaneFocused">;

const ComposerContent = memo(ComposerContentImpl);

// oxlint-disable-next-line complexity
function ComposerContentImpl({
  taskCardsInHistory = false,
  agentId,
  serverId,
  workspaceId,
  onSubmitMessage,
  draftSubmissionRef,
  onSubmitGoal,
  onClientSlashCommand,
  hasExternalContent = false,
  allowEmptySubmit = false,
  submitButtonAccessibilityLabel,
  submitButtonTestID,
  submitIcon = "arrow",
  isSubmitLoading = false,
  isSubmitWaiting,
  waitForForgeAutoAttachOnSubmit = false,
  submitBehavior = "clear",
  blurOnSubmit = false,
  textSource,
  onChangeText,
  textReplacement,
  attachments,
  attachmentScopeKeys = EMPTY_ATTACHMENT_SCOPE_KEYS,
  onOpenWorkspaceAttachment,
  onChangeAttachments,
  onForgeChangeRequestDetected,
  onForgeChangeRequestAutoAttach,
  cwd,
  clearDraft,
  autoFocus = false,
  autoFocusKey,
  onFocusInput,
  commandDraft,
  onMessageSent,
  onComposerHeightChange,
  onAttentionInputFocus,
  onAttentionPromptSend,
  agentControls,
  inputWrapperStyle,
  externalKeyboardShift,
  isCompactLayout: isCompactLayoutOverride,
  inputMode = "chat",
  editingSession: providedEditingSession,
  readOnly = false,
  submitLabel,
  placeholder,
}: ComposerContentProps) {
  const mode = resolveComposerInputMode(inputMode);
  const { t } = useTranslation();
  const touch = useVortonTouch();
  const buttonIconSize = resolveComposerButtonIconSize(touch);
  const client = useHostRuntimeClient(serverId);
  const [goalDetailsOpen, setGoalDetailsOpen] = useState(false);
  const openGoalDetails = useCallback(() => setGoalDetailsOpen(true), []);
  const closeGoalDetails = useCallback(() => setGoalDetailsOpen(false), []);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const agentDirectoryStatus = useHostRuntimeAgentDirectoryStatus(serverId);
  const toast = useToast();
  const toastErrorRef = useRef(toast.error);
  toastErrorRef.current = toast.error;
  const reportActionError = useReportActionError();
  const voice = useVoiceOptional();
  const voiceToggleKeys = useShortcutKeys("voice-toggle");
  const agentInterruptKeys = useShortcutKeys("agent-interrupt");
  const isDictationReady = useIsDictationReady({
    serverId,
    isConnected,
    agentDirectoryStatus,
  });

  const { settings: appSettings } = useAppSettings();

  const agentState = useSessionStore(useShallow(buildAgentStateSelector(serverId, agentId)));

  const isCompactFormFactor = useIsCompactFormFactor();
  const isCompactLayout = resolveCompactLayout(isCompactLayoutOverride, isCompactFormFactor);
  const isDesktopWebBreakpoint = resolveIsDesktopWebBreakpoint(isCompactFormFactor);
  const hasFinePointer = useHasFinePointer();
  const isDesktopLayout = resolveIsDesktopWebBreakpoint(isCompactLayout);
  const messagePlaceholder = resolveMessagePlaceholder(inputMode, isDesktopLayout, t, placeholder);
  const hasText = useSyncExternalStore(
    textSource.subscribe,
    () => textSource.getSnapshot().trim().length > 0,
    () => textSource.getSnapshot().trim().length > 0,
  );
  const workspaceAttachments = useWorkspaceAttachmentsForScopes(attachmentScopeKeys);
  const {
    selectedAttachments,
    buildOutgoingAttachments,
    removeAttachment,
    openAttachment,
    beginSubmit,
    clearSentAttachments,
    completeSubmit,
    resetSuppression,
  } = composerWorkspaceAttachment.useBinding({
    normalAttachments: attachments,
    workspaceAttachments,
    onOpenWorkspaceAttachment,
  });
  const setSelectedAttachments = onChangeAttachments;
  const checkoutStatusQuery = useCheckoutStatusQuery({ serverId, cwd });
  const supportsForgeSearch = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.forgeSearch === true,
  );
  const supportsMessageQueue = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.durableMessageQueue === true,
  );
  const supportsOwnerCommand = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.ownerCommand === true,
  );
  const forgeAutoAttachRef = useRef<ReturnType<typeof useComposerForgeAutoAttach>>(null);
  const [isForgeResolving, setIsForgeResolving] = useState(false);
  const forgeConfiguration = useMemo(
    () => ({
      remoteUrl: resolveCheckoutRemoteUrl(checkoutStatusQuery.status),
      attachments,
      client,
      isConnected,
      serverId,
      cwd,
      supportsForgeSearch,
      setAttachments: setSelectedAttachments,
      onChangeRequestDetected: onForgeChangeRequestDetected,
      onChangeRequestAdded: onForgeChangeRequestAutoAttach,
    }),
    [
      checkoutStatusQuery.status,
      attachments,
      client,
      isConnected,
      serverId,
      cwd,
      supportsForgeSearch,
      setSelectedAttachments,
      onForgeChangeRequestDetected,
      onForgeChangeRequestAutoAttach,
    ],
  );
  const cursor = useMemo(() => createStore<number>(() => 0), []);
  const cursorPublication = useMemo(
    () => new AfterPaintPublication<number>((position) => cursor.setState(position)),
    [cursor],
  );
  useEffect(() => () => cursorPublication.cancel(), [cursorPublication]);
  const autocompleteRef = useRef<ComposerAutocompleteHandle>(null);
  const recall = useMemo(() => new ComposerRecall(), []);
  const [isProcessing, setIsProcessing] = useState(false);
  const [pendingFiles, setPendingFiles] = useState<PendingFileAttachment[]>([]);
  const nextPendingFileId = useRef(0);
  const isUploadingFile = pendingFiles.length > 0;
  const [pendingNativeImagePastes, setPendingNativeImagePastes] = useState(0);
  const editingSession = useComposerEditingSession(inputMode, providedEditingSession);
  const isFullscreen = useComposerFullscreen(editingSession);
  const [sendFailure, setSendFailure] = useState<{
    message: string;
    refusal?: NativeSessionRefusal;
  } | null>(null);
  const sendError = sendFailure?.message ?? null;
  const setSendError = useCallback(
    (message: string | null, refusal?: NativeSessionRefusal) =>
      setSendFailure(message === null ? null : { message, refusal }),
    [],
  );
  const [uncertainCommand, setUncertainCommand] = useState<{ serverId: string; agentId: string }>();
  const commandOutcomeUnknown =
    uncertainCommand?.serverId === serverId && uncertainCommand.agentId === agentId;
  // When this composer last queued a message; cleared by every new submit and by any send
  // error, so the queued confirmation only ever describes the send that produced it (#720).
  const [queuedAt, setQueuedAt] = useState<number | null>(null);
  useEffect(() => {
    if (sendError) setQueuedAt(null);
  }, [sendError]);
  const clearSendError = useCallback(() => setSendError(null), [setSendError]);
  useResetOnReconnect(serverId, clearSendError);
  // A host rejection stays visible until the owner edits the draft it describes.
  // The thread's draft key, as the agent panel's draft uses it.
  const ownerCommandDraftKey = agentId ? buildDraftStoreKey({ serverId, agentId }) : undefined;
  const ownerCommandIntent = useOwnerCommandIntent(textSource, ownerCommandDraftKey);
  const ownerCommandTarget = useOwnerCommandTarget(serverId);
  const editUserInput = useCallback(
    (text: string) => {
      setSendError(null);
      onChangeText(text);
    },
    [onChangeText, setSendError],
  );
  const [isMessageInputFocused, setIsMessageInputFocused] = useState(false);
  const [isGithubPickerOpen, setIsGithubPickerOpen] = useState(false);
  const [githubSearchQuery, setGithubSearchQuery] = useState("");
  const [lightboxMetadata, setLightboxMetadata] = useState<AttachmentMetadata | null>(null);
  const attachButtonRef = useRef<View | null>(null);
  const messageInputRef = useRef<MessageInputRef>(null);
  const pluginAttachments = usePluginAttachmentPicker({
    serverId,
    client,
    connected: isConnected,
    attachments,
    onChangeAttachments: setSelectedAttachments,
    anchorRef: attachButtonRef,
  });
  const pluginClientSlashCommands = usePluginClientSlashCommands({
    serverId,
    workspaceId,
    agentId,
  });

  const configurationRequired = Boolean(
    mode.showAgentControls &&
    agentControls &&
    !newThreadConfigurationReady({
      selectedProfileId: agentControls.selectedProfileId,
      selectedProvider: agentControls.selectedProvider,
      availableProviders: agentControls.modelSelectorProviders.map((entry) => entry.id),
    }),
  );
  const submitDisabledReason = configurationRequired
    ? "Select a configuration before submitting."
    : undefined;
  const isComposerLocked = resolveIsComposerLocked(submitBehavior, isSubmitLoading);
  const keyboardHandlerIdRef = useRef(
    `message-input:${serverId}:${agentId}:${Math.random().toString(36).slice(2)}`,
  );

  const replaceUserInput = useCallback(
    (text: string, selection?: { start: number; end: number }) => {
      if (messageInputRef.current) {
        messageInputRef.current.replaceText(text, selection);
        return;
      }
      onChangeText(text);
    },
    [onChangeText],
  );

  const runClientSlashCommand = useCallback(
    (command: ClientSlashCommand): boolean => {
      if (command.execution !== "immediate" || !onClientSlashCommand) {
        return false;
      }

      if (blurOnSubmit) {
        messageInputRef.current?.blur();
      }
      clearDraft("sent");
      replaceUserInput("");
      setSelectedAttachments([]);
      resetSuppression();
      setSendError(null);
      setIsProcessing(true);
      void onClientSlashCommand(command)
        .catch((error) => {
          console.error("[Composer] Failed to run client slash command:", error);
          reportActionError(error);
        })
        .finally(() => {
          setIsProcessing(false);
        });
      return true;
    },
    [
      blurOnSubmit,
      clearDraft,
      onClientSlashCommand,
      reportActionError,
      resetSuppression,
      setSelectedAttachments,
      replaceUserInput,
      setSendError,
    ],
  );

  const runOwnerCommand = useCallback(
    (command: string, submittedText: string, origin?: "reply"): boolean => {
      if (!client || !agentId) return false;
      if (blurOnSubmit) messageInputRef.current?.blur();
      clearDraft("sent");
      replaceUserInput("");
      resetSuppression();
      setSendError(null);
      setIsProcessing(true);
      setUncertainCommand(undefined);
      const submissionKey =
        client.getLastServerInfoMessage()?.features?.ownerCommandSubmissionKey === true
          ? crypto.randomUUID()
          : undefined;
      // A refused command returns to the input, so the owner can send it another way. A
      // reply's command put back is still the reply's.
      const refuse = (message: string) => {
        if (textSource.getSnapshot() === "") {
          replaceUserInput(submittedText);
          if (origin === "reply") ownerCommandIntent.noteEditFirst(submittedText);
        }
        setSendError(message);
      };
      const run = async () => {
        try {
          const result = await client.runOwnerCommand(
            agentId,
            command,
            undefined,
            submissionKey,
            origin ? { origin } : undefined,
          );
          if (!result.accepted) refuse(result.error ?? "The command could not be run.");
        } catch (error) {
          if (isRequestOutcomeUnknown(error)) {
            setUncertainCommand({ serverId, agentId });
            return;
          }
          refuse(error instanceof Error ? toErrorMessage(error) : "The command could not be run.");
        } finally {
          setIsProcessing(false);
        }
      };
      void run();
      return true;
    },
    [
      agentId,
      blurOnSubmit,
      clearDraft,
      client,
      ownerCommandIntent,
      replaceUserInput,
      resetSuppression,
      serverId,
      setSendError,
      textSource,
    ],
  );

  const runPluginClientSlashCommand = useCallback(
    (resolved: { command: (typeof pluginClientSlashCommands)[number]; args: string }): boolean => {
      if (blurOnSubmit) messageInputRef.current?.blur();
      clearDraft("sent");
      replaceUserInput("");
      setSelectedAttachments([]);
      resetSuppression();
      setSendError(null);
      executePluginClientSlashCommand({
        command: resolved.command,
        args: resolved.args,
        onError(error) {
          console.error("[Composer] Failed to run plugin client slash command:", error);
          reportActionError(error);
        },
      });
      return true;
    },
    [
      blurOnSubmit,
      clearDraft,
      replaceUserInput,
      reportActionError,
      resetSuppression,
      setSelectedAttachments,
      setSendError,
    ],
  );

  const { pickImages } = useImageAttachmentPicker();
  const { pickFiles } = useFilePicker();
  const agentIdRef = useRef(agentId);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const sendAgentMessageRef = useRef<
    | ((
        agentId: string,
        text: string,
        attachments: ComposerAttachment[],
        activeTurnBehavior: "interrupt" | "steer",
        clientMessageId?: string,
      ) => Promise<void>)
    | null
  >(null);
  const onSubmitMessageRef = useRef(onSubmitMessage);

  const addImages = useCallback(
    (images: ImageAttachment[]) => {
      setSelectedAttachments((prev) => [
        ...prev,
        ...images.map((metadata) => ({ kind: "image" as const, metadata })),
      ]);
    },
    [setSelectedAttachments],
  );

  const addFiles = useCallback(
    (files: UserComposerAttachment[]) => {
      setSelectedAttachments((prev) => [...prev, ...files]);
    },
    [setSelectedAttachments],
  );

  const focusInput = useCallback(() => {
    if (isNative) return;
    focusWithRetries({
      focus: () => messageInputRef.current?.focus(),
      isFocused: () => {
        const el = messageInputRef.current?.getNativeElement?.() ?? null;
        return el != null && document.activeElement === el;
      },
    });
  }, []);

  const handleWorkspaceFileDropped = useCallback(
    (payload: WorkspaceFileDragPayload) => {
      if (!workspaceId) {
        return;
      }
      const attachment = resolveWorkspaceFileDrop({ payload, serverId, workspaceId });
      if (!attachment) {
        return;
      }
      setSelectedAttachments((current) => appendWorkspaceFileAttachment(current, attachment));
      focusInput();
    },
    [focusInput, serverId, setSelectedAttachments, workspaceId],
  );

  useEffect(() => {
    onFocusInput?.(focusInput);
  }, [focusInput, onFocusInput]);

  const submitMessage = useCallback(
    async (text: string, submitAttachments: ComposerAttachment[], clientMessageId?: string) => {
      onMessageSent?.();
      if (onSubmitMessageRef.current) {
        return onSubmitMessageRef.current({ text, attachments: submitAttachments, cwd });
      }
      if (!sendAgentMessageRef.current) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      await sendAgentMessageRef.current(
        agentIdRef.current,
        text,
        submitAttachments,
        "steer",
        clientMessageId,
      );
    },
    [cwd, onMessageSent, t],
  );

  useEffect(() => {
    agentIdRef.current = agentId;
  }, [agentId]);

  useEffect(() => {
    sendAgentMessageRef.current = async (
      targetAgentId: string,
      text: string,
      sendAttachments: ComposerAttachment[],
      activeTurnBehavior: "interrupt" | "steer",
      clientMessageId?: string,
    ) => {
      if (!client) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      await dispatchComposerAgentMessage({
        client,
        agentId: targetAgentId,
        text,
        attachments: sendAttachments,
        attachmentSubmitFormat: resolveComposerAttachmentSubmitFormat({
          supportsForgeAttachments: supportsForgeSearch,
        }),
        encodeImages,
        submission: createMessageSubmissionWriter(serverId),
        activeTurnBehavior,
        clientMessageId,
        activeTurnId:
          activeTurnBehavior === "steer"
            ? (selectAgentTurnPresentation(
                useSessionStore.getState().sessions[serverId],
                targetAgentId,
              ).turnId ?? undefined)
            : undefined,
      });
      onAttentionPromptSend?.();
    };
  }, [appSettings.sendBehavior, client, onAttentionPromptSend, serverId, supportsForgeSearch, t]);

  useEffect(() => {
    onSubmitMessageRef.current = onSubmitMessage;
  }, [onSubmitMessage]);

  const hasActiveTurn = useSessionStore(
    (state) => selectAgentTurnPresentation(state.sessions[serverId], agentId).isActive,
  );
  // COMPAT(rewindProgress): added 2026-12-19, remove after 2027-06-19 once all supported daemons advertise it.
  const rewind = useSessionStore(
    (state) => selectRewindAgent(state.sessions[serverId], agentId)?.rewind,
  );
  const cancellingTurn = useSessionStore(
    (state) => selectAgentTurnPresentation(state.sessions[serverId], agentId).isCancelling,
  );
  const isCancellingAgent = cancellingTurn || Boolean(rewind?.stopping);
  const isAgentRunning = hasActiveTurn || Boolean(rewind);

  const activeSendBehavior = "queue";
  const hasAgent = agentState.status !== null;

  const queueMessage = useCallback(
    async (queuedMessage: string, queuedAttachments: ComposerAttachment[]) => {
      if (!queuedMessage.trim() && queuedAttachments.length === 0) return;

      if (!supportsMessageQueue) throw new Error("Update the host to use shared message queues.");
      await commitComposerQueue({
        serverId,
        agentId,
        cwd,
        text: queuedMessage.trim(),
        attachments: queuedAttachments,
      });

      replaceUserInput("");
      setSelectedAttachments([]);
      resetSuppression();
      clearSentAttachments(queuedAttachments);
    },
    [
      agentId,
      serverId,
      cwd,
      supportsMessageQueue,
      clearSentAttachments,
      resetSuppression,
      setSelectedAttachments,
      replaceUserInput,
    ],
  );

  const sendMessageWithContent = useCallback(
    async (
      { text, rawText, forceSend }: Pick<MessagePayload, "text" | "rawText" | "forceSend">,
      outgoingAttachments: ComposerAttachment[],
    ) => {
      // A parent-managed submit reports its own failures; the composer only restores the draft.
      const isParentManagedSubmit = Boolean(onSubmitMessageRef.current);
      setQueuedAt(null);
      const result = await submitAgentInput({
        message: text,
        draftText: rawText,
        attachments: outgoingAttachments,
        hasExternalContent,
        allowEmptySubmit,
        forceSend,
        submitBehavior,
        isAgentRunning,
        // Parent-managed submits are still valid submit paths even when the
        // transport is disconnected, because the parent decides the failure mode.
        canSubmit:
          !configurationRequired &&
          Boolean(sendAgentMessageRef.current || onSubmitMessageRef.current),
        queueMessage: ({ message: queuedText, attachments: queuedAttachments }) => {
          return queueMessage(queuedText, queuedAttachments);
        },
        queueHeldMessage:
          supportsMessageQueue && !isParentManagedSubmit
            ? async ({ message, attachments: heldAttachments }) => {
                await commitComposerQueue({
                  serverId,
                  agentId,
                  cwd,
                  text: message,
                  attachments: heldAttachments,
                });
                clearSentAttachments(heldAttachments);
              }
            : undefined,
        isHostOffline: !isConnected,
        queueOfflineMessage:
          !isParentManagedSubmit && agentId
            ? ({ message, clientMessageId, directSendAttempted }) => {
                useOfflineOutboxStore.getState().enqueueComposerMessage({
                  id: clientMessageId,
                  serverId,
                  agentId,
                  text: message,
                  directSendAttempted,
                });
                clearDraft("sent");
                if (isConnected) {
                  getHostRuntimeStore().scheduleOfflineOutboxRetry(serverId);
                }
              }
            : undefined,
        submitMessage: async ({
          message: submitText,
          attachments: submitAttachments,
          clientMessageId,
        }) => {
          if (submitBehavior !== "preserve-and-lock") {
            beginSubmit(submitAttachments);
          }
          return submitMessage(submitText, submitAttachments, clientMessageId);
        },
        clearDraft,
        setUserInput: replaceUserInput,
        setAttachments: (nextAttachments) => {
          setSelectedAttachments(composerWorkspaceAttachment.userAttachmentsOnly(nextAttachments));
        },
        getUserInput: () => messageInputRef.current?.getText() ?? textSource.getSnapshot(),
        getAttachments: () => attachmentsRef.current,
        setSendError: isParentManagedSubmit ? ignoreSubmitFailure : setSendError,
        reportConnectionError: isParentManagedSubmit ? ignoreSubmitFailure : reportActionError,
        setIsProcessing,
        onSubmitError: (error) => {
          console.error("[AgentInput] Failed to send message:", error);
        },
        failedToSendMessage: t("composer.errors.failedToSend"),
      });
      completeSubmit({
        result,
        outgoingAttachments,
      });
      // A queued send unfolds the Queue card and scrolls to it, so it is not pressed again (#720).
      if (result === "queued") {
        setQueuedAt(Date.now());
        requestQueueReview(serverId, agentId);
        onMessageSent?.();
      }
    },
    [
      agentId,
      allowEmptySubmit,
      configurationRequired,
      beginSubmit,
      clearDraft,
      completeSubmit,
      clearSentAttachments,
      cwd,
      supportsMessageQueue,
      hasExternalContent,
      isAgentRunning,
      isConnected,
      onMessageSent,
      queueMessage,
      reportActionError,
      setSelectedAttachments,
      setSendError,
      replaceUserInput,
      submitBehavior,
      serverId,
      submitMessage,
      t,
      textSource,
    ],
  );

  const goalSubmissionAttachments = useRef<ComposerAttachment[]>([]);
  const prepareGoalContext = useCallback(async () => {
    const outgoing = buildOutgoingAttachments(attachments);
    const context = splitComposerAttachmentsForSubmit(outgoing, {
      format: resolveComposerAttachmentSubmitFormat({
        supportsForgeAttachments: supportsForgeSearch,
      }),
    });
    const images = await encodeImages(context.images);
    goalSubmissionAttachments.current = outgoing;
    return { images, attachments: context.attachments };
  }, [attachments, buildOutgoingAttachments, supportsForgeSearch]);
  const createDraftGoal = useCallback(
    async (goal: import("@getpaseo/protocol/agent-goals").AgentGoalSetInput) => {
      if (!onSubmitGoal || !goal.objective) throw new Error("A goal objective is required.");
      await onSubmitGoal({
        text: goal.objective,
        goal,
        attachments: buildOutgoingAttachments(attachments),
        cwd,
      });
    },
    [onSubmitGoal, attachments, buildOutgoingAttachments, cwd],
  );
  const goalControl = useAgentGoal(serverId, agentId, {
    config: commandDraft?.status === "ready" ? commandDraft.config : undefined,
    create: onSubmitGoal ? createDraftGoal : undefined,
    context: prepareGoalContext,
  });
  const clearGoalDraft = useCallback(
    (submittedDraft: string) => {
      // A new workspace owns cleanup and can still be awaiting a destination choice.
      if (submitBehavior === "preserve-and-lock") return;
      if (textSource.getSnapshot() === submittedDraft) replaceUserInput("");
      const sent = goalSubmissionAttachments.current;
      setSelectedAttachments((current) =>
        current.filter((attachment) => !sent.includes(attachment)),
      );
      clearSentAttachments(sent);
      goalSubmissionAttachments.current = [];
    },
    [replaceUserInput, textSource, setSelectedAttachments, clearSentAttachments, submitBehavior],
  );

  /** True when the text was a command and is handled: run, or waiting on the owner's answer. */
  const runConfirmedOwnerCommand = useCallback(
    (command: string, text: string, origin?: "reply") => {
      if (!runOwnerCommand(command, text, origin)) setSendError("The command could not be run.");
    },
    [runOwnerCommand, setSendError],
  );
  // The queue gesture clears the box before the question is answered.
  const restoreDeclinedOwnerCommand = useCallback(
    (text: string, origin?: "reply") => {
      if (textSource.getSnapshot() !== "") return;
      replaceUserInput(text);
      if (origin === "reply") ownerCommandIntent.noteEditFirst(text);
    },
    [ownerCommandIntent, replaceUserInput, textSource],
  );
  // Run on a block in the agent's reply: the message box and its draft stay as the owner left
  // them, and a refusal is reported here.
  const runReplyOwnerCommand = useCallback(
    (command: string) => {
      const refuse = (message: string) => setSendError(message);
      if (!client || !agentId) {
        refuse("The command could not be run.");
        return;
      }
      setSendError(null);
      setUncertainCommand(undefined);
      const submissionKey =
        client.getLastServerInfoMessage()?.features?.ownerCommandSubmissionKey === true
          ? crypto.randomUUID()
          : undefined;
      const run = async () => {
        try {
          const result = await client.runOwnerCommand(agentId, command, submissionKey, undefined, {
            origin: "reply",
          });
          if (!result.accepted) refuse(result.error ?? "The command could not be run.");
        } catch (error) {
          // The server may have run it: say so, as for a "!" line, rather than report a refusal.
          if (isRequestOutcomeUnknown(error)) {
            setUncertainCommand({ serverId, agentId });
            return;
          }
          refuse(error instanceof Error ? toErrorMessage(error) : "The command could not be run.");
        }
      };
      void run();
    },
    [agentId, client, serverId, setSendError],
  );
  // Edit first: the command goes in the empty box after a "!". It was put there, not typed, so
  // sending it asks again.
  const editReplyOwnerCommand = useCallback(
    (command: string) => {
      if (textSource.getSnapshot().trim() !== "") return;
      // "! " and not "!": a command that starts with "[" would otherwise read as an image.
      const text = `! ${command}`;
      replaceUserInput(text, { start: text.length, end: text.length });
      // Changed or not, it is still mostly the agent's text, and is asked about as a reply's
      // until the box is emptied.
      ownerCommandIntent.noteEditFirst(text);
      messageInputRef.current?.focus();
    },
    [ownerCommandIntent, replaceUserInput, textSource],
  );
  const {
    ask: askBeforeOwnerCommand,
    askReply: askBeforeReplyOwnerCommand,
    sheet: ownerCommandSheet,
  } = useOwnerCommandConfirmation({
    target: ownerCommandTarget,
    folder: cwd || undefined,
    thread: hasAgent ? agentId : undefined,
    run: runConfirmedOwnerCommand,
    declined: restoreDeclinedOwnerCommand,
    runReply: runReplyOwnerCommand,
    edit: editReplyOwnerCommand,
    canEdit: !hasText,
  });
  // The thread's replies offer Run only while this box is here to ask.
  useEffect(() => {
    if (!supportsOwnerCommand || !hasAgent) return undefined;
    return editingSession.attachCommandAsker(askBeforeReplyOwnerCommand);
  }, [askBeforeReplyOwnerCommand, editingSession, hasAgent, supportsOwnerCommand]);
  const submitOwnerCommand = useCallback(
    (payload: MessagePayload, hasAttachments: boolean, gesture: "send" | "queue"): boolean => {
      const { text, typed } = ownerCommandSubmission(payload, ownerCommandIntent.typedAsCommand);
      const decision = decideOwnerCommand({
        text,
        hasAttachments,
        supported: supportsOwnerCommand && hasAgent,
        typed,
        gesture,
      });
      if (decision.action === "message") return false;
      if (ownerCommandIntent.fromEditFirst(text)) {
        askBeforeReplyOwnerCommand(decision.command, text);
        return true;
      }
      if (decision.action === "run") return runOwnerCommand(decision.command, text);
      askBeforeOwnerCommand(decision.command, text);
      return true;
    },
    [
      askBeforeOwnerCommand,
      askBeforeReplyOwnerCommand,
      hasAgent,
      ownerCommandIntent,
      runOwnerCommand,
      supportsOwnerCommand,
    ],
  );

  const handleSubmit = useCallback(
    (payload: MessagePayload) => {
      const outgoingAttachments = buildOutgoingAttachments(attachments);
      const clientSlashCommand = resolveClientSlashCommand({
        text: payload.text,
        hasAttachments: outgoingAttachments.length > 0,
      });
      if (clientSlashCommand && runClientSlashCommand(clientSlashCommand)) {
        return;
      }
      const pluginSlashCommand = resolvePluginClientSlashCommand({
        text: payload.text,
        hasAttachments: outgoingAttachments.length > 0,
        commands: pluginClientSlashCommands,
      });
      if (pluginSlashCommand && runPluginClientSlashCommand(pluginSlashCommand)) return;
      if (submitOwnerCommand(payload, outgoingAttachments.length > 0, "send")) return;

      if (blurOnSubmit) {
        messageInputRef.current?.blur();
      }
      void sendMessageWithContent(payload, outgoingAttachments);
    },
    [
      attachments,
      blurOnSubmit,
      buildOutgoingAttachments,
      runClientSlashCommand,
      pluginClientSlashCommands,
      runPluginClientSlashCommand,
      sendMessageWithContent,
      submitOwnerCommand,
    ],
  );

  const handlePickImage = useCallback(async () => {
    const newImages = await pickAndPersistImages({
      pickImages,
      persister: composerImageAttachmentPersister,
    });
    if (newImages.length === 0) return;
    addImages(newImages);
  }, [addImages, pickImages]);

  const handlePasteImage = useCallback(async () => {
    try {
      const newImages = await pickAndPersistImages({
        pickImages: async () => {
          const image = await readClipboardImage(Clipboard);
          return image ? [image] : null;
        },
        persister: composerImageAttachmentPersister,
      });
      if (newImages.length === 0) {
        toastErrorRef.current(t("composer.errors.noClipboardImage"));
        return;
      }
      addImages(newImages);
    } catch (error) {
      console.error("[Composer] Failed to paste clipboard image:", error);
      toastErrorRef.current(t("composer.errors.pasteImageFailed"));
    }
  }, [addImages, t]);

  const handleNativePasteImages = useCallback(
    (files: readonly NativePastedFile[]) => {
      setPendingNativeImagePastes((pending) => pending + 1);
      void pickAndPersistImages({
        pickImages: async () => normalizeNativePastedImages(files),
        persister: composerImageAttachmentPersister,
      })
        .then((newImages) => {
          if (newImages.length > 0) {
            addImages(newImages);
          }
          return undefined;
        })
        .catch((error) => {
          console.error("[Composer] Failed to persist pasted image:", error);
          toastErrorRef.current(t("composer.errors.pasteImageFailed"));
        })
        .finally(() => {
          setPendingNativeImagePastes((pending) => Math.max(0, pending - 1));
        });
    },
    [addImages, t],
  );

  const uploadSelectedFiles = useCallback(
    async (files: SelectedFile[]) => {
      if (files.length === 0) return;
      if (!client) {
        toastErrorRef.current(t("composer.errors.daemonClientDisconnected"));
        return;
      }

      const placeholders = files.map((file) => ({ id: nextPendingFileId.current++, file }));
      setPendingFiles((pending) => [...pending, ...placeholders]);
      try {
        const uploaded = await uploadFileAttachments({ client, files, serverId });
        addFiles(uploaded);
      } catch (error) {
        console.error("[Composer] Failed to upload file:", error);
        toastErrorRef.current(
          error instanceof Error ? toErrorMessage(error) : t("composer.errors.uploadFailed"),
        );
      } finally {
        setPendingFiles((pending) => pending.filter((entry) => !placeholders.includes(entry)));
      }
    },
    [addFiles, client, serverId, t],
  );

  const handlePickFile = useCallback(async () => {
    if (!client) {
      toastErrorRef.current(t("composer.errors.daemonClientDisconnected"));
      return;
    }
    try {
      const files = await pickFiles();
      if (!files) return;
      await uploadSelectedFiles(files);
    } catch (error) {
      console.error("[Composer] Failed to upload file:", error);
      toastErrorRef.current(
        error instanceof Error ? toErrorMessage(error) : t("composer.errors.uploadFailed"),
      );
    }
  }, [client, pickFiles, t, uploadSelectedFiles]);

  const handleGenericFilesDropped = useCallback(
    async (items: DroppedItem[]) => {
      try {
        const files = droppedItemsToSelectedFiles(items);
        if (files.length === 0) return;
        if (!client || !isConnected) {
          toastErrorRef.current(t("composer.errors.daemonClientDisconnected"));
          return;
        }
        await uploadSelectedFiles(files);
      } catch (error) {
        console.error("[Composer] Failed to upload dropped files:", error);
        toastErrorRef.current(
          error instanceof Error ? toErrorMessage(error) : t("composer.errors.uploadFailed"),
        );
      }
    },
    [client, isConnected, t, uploadSelectedFiles],
  );

  const handleRemoveAttachment = useCallback(
    (index: number) => {
      forgeAutoAttachRef.current?.markForgeAttachmentRemoved(selectedAttachments[index]);
      const didRemoveWorkspaceAttachment = removeAttachment({
        selectedAttachments,
        index,
      });
      if (didRemoveWorkspaceAttachment) {
        return;
      }
      setSelectedAttachments((prev) =>
        removeComposerAttachmentAtIndex({ attachments: prev, index, deleteAttachments }),
      );
    },
    [removeAttachment, selectedAttachments, setSelectedAttachments],
  );

  const handleOpenAttachment = useCallback(
    (attachment: ComposerAttachment) => {
      openComposerAttachment({
        attachment,
        setLightboxMetadata,
        openWorkspaceAttachment: openAttachment,
        openExternalUrl: (url) => {
          void openExternalUrl(url);
        },
      });
    },
    [openAttachment],
  );

  const handleCancelAgent = useCallback(() => {
    const targetAgentId = agentIdRef.current;
    if (rewind) {
      if (client && !rewind.stopping)
        void client
          .cancelAgent(targetAgentId, { rewindId: rewind.id })
          .catch((error) =>
            toastErrorRef.current(resolveErrorMessage(error) || t("rewind.errors.failed")),
          );
      return;
    }
    const cancellation = cancelComposerAgent({
      client,
      agentId: targetAgentId,
      isAgentRunning,
      isCancellingAgent,
      isConnected,
    });
    if (!cancellation) return;
    const requestId = getHostRuntimeStore().beginAgentCancellation(serverId, targetAgentId);
    void cancellation
      .catch((error) => {
        const message = resolveErrorMessage(error);
        if (message && message.trim().length > 0) {
          toastErrorRef.current(message);
        }
      })
      .finally(() => {
        getHostRuntimeStore().settleAgentCancellation(serverId, targetAgentId, requestId);
      });
    messageInputRef.current?.focus();
  }, [client, isAgentRunning, isCancellingAgent, isConnected, serverId, rewind, t]);

  const focusMessageInputForKeyboardAction = useCallback(() => {
    focusMessageInputWithPlatformStrategy(messageInputRef);
  }, []);

  const isVoiceModeForAgent = resolveIsVoiceModeForAgent(voice, serverId, agentId);

  const voiceUnavailableMessage = useSessionStore((state) =>
    resolveVoiceUnavailableMessage({
      serverInfo: state.sessions[serverId]?.serverInfo,
      mode: "voice",
    }),
  );

  const handleToggleRealtimeVoice = useCallback(() => {
    attemptStartRealtimeVoice({
      voice,
      isConnected,
      hasAgent,
      serverId,
      agentId,
      voiceUnavailableMessage,
      toastErrorRef,
    });
  }, [agentId, hasAgent, isConnected, serverId, voice, voiceUnavailableMessage]);

  const handleQueue = useCallback(
    async (payload: MessagePayload) => {
      const outgoingAttachments = buildOutgoingAttachments(attachments);
      const clientSlashCommand = resolveClientSlashCommand({
        text: payload.text,
        hasAttachments: outgoingAttachments.length > 0,
      });
      if (clientSlashCommand && runClientSlashCommand(clientSlashCommand)) {
        return;
      }
      const pluginSlashCommand = resolvePluginClientSlashCommand({
        text: payload.text,
        hasAttachments: outgoingAttachments.length > 0,
        commands: pluginClientSlashCommands,
      });
      if (pluginSlashCommand && runPluginClientSlashCommand(pluginSlashCommand)) return;
      // A command cannot wait in the queue. It runs now, and only once the owner confirms it.
      if (submitOwnerCommand(payload, outgoingAttachments.length > 0, "queue")) return;
      setSendError(null);
      setIsProcessing(true);
      try {
        await queueMessage(payload.text, outgoingAttachments);
      } catch (error) {
        setSendError(
          error instanceof Error ? toErrorMessage(error) : "Could not save the queued message.",
        );
      } finally {
        setIsProcessing(false);
      }
    },
    [
      attachments,
      buildOutgoingAttachments,
      pluginClientSlashCommands,
      queueMessage,
      runClientSlashCommand,
      runPluginClientSlashCommand,
      setSendError,
      submitOwnerCommand,
    ],
  );

  const hasSendableContent = hasText || selectedAttachments.length > 0;

  // An open autocomplete owns the arrows; otherwise they may recall sent messages.
  const handleCommandKeyPress = useCallback(
    (event: ComposerKeyPressEvent) => {
      if (autocompleteRef.current?.onKeyPress(event)) return true;
      const recalledText = recall.handleKeyPress(event, () =>
        selectAgentSentMessages(useSessionStore.getState().sessions[serverId], agentId),
      );
      if (recalledText === null) return false;
      event.preventDefault();
      replaceUserInput(recalledText);
      return true;
    },
    [agentId, recall, replaceUserInput, serverId],
  );

  const cancelButtonStyle = useMemo(
    () => buildCancelButtonStyle(isConnected, isCancellingAgent, touch),
    [isConnected, isCancellingAgent, touch],
  );

  const isVoiceSwitching = voice?.isVoiceSwitching ?? false;
  const voiceButtonDisabled = !isConnected || isVoiceSwitching;
  const realtimeVoiceButtonStyle = useCallback(
    () => buildRealtimeVoiceButtonStyle(voiceButtonDisabled, isCompactLayout, touch),
    [isCompactLayout, voiceButtonDisabled, touch],
  );

  const activeActionContent = useMemo(
    () => (
      <ComposerCancelButton
        buttonIconSize={buttonIconSize}
        cancelButtonStyle={cancelButtonStyle}
        handleCancelAgent={handleCancelAgent}
        isConnected={isConnected}
        isCancellingAgent={isCancellingAgent}
        agentInterruptKeys={agentInterruptKeys}
        t={t}
      />
    ),
    [
      agentInterruptKeys,
      buttonIconSize,
      cancelButtonStyle,
      handleCancelAgent,
      isCancellingAgent,
      isConnected,
      t,
    ],
  );

  const rightContent = useMemo(
    () => (
      <ComposerRightControlsSlot
        isVoiceModeForAgent={isVoiceModeForAgent}
        hasAgent={hasAgent}
        isAgentRunning={isAgentRunning}
        hasSendableContent={hasSendableContent}
        isCompact={isCompactLayout}
        showVoice={mode.showVoice && voiceUnavailableMessage === null}
        buttonIconSize={buttonIconSize}
        handleToggleRealtimeVoice={handleToggleRealtimeVoice}
        isConnected={isConnected}
        isVoiceSwitching={isVoiceSwitching}
        realtimeVoiceButtonStyle={realtimeVoiceButtonStyle}
        voiceToggleKeys={voiceToggleKeys}
        t={t}
      />
    ),
    [
      buttonIconSize,
      handleToggleRealtimeVoice,
      hasAgent,
      hasSendableContent,
      isAgentRunning,
      isConnected,
      isCompactLayout,
      isVoiceModeForAgent,
      isVoiceSwitching,
      mode.showVoice,
      realtimeVoiceButtonStyle,
      t,
      voiceToggleKeys,
      voiceUnavailableMessage,
    ],
  );

  const hasGithubAttachment = useMemo(
    () =>
      selectedAttachments.some(
        (attachment) =>
          attachment.kind === "forge_change_request" ||
          attachment.kind === "forge_issue" ||
          attachment.kind === "github_pr" ||
          attachment.kind === "github_issue",
      ),
    [selectedAttachments],
  );
  // Composer stays mounted for each focused agent, so avoid a forge CLI call
  // until the forge-specific picker or attachment presentation is visible.
  const { forge } = useCheckoutPrStatusQuery({
    serverId,
    cwd,
    enabled: isConnected && cwd.trim().length > 0 && (isGithubPickerOpen || hasGithubAttachment),
  });
  const forgePresentation = useMemo(() => getForgePresentation(forge), [forge]);

  const githubSearchQueryTrimmed = githubSearchQuery.trim();
  const githubSearchResultsQuery = useForgeSearchQuery({
    client,
    serverId,
    cwd,
    query: githubSearchQueryTrimmed,
    supportsForgeSearch,
    enabled: resolveGithubSearchEnabled(isGithubPickerOpen, isConnected, cwd),
  });

  const githubSearchItemsRaw = githubSearchResultsQuery.data?.items;
  const githubSearchItems = useMemo(() => githubSearchItemsRaw ?? [], [githubSearchItemsRaw]);
  const githubSearchOptions: ComboboxOption[] = useMemo(
    () =>
      githubSearchItems.map((item) => {
        const presentation = getForgePresentation(item.forge ?? "github");
        const numberPrefix =
          item.kind === "change_request"
            ? presentation.numberPrefix
            : presentation.issueNumberPrefix;
        return {
          id: `${item.kind}:${item.number}`,
          label: `${numberPrefix}${item.number} ${item.title}`,
          description: githubSearchQueryTrimmed,
        };
      }),
    [githubSearchItems, githubSearchQueryTrimmed],
  );

  const attachmentMenuItems = useMemo<AttachmentMenuItem[]>(() => {
    const items: AttachmentMenuItem[] = [
      {
        id: "image",
        label: t("composer.attachments.addImage"),
        icon: <ThemedImageIcon size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />,
        onSelect: () => {
          void handlePickImage();
        },
      },
    ];
    if (goalControl.supported) {
      items.push({
        id: "goal",
        label: goalControl.state?.goal ? "Manage goal" : "Add goal",
        icon: <ThemedTarget size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />,
        onSelect: openGoalDetails,
      });
    }
    if (isNative) {
      items.push({
        id: "paste-image",
        label: t("composer.attachments.pasteImage"),
        icon: <ThemedClipboardPaste size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />,
        onSelect: () => {
          void handlePasteImage();
        },
      });
    }
    items.push(
      {
        id: "github",
        label: t("composer.attachments.addIssueOrPr", {
          context: forgePresentation.changeRequestContext,
        }),
        icon: renderForgeAttachmentIcon(forgePresentation.icon),
        onSelect: () => {
          setIsGithubPickerOpen(true);
        },
      },
      ...pluginAttachments.menuItems,
      {
        id: "file",
        label: t("composer.attachments.addFile"),
        icon: <ThemedPaperclip size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />,
        onSelect: () => {
          void handlePickFile();
        },
      },
    );
    return items;
  }, [
    goalControl.supported,
    goalControl.state?.goal,
    openGoalDetails,
    forgePresentation,
    handlePasteImage,
    handlePickFile,
    handlePickImage,
    pluginAttachments.menuItems,
    t,
  ]);

  const handleToggleGithubItem = useCallback(
    (item: ForgeSearchItem) => {
      const nextAttachments = toggleForgeAttachmentFromPicker({
        current: attachments,
        item,
        markForgeAttachmentRemoved: (attachment) =>
          forgeAutoAttachRef.current?.markForgeAttachmentRemoved(attachment),
      });
      setSelectedAttachments(nextAttachments);
      setIsGithubPickerOpen(false);
      setGithubSearchQuery("");
    },
    [attachments, setSelectedAttachments, setGithubSearchQuery, setIsGithubPickerOpen],
  );

  const leftContent = useMemo(
    () =>
      renderLeftContent({
        agentControls,
        agentId,
        serverId,
        focusInput,
        isCompactLayout,
        showAgentControls: mode.showAgentControls,
      }),
    [agentControls, agentId, focusInput, isCompactLayout, mode.showAgentControls, serverId],
  );

  const handleAttachButtonRef = useCallback((node: View | null) => {
    attachButtonRef.current = node;
  }, []);

  const handleSelectionChange = useCallback(
    (selection: { start: number; end: number }) => {
      if (isWeb) {
        cursorPublication.stage(selection.start);
      } else {
        cursor.setState(selection.start);
      }
    },
    [cursorPublication, cursor],
  );

  const handleFocusChange = useCallback(
    (focused: boolean) => {
      setIsMessageInputFocused(focused);
      if (focused) {
        onAttentionInputFocus?.();
      }
    },
    [onAttentionInputFocus],
  );

  const handleLightboxClose = useCallback(() => {
    setLightboxMetadata(null);
  }, []);
  const lightboxSource = useMemo<ImageLightboxSource | null>(
    () => (lightboxMetadata ? { type: "attachment", metadata: lightboxMetadata } : null),
    [lightboxMetadata],
  );

  const handleGithubPickerOpenChange = useCallback(
    (open: boolean) => {
      setIsGithubPickerOpen(open);
      if (!open) {
        setGithubSearchQuery("");
      }
    },
    [setGithubSearchQuery],
  );

  const renderGithubPickerOption = useCallback(
    ({ option, active }: { option: ComboboxOption; selected: boolean; active: boolean }) => {
      const item = findForgeItemByOption(githubSearchItems, option.id);
      if (!item) {
        return <View key={option.id} />;
      }
      const selected = isAttachmentSelectedForForgeItem(selectedAttachments, item);
      return (
        <GithubPickerOption
          key={option.id}
          testID={`composer-github-option-${option.id}`}
          label={option.label}
          selected={selected}
          active={active}
          item={item}
          onToggle={handleToggleGithubItem}
        />
      );
    },
    [githubSearchItems, selectedAttachments, handleToggleGithubItem],
  );

  const draftInputWrapperStyle = useMemo(
    () =>
      agentControls && !isCompactLayout
        ? {
            minHeight: NEW_WORKSPACE_CARD_HEIGHT,
            justifyContent: "space-between" as const,
            ...inputWrapperStyle,
          }
        : inputWrapperStyle,
    [agentControls, isCompactLayout, inputWrapperStyle],
  );
  const capsule = usePhoneComposerCapsule(inputMode, isFullscreen);
  const mobileComposer = useMobileComposerLayout(capsule);
  const { isActiveComposer } = useComposerKeyboardScope();
  const insets = useSafeAreaInsets();
  const measureNoticeClearance = useFloatingNoticeClearance(
    isActiveComposer && isCompactLayout,
    MOBILE_COMPOSER_MARGIN + (isNative && externalKeyboardShift ? insets.bottom : 0),
  );
  // Draft setup controls precede the editor but must not reserve notice space.
  const handleComposerHeightChange = useCallback(
    (height: number) => {
      measureNoticeClearance(height);
      onComposerHeightChange?.(height);
    },
    [measureNoticeClearance, onComposerHeightChange],
  );
  const columnWidth = useContext(StreamColumnWidthContext);
  const { width: viewportWidth } = useWindowDimensions();
  const narrowDesktop = !isCompactLayout && viewportWidth <= 1200;
  const inputAreaContainerStyle = useMemo(
    () => [
      styles.inputAreaContainer,
      columnWidth !== undefined && styles.columnInputArea,
      narrowDesktop && styles.narrowDesktopInputArea,
      mobileComposer.enabled && styles.mobileInputArea,
      isComposerLocked && styles.inputAreaLocked,
      // Last, so fullscreen editing drops the inline paddings and fills the frame.
      isFullscreen && styles.inputAreaFullscreen,
    ],
    [columnWidth, isComposerLocked, isFullscreen, mobileComposer.enabled, narrowDesktop],
  );

  const messageInputContainerStyle = useMemo(
    () => [styles.messageInputContainer, isFullscreen && styles.fullscreenFill],
    [isFullscreen],
  );

  const attachmentTray = useMemo(
    () =>
      renderAttachmentTray({
        serverId,
        selectedAttachments,
        pendingFiles,
        isComposerLocked,
        handleOpenAttachment,
        handleRemoveAttachment,
        labels: {
          openImage: t("composer.attachments.openImage"),
          removeImage: t("composer.attachments.removeImage"),
          removeFile: t("composer.attachments.removeFile"),
          openGithub: (kind: string, numberLabel: string) =>
            t("composer.attachments.openGithub", { kind, number: numberLabel }),
          removeGithub: (kind: string, numberLabel: string) =>
            t("composer.attachments.removeGithub", { kind, number: numberLabel }),
        },
      }),
    [
      handleOpenAttachment,
      handleRemoveAttachment,
      isComposerLocked,
      serverId,
      selectedAttachments,
      pendingFiles,
      t,
    ],
  );

  const composerAttachmentSlot = useMemo(() => {
    if (!capsule) return attachmentTray;
    return (
      <>
        <PhoneComposerThreadRow serverId={serverId} agentId={agentId} />
        {attachmentTray}
      </>
    );
  }, [agentId, attachmentTray, capsule, serverId]);

  const autocompleteConfiguration = useMemo(
    () => ({
      setUserInput: replaceUserInput,
      serverId,
      agentId,
      draft: commandDraft,
      canExecuteClientSlashCommand: buildOutgoingAttachments(attachments).length === 0,
      onClientSlashCommand: runClientSlashCommand,
      pluginClientSlashCommands,
    }),
    [
      replaceUserInput,
      serverId,
      agentId,
      commandDraft,
      buildOutgoingAttachments,
      attachments,
      runClientSlashCommand,
      pluginClientSlashCommands,
    ],
  );

  const isSubmitLoadingVisible =
    isProcessing || isSubmitLoading || isUploadingFile || pendingNativeImagePastes > 0;
  const isSubmitDisabled =
    Boolean(rewind) ||
    configurationRequired ||
    isSubmitLoadingVisible ||
    (waitForForgeAutoAttachOnSubmit && isForgeResolving);

  useImperativeHandle(
    draftSubmissionRef,
    () => () =>
      isSubmitDisabled
        ? null
        : {
            text: messageInputRef.current?.getText() ?? textSource.getSnapshot(),
            attachments: selectedAttachments,
            cwd,
          },
    [cwd, isSubmitDisabled, selectedAttachments, textSource],
  );

  // Disable drops while submitting/uploading: the submit path clears and restores attachments,
  // so a drop in that window would be lost or land on a locked draft. `disabled` hides the
  // backdrop and rejects the drop atomically, instead of accepting a drop with no feedback.
  useFileDrop(
    {
      onFiles: addImages,
      onGenericFiles: handleGenericFilesDropped,
      onWorkspaceFile: handleWorkspaceFileDropped,
    },
    { disabled: isSubmitLoadingVisible },
  );

  // Focusing the composer on a touch screen raises the on-screen keyboard over the conversation.
  const messageInputAutoFocus = autoFocus && isDesktopWebBreakpoint && hasFinePointer;
  const submitLoadingPressHandler = isAgentRunning ? handleCancelAgent : undefined;
  const retryDisabled = isSubmitDisabled || readOnly;
  const sendDraftAgain = useCallback(() => {
    if (retryDisabled) return;
    if (blurOnSubmit) messageInputRef.current?.blur();
    // Retry the refused agent message without classifying the draft as a command again.
    const text = messageInputRef.current?.getText() ?? textSource.getSnapshot();
    void sendMessageWithContent({ text, rawText: text }, buildOutgoingAttachments(attachments));
  }, [
    attachments,
    blurOnSubmit,
    buildOutgoingAttachments,
    retryDisabled,
    sendMessageWithContent,
    textSource,
  ]);
  const clearCopiedRefusal = useCallback((copied: NativeSessionRefusal) => {
    setSendFailure((failure) => (failure?.refusal === copied ? null : failure));
  }, []);
  const busyRefusal =
    sendFailure?.refusal?.kind === "native_session_busy" ? sendFailure.refusal : null;
  const restoreOfflineOutboxText = useCallback(
    (restoredText: string) => {
      const current = messageInputRef.current?.getText() ?? textSource.getSnapshot();
      replaceUserInput(current.trim() ? `${restoredText}\n\n${current}` : restoredText);
    },
    [replaceUserInput, textSource],
  );
  const retryOfflineOutbox = useCallback(() => {
    getHostRuntimeStore().flushOfflineOutbox(serverId);
  }, [serverId]);
  const sendErrorNode = useMemo(() => {
    let notice;
    if (busyRefusal && agentId) {
      notice = (
        <NativeSessionBusyNotice
          serverId={serverId}
          agentId={agentId}
          refusal={busyRefusal}
          onSend={sendDraftAgain}
          onCopied={clearCopiedRefusal}
          sending={isProcessing}
          retryDisabled={retryDisabled}
        />
      );
    } else if (sendError) {
      notice = (
        <ComposerSendError serverId={serverId} message={sendError} style={styles.sendErrorText} />
      );
    } else {
      notice = <ComposerQueuedNotice queuedAt={queuedAt} />;
    }
    return (
      <>
        {notice}
        {commandOutcomeUnknown ? (
          <ComposerSendError
            serverId={serverId}
            message="The command may have run. Check this thread before sending it again."
            style={styles.sendErrorText}
          />
        ) : null}
        <ComposerOwnerCommandNotice
          serverId={serverId}
          agentId={hasAgent ? agentId : undefined}
          textSource={textSource}
          hasAttachments={selectedAttachments.length > 0}
          intent={ownerCommandIntent}
        />
        {agentId && !onSubmitMessageRef.current ? (
          <OfflineComposerOutboxBanner
            serverId={serverId}
            agentId={agentId}
            isOnline={isConnected}
            onRestoreText={restoreOfflineOutboxText}
            onRetry={retryOfflineOutbox}
          />
        ) : null}
      </>
    );
  }, [
    agentId,
    busyRefusal,
    clearCopiedRefusal,
    commandOutcomeUnknown,
    hasAgent,
    isConnected,
    isProcessing,
    ownerCommandIntent,
    queuedAt,
    restoreOfflineOutboxText,
    retryDisabled,
    retryOfflineOutbox,
    selectedAttachments.length,
    sendDraftAgain,
    sendError,
    serverId,
    textSource,
  ]);
  const githubEmptyText = githubSearchResultsQuery.isFetching
    ? t("composer.github.searching")
    : t("composer.github.noResults");

  return (
    <>
      <ComposerKeyboardRegistration
        handlerId={keyboardHandlerIdRef.current}
        messageInputRef={messageInputRef}
        isAgentRunning={isAgentRunning}
        isCancellingAgent={isCancellingAgent}
        isConnected={isConnected}
        handleCancelAgent={handleCancelAgent}
        focusMessageInputForKeyboardAction={focusMessageInputForKeyboardAction}
        isMessageInputFocused={isMessageInputFocused}
      />
      <View
        style={
          isFullscreen ? animatedStaticStyles.fullscreenContainer : animatedStaticStyles.container
        }
      >
        <AttachmentLightbox source={lightboxSource} onClose={handleLightboxClose} />
        {/* Input area */}
        <View style={inputAreaContainerStyle} testID="composer-input-area">
          <View
            style={[
              styles.inputAreaContent,
              styles.bottomCardStack,
              (columnWidth !== undefined || narrowDesktop) && styles.columnInputContent,
              // Fullscreen editing fills the dock frame; without it the editor keeps its inline
              // height at the bottom of the fixed frame (lost in merge 51f16b39f).
              isFullscreen && styles.fullscreenFill,
            ]}
          >
            {sendErrorNode}
            {!agentControls && agentId ? (
              <ProfilePermissionWarning serverId={serverId} agentId={agentId} />
            ) : null}
            {!taskCardsInHistory ? (
              <LegacyQueueImport serverId={serverId} agentId={agentId} cwd={cwd} />
            ) : null}
            {!taskCardsInHistory ? (
              <GoalBar control={goalControl} onExpand={openGoalDetails} />
            ) : null}
            {goalDetailsOpen && goalControl.supported ? (
              <GoalDetails
                control={goalControl}
                draft={textSource.getSnapshot()}
                onClose={closeGoalDetails}
                onCreated={clearGoalDraft}
              />
            ) : null}

            {/* Fullscreen editing shows only Exit and the submit action. */}
            {agentControls && !isFullscreen ? (
              <LaunchPickerCollapse collapsed={isSubmitLoading} stackGap={BOTTOM_CARD_STACK_GAP}>
                {leftContent}
              </LaunchPickerCollapse>
            ) : null}
            <ComposerAutocompleteBinding
              text={textSource}
              cursor={cursor}
              recall={recall}
              inputRef={messageInputRef}
              anchorStyle={messageInputContainerStyle}
              show={mode.showAutocomplete && !isFullscreen}
              ref={autocompleteRef}
              configuration={autocompleteConfiguration}
            >
              <ComposerForgeBinding
                text={textSource}
                configuration={forgeConfiguration}
                ref={forgeAutoAttachRef}
                onResolvingChange={setIsForgeResolving}
              />
              {ownerCommandSheet}

              {/* MessageInput handles everything: text, dictation, attachments, all buttons */}
              <RenderProfile id="MessageInput">
                <StableMessageInput
                  // One input per thread or draft: a switch remounts it, so dictation state
                  // (unsent audio, Save audio, notices) never crosses threads. The draft text
                  // lives in the parent and survives.
                  key={agentId}
                  ref={messageInputRef}
                  editingSession={editingSession}
                  submissionError={sendErrorNode}
                  value={textSource.getSnapshot()}
                  onChangeText={editUserInput}
                  onUserEdit={ownerCommandIntent.noteTyped}
                  onSubmit={handleSubmit}
                  hasExternalContent={hasExternalContent}
                  allowEmptySubmit={allowEmptySubmit}
                  submitButtonAccessibilityLabel={submitButtonAccessibilityLabel}
                  submitButtonTestID={submitButtonTestID}
                  submitIcon={submitIcon}
                  isSubmitDisabled={isSubmitDisabled}
                  submitDisabledReason={submitDisabledReason}
                  isSubmitLoading={isSubmitLoadingVisible}
                  preserveHeightOnSubmit={submitBehavior === "preserve-and-lock"}
                  attachments={selectedAttachments}
                  cwd={cwd}
                  attachmentMenuItems={attachmentMenuItems}
                  onAttachButtonRef={handleAttachButtonRef}
                  onAddImages={addImages}
                  onPasteImages={handleNativePasteImages}
                  client={client}
                  isReadyForDictation={isDictationReady && !configurationRequired}
                  placeholder={messagePlaceholder}
                  autoFocus={messageInputAutoFocus}
                  autoFocusKey={`${serverId}:${agentId}:${autoFocusKey ?? ""}`}
                  disabled={isTextLocked(isSubmitLoading, isSubmitWaiting)}
                  leftContent={agentControls ? null : leftContent}
                  rightContent={rightContent}
                  rewinding={Boolean(rewind)}
                  activeActionContent={activeActionContent}
                  voiceServerId={serverId}
                  voiceAgentId={agentId}
                  isAgentRunning={isAgentRunning}
                  defaultSendBehavior={activeSendBehavior}
                  sendShortcut={appSettings.sendShortcut}
                  onQueue={hasAgent && supportsMessageQueue ? handleQueue : undefined}
                  onSubmitLoadingPress={submitLoadingPressHandler}
                  onKeyPress={handleCommandKeyPress}
                  onSelectionChange={handleSelectionChange}
                  onFocusChange={handleFocusChange}
                  onHeightChange={handleComposerHeightChange}
                  inputWrapperStyle={draftInputWrapperStyle}
                  attachmentSlot={composerAttachmentSlot}
                  inputMode={inputMode}
                  readOnly={readOnly}
                  textReplacement={textReplacement}
                  submitLabel={submitLabel}
                />
              </RenderProfile>
              <Combobox
                options={githubSearchOptions}
                value=""
                onSelect={noop}
                keepOpenOnSelect
                searchable
                searchPlaceholder={t("composer.github.searchPlaceholder", {
                  context: forgePresentation.changeRequestContext,
                })}
                title={t("composer.github.title", {
                  context: forgePresentation.changeRequestContext,
                })}
                open={isGithubPickerOpen}
                onOpenChange={handleGithubPickerOpenChange}
                onSearchQueryChange={setGithubSearchQuery}
                desktopPlacement="top-start"
                anchorRef={attachButtonRef}
                emptyText={githubEmptyText}
                renderOption={renderGithubPickerOption}
              />
              {pluginAttachments.picker}
            </ComposerAutocompleteBinding>
          </View>
        </View>
      </View>
    </>
  );
}

const animatedStaticStyles = RNStyleSheet.create({
  container: {
    flexDirection: "column",
    // Propagate the viewport's height constraint down to the scrolling input.
    flexShrink: 1,
    minHeight: 0,
    position: "relative",
  },
  fullscreenContainer: {
    flexDirection: "column",
    flex: 1,
    minHeight: 0,
    position: "relative",
  },
});

// Shared with the launch picker collapse, which cancels this gap as it tucks away.
const BOTTOM_CARD_STACK_GAP = SPACING[4];

const styles = StyleSheet.create((theme: Theme) => ({
  borderSeparator: {
    height: theme.borderWidth[1],
    backgroundColor: theme.colors.border,
  },
  inputAreaContainer: {
    flexShrink: 1,
    position: "relative",
    minHeight: FOOTER_HEIGHT,
    marginHorizontal: "auto",
    alignItems: "center",
    width: "100%",
    overflow: "visible",
    paddingHorizontal: FLOATING_PANEL_INSET,
    paddingBottom: FLOATING_PANEL_INSET,
  },
  narrowDesktopInputArea: { paddingLeft: 6, paddingRight: 8 },
  columnInputArea: { paddingHorizontal: COLUMN_COMPOSER_INSET },
  columnInputContent: { maxWidth: "100%" },
  mobileQueueArea: {
    paddingHorizontal: MOBILE_COMPOSER_MARGIN,
    paddingBottom: 12,
    flexShrink: 1,
  },
  // The mobile field draws no frame, so its controls measure from the screen edges: keep the
  // bottom margin equal to the side margins.
  mobileInputArea: {
    paddingHorizontal: theme.spacing[2],
    paddingBottom: theme.spacing[2],
    paddingTop: 0,
  },
  inputAreaLocked: {
    opacity: 0.6,
  },
  inputAreaFullscreen: {
    flex: 1,
    minHeight: 0,
    alignItems: "stretch",
    // Longhands too: the narrow desktop and column paddings use them, and on web a longhand
    // outranks the shorthand regardless of order.
    paddingHorizontal: 0,
    paddingLeft: 0,
    paddingRight: 0,
    paddingBottom: 0,
  },
  fullscreenFill: {
    flex: 1,
    minHeight: 0,
    maxWidth: "100%",
  },
  inputAreaContent: {
    flexShrink: 1,
    minHeight: 0,
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    gap: theme.spacing[3],
  },
  bottomCardStack: {
    gap: BOTTOM_CARD_STACK_GAP,
  },
  messageInputContainer: {
    flexShrink: 1,
    position: "relative",
    width: "100%",
    gap: theme.spacing[3],
  },
  cancelButton: {
    width: 28,
    height: 28,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.palette.red[600],
    alignItems: "center",
    justifyContent: "center",
  },
  touchActionButton: {
    width: 44,
    height: 44,
    minWidth: 44,
    minHeight: 44,
    marginLeft: 0,
  },
  rightControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  contextWindowMeterSlot: {
    width: 28,
    height: 28,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  touchMeterSlot: { width: 44, height: 44 },
  realtimeVoiceButton: {
    width: 28,
    height: 28,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  realtimeVoiceButtonCompactReserve: {
    marginLeft: theme.spacing[1],
  },
  realtimeVoiceButtonActive: {
    backgroundColor: theme.colors.palette.green[600],
    borderColor: theme.colors.palette.green[800],
  },
  // `color` tints the icon, which inherits it on web through `iconInheritedColorMapping`.
  iconButtonHoverable: hoverStyle(
    { backgroundColor: theme.colors.hoverFill, color: theme.colors.foreground },
    { color: theme.colors.foregroundMuted },
  ),
  cancelButtonHoverable: hoverStyle({ opacity: 0.85 }),
  iconButtonRest: { _web: { color: theme.colors.foregroundMuted } },
  attachmentTray: {
    flexDirection: "row",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  tooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  queueTrack: {
    flexDirection: "column",
    gap: theme.spacing[2],
  },
  queueItem: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.cardBorder,
    gap: theme.spacing[2],
  },
  queueText: {
    flex: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  queueActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  queueActionButton: {
    width: 32,
    height: 32,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface2,
  },
  queueSendButton: {
    backgroundColor: theme.colors.accent,
  },
  sendErrorText: {
    color: theme.colors.palette.red[500],
    fontSize: theme.fontSize.base,
  },
})) as unknown as Record<string, object>;

const ThemedTarget = withUnistyles(Target);
const ThemedAttachmentSpinner = withUnistyles(LoadingSpinner);

const ThemedGitPullRequest = withUnistyles(GitPullRequest);
const ThemedCircleDot = withUnistyles(CircleDot);
const ThemedAudioLines = withUnistyles(AudioLines);
const ThemedPaperclip = withUnistyles(Paperclip);
const ThemedImageIcon = withUnistyles(ImageIcon);
const ThemedClipboardPaste = withUnistyles(ClipboardPaste);
const ThemedFileText = withUnistyles(FileText);
const iconForegroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
// On web the icon inherits its button's CSS color, so browser-owned hover can brighten it.
const iconInheritedColorMapping = isWeb
  ? () => ({ color: "currentColor" })
  : iconForegroundMutedMapping;

function renderForgeAttachmentIcon(icon: string): ReactElement {
  return (
    <ForgeBrandIcon iconKind={icon} size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />
  );
}

const githubPrPillIcon = (
  <ThemedGitPullRequest size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);
const githubIssuePillIcon = (
  <ThemedCircleDot size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);
const filePillIcon = <ThemedFileText size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />;

const pendingFilePillIcon = (
  <ThemedAttachmentSpinner size={18} uniProps={iconForegroundMutedMapping} />
);
