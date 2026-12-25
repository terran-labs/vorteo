import { taskCardStyles } from "@/agent-stream/task-card-styles";
import { useMobileComposerLayout, COMPOSER_CORNER_INSET } from "../mobile-layout";
import { usePhoneComposerCapsule, usePhoneComposerRow } from "@/phone-layout/hooks";
import { useKeyboardFocusSurface } from "@/keyboard";
import type { SendShortcut } from "@/hooks/use-settings";
import {
  useComposerEditingSession,
  useComposerFullscreen,
  type ComposerEditingSession,
} from "@/composer/editing-session";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useVortonTouch } from "@/vorton-touch";
import { useIsDockedChrome } from "@/appearance/shape";
import {
  View,
  Text,
  Pressable,
  NativeSyntheticEvent,
  TextInputKeyPressEventData,
  TextInputSelectionChangeEventData,
  type LayoutChangeEvent,
} from "react-native";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import {
  useState,
  useRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  useMemo,
  forwardRef,
} from "react";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { CARD_NO_SHADOW } from "@/styles/depth";
import { filledHoverStyle, hoverStyle } from "@/styles/hover";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { ArrowUp, Mic, MicOff, CornerDownLeft, ListPlus, Plus, Square } from "lucide-react-native";
import * as Haptics from "expo-haptics";
import { useDictation } from "@/hooks/use-dictation";
import type { DictationRecordingPersistence } from "@/dictation/recording-store";
import type { SaveAudioState } from "@/hooks/use-dictation.shared";
import { useUnsentRecordingsEntry } from "@/dictation/unsent-recordings-entry";
import { hasFinePointer } from "@/hooks/use-fine-pointer";
import { DictationOverlay } from "@/components/dictation-controls";
import { RealtimeVoiceOverlay } from "@/components/realtime-voice-overlay";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useSessionStore } from "@/stores/session-store";
import { useVoiceOptional } from "@/contexts/voice-context";
import { useToast } from "@/contexts/toast-context";
import { resolveVoiceUnavailableMessage } from "@/utils/server-info-capabilities";
import { startRealtimeVoiceIfAvailable } from "../realtime-voice-start";
import {
  collectImageFilesFromClipboardData,
  filesToImageAttachments,
} from "@/utils/image-attachments-from-files";
import type { ComposerAttachment } from "@/attachments/types";
import type { ImageAttachment, MessagePayload, TextReplacement } from "@/composer/types";
import { focusWithRetries } from "@/utils/web-focus";
import { toDictationErrorMessage } from "@/utils/error-messages";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Shortcut } from "@/components/ui/shortcut";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import { useIosHardwareKeyboardSubmit } from "@/hooks/use-ios-hardware-keyboard-submit";
import { formatShortcut, type ShortcutKey } from "@/utils/format-shortcut";
import { getShortcutOs } from "@/utils/shortcut-platform";
import type { MessageInputKeyboardActionKind } from "@/keyboard/actions";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";

import { useSubmitModifier } from "./submit-modifier";
import {
  supportsSubmitModifiers,
  resolveSubmitAction,
  resolvePrimaryAction,
  type PrimaryActionKind,
} from "./submit-action";
import { isNative, isWeb } from "@/constants/platform";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useComposerKeyboardScope } from "@/composer/keyboard-scope";
import { RenderProfile } from "@/utils/render-profiler";
import { useComposerHeight } from "./height";
import { ComposerInputPresentation } from "./presentation";
import { resolveComposerInputMode, type ComposerInputMode } from "@/composer/input-mode";
import type { NativePastedFile } from "@/composer/native-pasted-image";
import {
  EditingTextInput,
  type EditingTextInputHandle as ComposerTextInputHandle,
  type EditingTextInputProps,
} from "@/components/ui/text-input";

const ComposerTextInput = withUnistyles(EditingTextInput, (theme) => ({
  placeholderTextColor: theme.colors.foregroundExtraMuted,
}));
import {
  resolveSendTooltipLabel,
  resolveSubmitAccessibilityHint,
  resolveSubmitAccessibilityLabel,
  resolveVoiceAccessibilityLabel,
  resolveVoiceTooltipText,
} from "./labels";
import {
  applyDictationTranscript,
  computeCanStartDictation,
  resolveAlternateSendAction,
  resolveComposerSurfacePresentation,
  shouldKeepDraftVisibleDuringOverlay,
  resolveComposerSurfaceText,
  resolveMessageInputEnterAction,
  resolveRetainedSelection,
  runAlternateSendAction,
  runDefaultSendAction,
  runMessageInputKeyboardAction,
  stopRealtimeVoice,
} from "./state";

const NEWLINE_KEYS: ShortcutKey[][] = [["shift", "Enter"]];
const ALTERNATE_SEND_KEYS: ShortcutKey[][] = [["mod", "Enter"]];
const DEFAULT_SEND_KEYS: ShortcutKey[][] = [["Enter"]];

const COMPOSER_INPUT_DATASET = { composerInput: "" } as const;

export interface AttachmentMenuItem {
  id: string;
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  icon?: React.ReactElement | null;
}

export interface ComposerInputSnapshot {
  text: string;
  selection: { start: number; end: number };
}

export interface ComposerKeyPressEvent {
  key: string;
  /** Shift, Alt, Ctrl, or Meta was held. */
  hasModifier: boolean;
  preventDefault: () => void;
  input: ComposerInputSnapshot;
}

export interface MessageInputProps {
  editingSession?: ComposerEditingSession;
  submissionError?: React.ReactNode;
  value: string;
  onChangeText: (text: string) => void;
  /** A verified keyboard edit, reported before onChangeText. */
  onUserEdit?: (text: string) => void;
  onSubmit: (payload: MessagePayload) => void;
  /** When true, the submit button is enabled even without text or images (e.g. external attachment selected). */
  hasExternalContent?: boolean;
  /** When true, the submit button stays visible and can submit even with no content. */
  allowEmptySubmit?: boolean;
  /** Optional accessibility label for the primary submit button. */
  submitButtonAccessibilityLabel?: string;
  /** Optional testID for the primary submit button. */
  submitButtonTestID?: string;
  submitIcon?: "arrow" | "return";
  isSubmitDisabled?: boolean;
  submitDisabledReason?: string;
  isSubmitLoading?: boolean;
  /** When true, keep the grown input height after submit (text is preserved, not cleared). */
  preserveHeightOnSubmit?: boolean;
  attachments: ComposerAttachment[];
  cwd: string;
  attachmentMenuItems: AttachmentMenuItem[];
  onAttachButtonRef?: (node: View | null) => void;
  onAddImages?: (images: ImageAttachment[]) => void;
  onPasteImages?: (files: readonly NativePastedFile[]) => void;
  client: DaemonClient | null;
  /** Dictation start gate from host runtime (socket connected + directory ready). */
  isReadyForDictation?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  autoFocusKey?: string;
  disabled?: boolean;
  /** Content to render on the left side of the composer toolbar (e.g., AgentControls) */
  leftContent?: React.ReactNode;
  /** Content to render on the right side before the voice button (e.g., context window meter) */
  beforeVoiceContent?: React.ReactNode;
  /** Auxiliary content to render on the right side after the voice button. */
  rightContent?: React.ReactNode;
  /** Keep Stop available even while the owner types the next draft. */
  rewinding?: boolean;
  /** Primary action while busy, normally replaced by Send for a draft. */
  activeActionContent?: React.ReactNode;
  voiceServerId?: string;
  voiceAgentId?: string;
  /** When true and there's sendable content, calls onQueue instead of onSubmit */
  isAgentRunning?: boolean;
  /** Controls what the default send action (Enter, send button, dictation) does when the agent is
   *  running. "interrupt" and "steer" send immediately, "queue" queues. Required so the default
   *  lives only in DEFAULT_CLIENT_SETTINGS. */
  defaultSendBehavior: "interrupt" | "steer" | "queue";
  /** Callback for explicitly queueing without starting the agent. */
  sendShortcut: SendShortcut;
  /** Callback for queue button when agent is running */
  onQueue?: (payload: MessagePayload) => void;
  /** Optional handler used when submit button is in loading state. */
  onSubmitLoadingPress?: () => void;
  /** Intercept key press events before default handling. Return true to prevent default. */
  onKeyPress?: (event: ComposerKeyPressEvent) => boolean;
  /** Reports cursor selection updates from the underlying input. */
  onSelectionChange?: (selection: { start: number; end: number }) => void;
  onFocusChange?: (focused: boolean) => void;
  onHeightChange?: (height: number) => void;
  /** Extra styles merged onto the input wrapper (e.g. elevated background). */
  inputWrapperStyle?: import("react-native").ViewStyle;
  /** Content rendered inside the bordered input surface, above the text input (e.g. attachment pills). */
  attachmentSlot?: React.ReactNode;
  /** What this composer is for. See `@/composer/input-mode` for what each mode implies. */
  inputMode?: ComposerInputMode;
  /** Renders `value` as static text on the same surface, for content there is nothing to type into. */
  readOnly?: boolean;
  /** Command issued when application state must replace native-owned text. */
  textReplacement: TextReplacement;
  /** Replaces the submit icon with this label, still inside the composer's own toolbar row. */
  submitLabel?: string;
}

export interface MessageInputRef {
  focus: () => void;
  blur: () => void;
  getText: () => string;
  getInputSnapshot: () => ComposerInputSnapshot;
  replaceText: (text: string, selection?: { start: number; end: number }) => void;
  runKeyboardAction: (action: MessageInputKeyboardActionKind) => boolean;
  /**
   * Web-only: return the underlying DOM element for focus assertions/retries.
   * May return null if not mounted or on native.
   */
  getNativeElement?: () => HTMLElement | null;
}

const MIN_INPUT_HEIGHT = 24;
const MOBILE_MAX_INPUT_HEIGHT = 108;
const DEFAULT_MAX_INPUT_HEIGHT = 160;
const MAX_INPUT_VIEWPORT_RATIO = 0.5;
type WebTextInputKeyPressEvent = NativeSyntheticEvent<
  TextInputKeyPressEventData & {
    metaKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
    // Web-only: present on DOM KeyboardEvent during IME composition (CJK input).
    isComposing?: boolean;
    keyCode?: number;
  }
>;

interface TextAreaHandle {
  value?: string;
  scrollHeight?: number;
  clientHeight?: number;
  offsetHeight?: number;
  scrollTop?: number;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  style?: {
    height?: string;
    overflowY?: string;
  };
}

function AttachButtonIcon({
  onAttachButtonRef,
  buttonIconSize,
}: {
  onAttachButtonRef: ((node: View | null) => void) | undefined;
  buttonIconSize: number;
}) {
  const touch = useVortonTouch();
  return (
    <View
      ref={onAttachButtonRef}
      collapsable={false}
      style={[styles.attachButtonAnchor, touch && styles.touchButton]}
    >
      <ThemedPlus size={buttonIconSize} uniProps={iconInheritedColorMapping} />
    </View>
  );
}

function AttachmentMenuList({ items }: { items: AttachmentMenuItem[] }) {
  return (
    <>
      {items.map((item) => (
        <DropdownMenuItem
          key={item.id}
          testID={`message-input-attachment-menu-item-${item.id}`}
          disabled={item.disabled}
          onSelect={item.onSelect}
          leading={item.icon ?? null}
        >
          {item.label}
        </DropdownMenuItem>
      ))}
    </>
  );
}

function AttachmentDropdown({
  visible,
  isConnected,
  disabled,
  attachButtonStyle,
  renderAttachButtonIcon,
  attachmentMenuItems,
  addAttachmentLabel,
}: {
  visible: boolean;
  isConnected: boolean;
  disabled: boolean;
  attachButtonStyle: React.ComponentProps<typeof DropdownMenuTrigger>["style"];
  renderAttachButtonIcon: () => React.ReactElement;
  attachmentMenuItems: AttachmentMenuItem[];
  addAttachmentLabel: string;
}) {
  const isButtonDisabled = !isConnected || disabled;
  if (!visible) return null;
  return (
    <DropdownMenu compactMode="sheet">
      <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger
            disabled={isButtonDisabled}
            accessibilityLabel={addAttachmentLabel}
            accessibilityRole="button"
            testID="message-input-attach-button"
            style={attachButtonStyle}
          >
            {renderAttachButtonIcon}
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" align="center" offset={8}>
          <Text style={styles.tooltipText}>{addAttachmentLabel}</Text>
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        side="top"
        align="start"
        offset={8}
        minWidth={220}
        testID="message-input-attachment-menu"
        sheetTitle={addAttachmentLabel}
      >
        <AttachmentMenuList items={attachmentMenuItems} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function VoiceButtonIcon({
  isDictating,
  isMutedRealtime,
  buttonIconSize,
}: {
  isDictating: boolean;
  isMutedRealtime: boolean;
  buttonIconSize: number;
}) {
  if (isDictating) {
    return <Square size={buttonIconSize} color="white" fill="white" />;
  }
  if (isMutedRealtime) {
    return <ThemedMicOff size={buttonIconSize} uniProps={iconInheritedColorMapping} />;
  }
  return <ThemedMic size={buttonIconSize} uniProps={iconInheritedColorMapping} />;
}

type ShortcutChord = NonNullable<React.ComponentProps<typeof Shortcut>["chord"]>;

function VoiceTooltipBody({
  voiceTooltipText,
  shortcut,
}: {
  voiceTooltipText: string;
  shortcut: ShortcutChord | null | undefined;
}) {
  return (
    <View style={styles.tooltipRow}>
      <Text style={styles.tooltipText}>{voiceTooltipText}</Text>
      {shortcut ? <Shortcut chord={shortcut} /> : null}
    </View>
  );
}

function SendTooltipBody({
  label,
  sendKeys,
}: {
  label: string;
  sendKeys: ShortcutChord | null | undefined;
}) {
  return (
    <View style={styles.tooltipRow}>
      <Text style={styles.tooltipText}>{label}</Text>
      {sendKeys ? <Shortcut chord={sendKeys} /> : null}
    </View>
  );
}

function SendButtonContent({
  isSubmitLoading,
  submitIcon,
  submitLabel,
  buttonIconSize,
}: {
  isSubmitLoading: boolean;
  submitIcon: "arrow" | "return" | "queue" | "newline";
  submitLabel: string | undefined;
  buttonIconSize: number;
}) {
  if (isSubmitLoading) {
    return <ThemedLoadingSpinner size="small" uniProps={iconAccentForegroundMapping} prominent />;
  }
  if (submitIcon === "newline") {
    return <ThemedCornerDownLeft size={buttonIconSize} uniProps={iconForegroundMapping} />;
  }
  if (submitIcon === "queue") {
    return <ThemedListPlus size={buttonIconSize} uniProps={iconAccentForegroundMapping} />;
  }
  if (submitLabel) {
    return <Text style={styles.sendButtonLabel}>{submitLabel}</Text>;
  }
  if (submitIcon === "return") {
    return <ThemedCornerDownLeft size={buttonIconSize} uniProps={iconAccentForegroundMapping} />;
  }
  return <ThemedArrowUp size={buttonIconSize} uniProps={iconAccentForegroundMapping} />;
}

interface DesktopKeyPressContext {
  onKeyPressCallback: ((event: ComposerKeyPressEvent) => boolean) | undefined;
  input: ComposerKeyPressEvent["input"];
  submitOnEnter: boolean;
  preferNewline: boolean;
  sendShortcut: SendShortcut;
  isAgentRunning: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  isSubmitDisabled: boolean;
  isSubmitLoading: boolean;
  disabled: boolean;
  handleAlternateSendAction: () => void;
  handleDefaultSendAction: () => void;
  handleInsertNewline: () => void;
}

function handleDesktopKeyPressImpl(
  event: WebTextInputKeyPressEvent,
  ctx: DesktopKeyPressContext,
): void {
  if (isImeComposingKeyboardEvent(event.nativeEvent)) return;
  const isShiftEnter = event.nativeEvent.key === "Enter" && event.nativeEvent.shiftKey;
  if (ctx.preferNewline && isShiftEnter) {
    event.preventDefault();
    if (!ctx.disabled) ctx.handleInsertNewline();
    return;
  }

  const { shiftKey, metaKey, ctrlKey, altKey } = event.nativeEvent;

  if (ctx.onKeyPressCallback) {
    const handled = ctx.onKeyPressCallback({
      key: event.nativeEvent.key,
      hasModifier: Boolean(shiftKey || metaKey || ctrlKey || altKey),
      preventDefault: () => event.preventDefault(),
      input: ctx.input,
    });
    if (handled) return;
  }

  if (event.nativeEvent.key !== "Enter") return;

  const action = resolveMessageInputEnterAction({
    submitOnEnter: ctx.submitOnEnter,
    sendShortcut: ctx.sendShortcut,
    shiftKey: shiftKey ?? false,
    metaKey: metaKey ?? false,
    ctrlKey: ctrlKey ?? false,
    isAgentRunning: ctx.isAgentRunning,
    onQueue: ctx.onQueue,
  });
  if (action === null) return;

  if (ctx.isSubmitDisabled || ctx.isSubmitLoading || ctx.disabled) return;
  event.preventDefault();
  if (action === "alternate-send") {
    ctx.handleAlternateSendAction();
    return;
  }
  ctx.handleDefaultSendAction();
}

function getTextInputNativeElement(current: ComposerTextInputHandle | null): HTMLElement | null {
  if (!current) return null;
  const native = typeof current.getNativeRef === "function" ? current.getNativeRef() : current;
  return native instanceof HTMLElement ? native : null;
}

interface PasteImagesEffectArgs {
  textarea: HTMLElement | null;
  isConnected: boolean;
  disabled: boolean;
  isDictating: boolean;
  isRealtimeVoiceForCurrentAgent: boolean;
  onAddImages: ((images: ImageAttachment[]) => void) | undefined;
}

function usePasteImagesEffect(args: PasteImagesEffectArgs): void {
  const {
    textarea,
    isConnected,
    disabled,
    isDictating,
    isRealtimeVoiceForCurrentAgent,
    onAddImages,
  } = args;

  useEffect(() => {
    if (!isWeb || !onAddImages) return;

    if (!textarea) return;

    let disposed = false;
    const handlePaste = (event: ClipboardEvent) => {
      if (!isConnected || disabled || isDictating || isRealtimeVoiceForCurrentAgent) return;

      const imageFiles = collectImageFilesFromClipboardData(event.clipboardData);
      if (imageFiles.length === 0) return;

      event.preventDefault();

      void filesToImageAttachments(imageFiles)
        .then((pastedAttachments) => {
          if (disposed || pastedAttachments.length === 0) return;
          onAddImages(pastedAttachments);
          return;
        })
        .catch((error) => {
          console.error("[MessageInput] Failed to process pasted images:", error);
        });
    };

    textarea.addEventListener("paste", handlePaste);
    return () => {
      disposed = true;
      textarea.removeEventListener?.("paste", handlePaste);
    };
  }, [disabled, textarea, isConnected, isDictating, isRealtimeVoiceForCurrentAgent, onAddImages]);
}

function useAutoFocusOnWebEffect(
  textInputRef: React.MutableRefObject<ComposerTextInputHandle | null>,
  autoFocus: boolean,
  autoFocusKey: string | undefined,
): void {
  useEffect(() => {
    if (!isWeb || !autoFocus) return;
    return focusWithRetries({
      focus: () => textInputRef.current?.focus(),
      isFocused: () => {
        const element = getTextInputNativeElement(textInputRef.current);
        const active = typeof document !== "undefined" ? document.activeElement : null;
        return Boolean(element) && active === element;
      },
      deferInitialAttempt: true,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocus, autoFocusKey]);
}

function MessageInputAutoFocus({
  enabled,
  autoFocusKey,
  textInputRef,
}: {
  enabled: boolean;
  autoFocusKey: string | undefined;
  textInputRef: React.MutableRefObject<ComposerTextInputHandle | null>;
}) {
  const { isPaneFocused } = useComposerKeyboardScope();
  useAutoFocusOnWebEffect(textInputRef, enabled && isPaneFocused, autoFocusKey);
  return null;
}

/** The composer can take an unsent recording: not recording, sending or showing a failure. */
function computeIsDictationIdle(
  status: string,
  isDictating: boolean,
  isProcessing: boolean,
): boolean {
  return status === "idle" && !isDictating && !isProcessing;
}

/**
 * The notice under a failed dictation says where its audio really is, so it never claims the
 * recording is safe when device storage failed.
 */
function resolveDictationPersistenceNotice(
  persistence: DictationRecordingPersistence | null,
  saveAudioState: SaveAudioState,
  mayBeTruncated: boolean,
  t: (key: string) => string,
): string | undefined {
  if (saveAudioState === "preparing") return t("message.dictation.preparingAudio");
  if (saveAudioState === "ready") return t("message.dictation.audioReady");
  if (mayBeTruncated) return t("message.dictation.truncatedNotice");
  if (!persistence) return undefined;
  // While the last writes are still landing, say nothing rather than claim either way.
  if (persistence === "saving") return undefined;
  return persistence === "stored"
    ? t("message.dictation.recordingKept")
    : t("message.dictation.recordingNotSaved");
}

/**
 * Stored dictation audio belongs to one thread or draft. Draft composers pass their draft tab id
 * or new-workspace draft key as the agent id, and may switch Host or Dev before the agent exists,
 * so the server is left out: a recording follows its draft across an environment change.
 */
function resolveDictationRecordingScope(agentId: string | undefined): string | undefined {
  return agentId ? `dictation:${agentId}` : undefined;
}

function MessageInputOverlay({
  showDictationOverlay,
  showRealtimeOverlay,
  voice,
  dictationVolume,
  dictationDuration,
  isDictating,
  isDictationProcessing,
  dictationStatus,
  dictationError,
  onCancelRecording,
  onAcceptRecording,
  onAcceptAndSendRecording,
  onAcceptAndQueueRecording,
  onRetryFailedRecording,
  onDiscardFailedRecording,
  onSaveFailedRecording,
  isSavingAudio,
  dictationPersistenceNotice,
  otherUnsentAction,
  onRealtimeVoiceStop,
}: {
  showDictationOverlay: boolean;
  showRealtimeOverlay: boolean;
  voice:
    | {
        isMuted: boolean;
        isVoiceSwitching: boolean;
        toggleMute: () => void;
      }
    | null
    | undefined;
  dictationVolume: number;
  dictationDuration: number;
  isDictating: boolean;
  isDictationProcessing: boolean;
  dictationStatus: React.ComponentProps<typeof DictationOverlay>["status"];
  dictationError: string | null;
  onCancelRecording: () => Promise<void>;
  onAcceptRecording: () => Promise<void>;
  onAcceptAndSendRecording: () => Promise<void>;
  onAcceptAndQueueRecording?: () => Promise<void>;
  onRetryFailedRecording: () => void;
  onDiscardFailedRecording: () => void;
  onSaveFailedRecording: () => void;
  isSavingAudio: boolean;
  dictationPersistenceNotice: string | undefined;
  otherUnsentAction: { label: string; onPress: () => void } | null;
  onRealtimeVoiceStop: () => void;
}) {
  if (showDictationOverlay) {
    return (
      <DictationOverlay
        volume={dictationVolume}
        duration={dictationDuration}
        isRecording={isDictating}
        isProcessing={isDictationProcessing}
        status={dictationStatus}
        errorText={dictationStatus === "failed" ? (dictationError ?? undefined) : undefined}
        onCancel={onCancelRecording}
        onAccept={onAcceptRecording}
        onAcceptAndSend={onAcceptAndSendRecording}
        onAcceptAndQueue={onAcceptAndQueueRecording}
        onRetry={dictationStatus === "failed" ? onRetryFailedRecording : undefined}
        onDiscard={dictationStatus === "failed" ? onDiscardFailedRecording : undefined}
        onSave={dictationStatus === "failed" ? onSaveFailedRecording : undefined}
        isSavingAudio={isSavingAudio}
        persistenceNotice={dictationPersistenceNotice}
        otherUnsentAction={dictationStatus === "failed" ? otherUnsentAction : null}
      />
    );
  }
  if (showRealtimeOverlay && voice) {
    return (
      <RealtimeVoiceOverlay
        isMuted={voice.isMuted}
        isSwitching={voice.isVoiceSwitching}
        onToggleMute={voice.toggleMute}
        onStop={onRealtimeVoiceStop}
      />
    );
  }
  return null;
}

function FocusHint({
  visible,
  focusInputKeys,
  label,
}: {
  visible: boolean;
  focusInputKeys: ShortcutChord | null | undefined;
  label: string;
}) {
  const { isActiveComposer } = useComposerKeyboardScope();
  if (!isActiveComposer || !visible || !focusInputKeys || !label.trim()) return null;
  return (
    <Text style={styles.focusHintText} pointerEvents="none">
      {label}
    </Text>
  );
}

interface ComposerTextSurfaceProps {
  readOnly: boolean;
  value: string;
  textReplacementKey: string;
  textInputRef: React.Ref<ComposerTextInputHandle>;
  textInputStyle: EditingTextInputProps["style"];
  readOnlyTextStyle: React.ComponentProps<typeof Text>["style"];
  placeholder: string;
  accessibilityLabel: string;
  onChangeText: (text: string, typed?: boolean) => void;
  onExternalTextChange: () => void;
  onFocus: () => void;
  onBlur: () => void;
  editable: boolean;
  scrollEnabled: boolean;
  autoFocus: boolean;
  onKeyPress: ((event: WebTextInputKeyPressEvent) => void) | undefined;
  onSelectionChange: (event: NativeSyntheticEvent<TextInputSelectionChangeEventData>) => void;
  onPasteImages: ((files: readonly NativePastedFile[]) => void) | undefined;
  onPasteError: (message: string) => void;
  fullscreen: boolean;
  compact: boolean;
  onRenderedLinesChange: (lines: number) => void;
  focusHintVisible: boolean;
  focusInputKeys: ShortcutChord | null | undefined;
  focusHintLabel: string;
}

/**
 * The composer's content: an editable input, or static text when there is
 * nothing to type. Both sit in the same bordered surface, so read-only is a
 * state of this composer rather than a second one.
 */
function ComposerTextSurface(props: ComposerTextSurfaceProps): React.ReactElement {
  const { onChangeText, onRenderedLinesChange } = props;
  const [measurementText, setMeasurementText] = useState(props.value);
  useEffect(() => {
    if (!isWeb) setMeasurementText(props.value);
  }, [props.value, props.textReplacementKey]);
  const handleTextChange = useCallback(
    (text: string, typed?: boolean) => {
      if (!isWeb) setMeasurementText(text);
      onChangeText(text, typed);
    },
    [onChangeText, setMeasurementText],
  );
  const measureLines = useCallback(
    (event: import("react-native").TextLayoutEvent) =>
      onRenderedLinesChange(event.nativeEvent.lines.length),
    [onRenderedLinesChange],
  );
  if (props.readOnly) {
    return (
      <View style={styles.textInputScrollWrapper}>
        <Text style={props.readOnlyTextStyle} testID="composer-readonly-content">
          {props.value}
        </Text>
      </View>
    );
  }
  return (
    <View style={[styles.textInputScrollWrapper, props.fullscreen && styles.fullscreenTextSurface]}>
      {!isWeb && props.compact && !props.fullscreen ? (
        <Text
          accessible={false}
          pointerEvents="none"
          style={[props.textInputStyle, styles.lineMeasurement]}
          onTextLayout={measureLines}
        >
          {`${measurementText}\u200b`}
        </Text>
      ) : null}
      <ComposerTextInput
        ref={props.textInputRef}
        dataSet={COMPOSER_INPUT_DATASET}
        initialValue={props.value}
        onChangeText={handleTextChange}
        onExternalTextChange={props.onExternalTextChange}
        placeholder={props.placeholder}
        accessibilityLabel={props.accessibilityLabel}
        onFocus={props.onFocus}
        onBlur={props.onBlur}
        style={props.textInputStyle}
        multiline
        scrollEnabled={props.scrollEnabled}
        editable={props.editable}
        onKeyPress={props.onKeyPress}
        onSelectionChange={props.onSelectionChange}
        onPasteImages={props.onPasteImages}
        onPasteError={props.onPasteError}
        autoFocus={props.autoFocus}
      />
      <FocusHint
        visible={props.focusHintVisible}
        focusInputKeys={props.focusInputKeys}
        label={props.focusHintLabel}
      />
    </View>
  );
}

function VoiceButtonTooltip({
  visible,
  onVoicePress,
  isDictationStartEnabled,
  voiceButtonAccessibilityLabel,
  voiceButtonStyle,
  renderVoiceButtonIcon,
  voiceTooltipText,
  isRealtimeVoiceForCurrentAgent,
  voiceMuteToggleKeys,
  dictationToggleKeys,
}: {
  visible: boolean;
  onVoicePress: () => void;
  isDictationStartEnabled: boolean;
  voiceButtonAccessibilityLabel: string;
  voiceButtonStyle: React.ComponentProps<typeof TooltipTrigger>["style"];
  renderVoiceButtonIcon: () => React.ReactElement;
  voiceTooltipText: string;
  isRealtimeVoiceForCurrentAgent: boolean;
  voiceMuteToggleKeys: ShortcutChord | null | undefined;
  dictationToggleKeys: ShortcutChord | null | undefined;
}) {
  const shortcut = isRealtimeVoiceForCurrentAgent ? voiceMuteToggleKeys : dictationToggleKeys;
  if (!visible) return null;
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        onPress={onVoicePress}
        disabled={!isDictationStartEnabled}
        accessibilityRole="button"
        accessibilityLabel={voiceButtonAccessibilityLabel}
        testID="message-input-voice-button"
        style={voiceButtonStyle}
      >
        {renderVoiceButtonIcon}
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <VoiceTooltipBody voiceTooltipText={voiceTooltipText} shortcut={shortcut} />
      </TooltipContent>
    </Tooltip>
  );
}

function SendButtonTooltip({
  allowDisabledTooltip = false,
  shouldShow,
  canPressLoadingButton,
  onSubmitLoadingPress,
  onDefaultSendAction,
  onLongPressSend,
  isSendButtonDisabled,
  submitAccessibilityLabel,
  submitAccessibilityHint,
  sendButtonCombinedStyle,
  isSubmitLoading,
  submitIcon,
  submitLabel,
  submitButtonTestID,
  buttonIconSize,
  sendKeys,
  sendTooltipLabel,
}: {
  allowDisabledTooltip?: boolean;
  shouldShow: boolean;
  canPressLoadingButton: boolean;
  onSubmitLoadingPress: (() => void) | undefined;
  onDefaultSendAction: () => void;
  onLongPressSend: () => void;
  isSendButtonDisabled: boolean;
  submitAccessibilityLabel: string;
  submitAccessibilityHint: string | undefined;
  sendButtonCombinedStyle: React.ComponentProps<typeof TooltipTrigger>["style"];
  isSubmitLoading: boolean;
  submitIcon: "arrow" | "return" | "queue" | "newline";
  submitLabel: string | undefined;
  submitButtonTestID: string | undefined;
  buttonIconSize: number;
  sendKeys: ShortcutChord | null | undefined;
  sendTooltipLabel: string;
}) {
  const accessibilityState = useMemo(
    () => ({ disabled: isSendButtonDisabled }),
    [isSendButtonDisabled],
  );
  const enabledAction = canPressLoadingButton ? onSubmitLoadingPress : onDefaultSendAction;
  if (!shouldShow) return null;
  const buttonProps = {
    onPress: isSendButtonDisabled ? undefined : enabledAction,
    disabled: isSendButtonDisabled,
    accessibilityState,
    onLongPress: isSendButtonDisabled || canPressLoadingButton ? undefined : onLongPressSend,
    accessibilityLabel: submitAccessibilityLabel,
    accessibilityHint: submitAccessibilityHint,
    accessibilityRole: "button" as const,
    testID: submitButtonTestID,
    style: sendButtonCombinedStyle,
  };
  const content = (
    <SendButtonContent
      isSubmitLoading={isSubmitLoading}
      submitIcon={submitIcon}
      submitLabel={submitLabel}
      buttonIconSize={buttonIconSize}
    />
  );
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      {isWeb && isSendButtonDisabled && allowDisabledTooltip ? (
        // Keep Send disabled; a non-actionable wrapper exposes its explanation.
        <TooltipTrigger asChild passive>
          <View focusable accessibilityLabel={sendTooltipLabel}>
            <Pressable {...buttonProps}>{content}</Pressable>
          </View>
        </TooltipTrigger>
      ) : (
        <TooltipTrigger {...buttonProps}>{content}</TooltipTrigger>
      )}
      <TooltipContent side="top" align="center" offset={8}>
        <SendTooltipBody label={sendTooltipLabel} sendKeys={sendKeys} />
      </TooltipContent>
    </Tooltip>
  );
}

interface SendButtonPresentation {
  buttonIcon: "arrow" | "return" | "queue" | "newline";
  buttonKeys: ShortcutKey[][];
  buttonDisabled: boolean;
  buttonKind: PrimaryActionKind;
  submitAccessibilityLabel: string;
  sendTooltipLabel: string;
}

function resolveModifiedSendButton(input: {
  action: "default" | "alternate" | "newline" | "send";
  queues: boolean;
  disabled: boolean;
  /** The caller named its submit action, such as Create on the new workspace screen. */
  namedSubmit: boolean;
  t: ReturnType<typeof useTranslation>["t"];
  baseline: SendButtonPresentation;
}): SendButtonPresentation {
  const presentation = { ...input.baseline };
  if (input.queues) presentation.buttonIcon = "queue";
  if (input.action === "send" && !input.namedSubmit) {
    presentation.submitAccessibilityLabel = input.t("composer.input.sendMessage");
    presentation.sendTooltipLabel = presentation.submitAccessibilityLabel;
  }
  if (input.action === "alternate") {
    presentation.buttonKeys = ALTERNATE_SEND_KEYS;
    presentation.submitAccessibilityLabel = input.t(
      input.queues ? "composer.input.queueMessage" : "composer.input.sendMessage",
    );
    presentation.sendTooltipLabel = presentation.submitAccessibilityLabel;
  }
  if (input.action === "newline") {
    presentation.buttonIcon = "newline";
    presentation.buttonKeys = NEWLINE_KEYS;
    presentation.buttonDisabled = input.disabled;
    presentation.buttonKind = "send";
    presentation.submitAccessibilityLabel = input.t("composer.input.insertNewline");
    presentation.sendTooltipLabel = presentation.submitAccessibilityLabel;
  }
  return presentation;
}

function hasSendableComposerContent(input: {
  hasText: boolean;
  attachments: readonly ComposerAttachment[];
  hasExternalContent: boolean;
}): boolean {
  return input.hasText || input.attachments.length > 0 || input.hasExternalContent;
}

function resolveComposerActionKind(
  rewinding: boolean | undefined,
  fullscreen: boolean,
  kind: PrimaryActionKind,
): PrimaryActionKind {
  if (rewinding) return "active";
  return fullscreen ? "send" : kind;
}

function PrimaryAction({
  kind,
  activeActionContent,
  ...sendButtonProps
}: {
  kind: PrimaryActionKind;
  activeActionContent: React.ReactNode;
} & React.ComponentProps<typeof SendButtonTooltip>) {
  if (kind === "active") return activeActionContent;
  if (kind === "send") return <SendButtonTooltip {...sendButtonProps} />;
  return null;
}
interface ToggleRealtimeVoiceContext {
  voice:
    | {
        isVoiceSwitching: boolean;
        isVoiceModeForAgent: (serverId: string, agentId: string) => boolean;
        startVoice: (serverId: string, agentId: string) => Promise<unknown>;
      }
    | null
    | undefined;
  voiceServerId: string | undefined;
  voiceAgentId: string | undefined;
  isConnected: boolean;
  disabled: boolean;
  isAgentRunning: boolean;
  voiceUnavailableMessage?: string | null;
  handleStopRealtimeVoice: () => Promise<unknown> | void;
  toast: { error: (msg: string) => void };
  interruptBeforeVoiceMessage: string;
  exitFullscreen: () => void;
}

function toggleRealtimeVoiceImpl(ctx: ToggleRealtimeVoiceContext): void {
  if (!ctx.voice || !ctx.voiceServerId || !ctx.voiceAgentId || !ctx.isConnected || ctx.disabled) {
    return;
  }
  if (ctx.voice.isVoiceSwitching) return;
  if (ctx.voice.isVoiceModeForAgent(ctx.voiceServerId, ctx.voiceAgentId)) {
    void ctx.handleStopRealtimeVoice();
    return;
  }
  if (ctx.voiceUnavailableMessage) {
    ctx.toast.error(ctx.voiceUnavailableMessage);
    return;
  }
  if (ctx.isAgentRunning) {
    ctx.toast.error(ctx.interruptBeforeVoiceMessage);
    return;
  }
  startRealtimeVoiceIfAvailable({
    voice: ctx.voice,
    serverId: ctx.voiceServerId,
    agentId: ctx.voiceAgentId,
    unavailableMessage: ctx.voiceUnavailableMessage,
    logPrefix: "[MessageInput] Failed to start realtime voice",
    formatError: extractErrorMessage,
    onErrorToast: (message) => ctx.toast.error(message),
    beforeStart: ctx.exitFullscreen,
  });
}

interface StartDictationContext {
  dictationUnavailableMessage: string | null | undefined;
  canStartDictation: () => boolean;
  toast: { error: (msg: string) => void };
  startDictation: () => Promise<void>;
  exitFullscreen: () => void;
}

async function startDictationIfAvailableImpl(ctx: StartDictationContext): Promise<void> {
  if (ctx.dictationUnavailableMessage) {
    ctx.toast.error(ctx.dictationUnavailableMessage);
    return;
  }
  if (!ctx.canStartDictation()) {
    return;
  }
  ctx.exitFullscreen();
  await ctx.startDictation();
}

interface VoicePressContext {
  isRealtimeVoiceForCurrentAgent: boolean;
  voice: { toggleMute: () => void } | null | undefined;
  isDictating: boolean;
  cancelDictation: () => Promise<void> | void;
  startDictationIfAvailable: () => Promise<void>;
}

async function handleVoicePressImpl(ctx: VoicePressContext): Promise<void> {
  if (ctx.isRealtimeVoiceForCurrentAgent && ctx.voice) {
    ctx.voice.toggleMute();
    return;
  }
  if (ctx.isDictating) {
    await ctx.cancelDictation();
    return;
  }
  await ctx.startDictationIfAvailable();
}

interface SendMessageContext {
  value: string;
  attachments: ComposerAttachment[];
  hasExternalContent: boolean;
  allowEmptySubmit: boolean;
  cwd: string;
  isAgentRunning: boolean;
  onSubmit: (payload: MessagePayload) => void;
  onMinimizeHeight: () => void;
  preserveHeightOnSubmit: boolean;
  exitFullscreen: () => void;
}

function sendMessageImpl(ctx: SendMessageContext): void {
  const trimmed = ctx.value.trim();
  if (
    !trimmed &&
    ctx.attachments.length === 0 &&
    !ctx.hasExternalContent &&
    !ctx.allowEmptySubmit
  ) {
    return;
  }
  ctx.exitFullscreen();
  ctx.onSubmit({
    text: trimmed,
    rawText: ctx.value,
    attachments: ctx.attachments,
    cwd: ctx.cwd,
    forceSend: true,
  });
  // When the host preserves and locks the composer (e.g. new-workspace creation),
  // the text stays put — collapsing the height would clip it. Keep it grown.
  if (!ctx.preserveHeightOnSubmit) {
    ctx.onMinimizeHeight();
  }
}

interface QueueMessageContext {
  value: string;
  attachments: ComposerAttachment[];
  cwd: string;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  replaceText: (text: string) => void;
  onMinimizeHeight: () => void;
  exitFullscreen: () => void;
}

function queueMessageImpl(ctx: QueueMessageContext): void {
  if (!ctx.onQueue) return;
  const trimmed = ctx.value.trim();
  if (!trimmed && ctx.attachments.length === 0) return;
  ctx.exitFullscreen();
  ctx.onQueue({
    text: trimmed,
    rawText: ctx.value,
    attachments: ctx.attachments,
    cwd: ctx.cwd,
  });
  ctx.replaceText("");
  ctx.onMinimizeHeight();
}

function computeIsRealtimeVoiceForAgent(
  voice: { isVoiceModeForAgent: (serverId: string, agentId: string) => boolean } | null | undefined,
  voiceServerId: string | undefined,
  voiceAgentId: string | undefined,
): boolean {
  if (!voice || !voiceServerId || !voiceAgentId) return false;
  return voice.isVoiceModeForAgent(voiceServerId, voiceAgentId);
}

function computeShouldShowDictationOverlay(
  isDictating: boolean,
  isDictationProcessing: boolean,
  dictationStatus: string,
): boolean {
  return isDictating || isDictationProcessing || dictationStatus === "failed";
}

function computeIsDictationStartEnabled(
  isReadyForDictation: boolean | undefined,
  isConnected: boolean,
  disabled: boolean,
): boolean {
  return (isReadyForDictation ?? isConnected) && !disabled;
}

function resolveMaxInputHeight(windowHeight: number, compact: boolean, touch: boolean): number {
  if (touch || compact) return MOBILE_MAX_INPUT_HEIGHT;
  if (!Number.isFinite(windowHeight) || windowHeight <= 0) return DEFAULT_MAX_INPUT_HEIGHT;
  return Math.max(DEFAULT_MAX_INPUT_HEIGHT, Math.floor(windowHeight * MAX_INPUT_VIEWPORT_RATIO));
}

function isTextAreaLike(v: unknown): v is TextAreaHandle {
  return typeof v === "object" && v !== null && "scrollHeight" in v;
}

function getWebTextAreaImpl(current: ComposerTextInputHandle | null): TextAreaHandle | null {
  if (!current) return null;
  const candidate = current as { getNativeRef?: () => unknown };
  if (typeof candidate.getNativeRef === "function") {
    const native = candidate.getNativeRef();
    if (isTextAreaLike(native)) return native;
  }
  if (isTextAreaLike(current)) return current;
  return null;
}

function getComposerInputSnapshot(
  current: ComposerTextInputHandle | null,
  fallbackText: string,
  fallbackSelection: ComposerInputSnapshot["selection"],
): ComposerInputSnapshot {
  const textArea = getWebTextAreaImpl(current);
  const text = textArea?.value ?? current?.getText() ?? fallbackText;
  const start = textArea?.selectionStart ?? fallbackSelection.start;
  const end = textArea?.selectionEnd ?? fallbackSelection.end;
  return { text, selection: { start, end } };
}

interface SendButtonStateInput {
  disabled: boolean;
  isSubmitDisabled: boolean;
  isSubmitLoading: boolean;
  onSubmitLoadingPress: (() => void) | undefined;
  defaultSendBehavior: "interrupt" | "steer" | "queue";
  isAgentRunning: boolean;
}

interface SendButtonStateOutput {
  canPressLoadingButton: boolean;
  isSendButtonDisabled: boolean;
  defaultActionQueues: boolean;
}

function computeSendButtonState(input: SendButtonStateInput): SendButtonStateOutput {
  const canPressLoadingButton =
    input.isSubmitLoading && typeof input.onSubmitLoadingPress === "function";
  const isSendButtonDisabled =
    input.disabled || (!canPressLoadingButton && (input.isSubmitDisabled || input.isSubmitLoading));
  const defaultActionQueues = input.defaultSendBehavior === "queue" && input.isAgentRunning;
  return { canPressLoadingButton, isSendButtonDisabled, defaultActionQueues };
}

interface ResolvedMessageInputProps {
  value: string;
  onChangeText: (text: string) => void;
  onSubmit: (payload: MessagePayload) => void;
  hasExternalContent: boolean;
  allowEmptySubmit: boolean;
  submitButtonAccessibilityLabel: string | undefined;
  submitButtonTestID: string | undefined;
  submitIcon: "arrow" | "return";
  isSubmitDisabled: boolean;
  isSubmitLoading: boolean;
  preserveHeightOnSubmit: boolean;
  attachments: ComposerAttachment[];
  cwd: string;
  attachmentMenuItems: AttachmentMenuItem[];
  onAttachButtonRef: ((node: View | null) => void) | undefined;
  onAddImages: ((images: ImageAttachment[]) => void) | undefined;
  onPasteImages: ((files: readonly NativePastedFile[]) => void) | undefined;
  client: DaemonClient | null;
  isReadyForDictation: boolean | undefined;
  placeholder: string | undefined;
  autoFocus: boolean;
  autoFocusKey: string | undefined;
  disabled: boolean;
  leftContent: React.ReactNode;
  beforeVoiceContent: React.ReactNode;
  rightContent: React.ReactNode;
  activeActionContent: React.ReactNode;
  voiceServerId: string | undefined;
  voiceAgentId: string | undefined;
  isAgentRunning: boolean;
  defaultSendBehavior: "interrupt" | "steer" | "queue";
  sendShortcut: SendShortcut;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  onSubmitLoadingPress: (() => void) | undefined;
  onKeyPressCallback: ((event: ComposerKeyPressEvent) => boolean) | undefined;
  onSelectionChangeCallback: ((selection: { start: number; end: number }) => void) | undefined;
  onFocusChange: ((focused: boolean) => void) | undefined;
  onHeightChange: ((height: number) => void) | undefined;
  inputWrapperStyle: import("react-native").ViewStyle | undefined;
  attachmentSlot: React.ReactNode;
  inputMode: ComposerInputMode;
  readOnly: boolean;
  textReplacement: TextReplacement;
  submitLabel: string | undefined;
}

function resolveMessageInputProps(props: MessageInputProps): ResolvedMessageInputProps {
  return {
    value: props.value,
    onChangeText: props.onChangeText,
    onSubmit: props.onSubmit,
    hasExternalContent: props.hasExternalContent ?? false,
    allowEmptySubmit: props.allowEmptySubmit ?? false,
    submitButtonAccessibilityLabel: props.submitButtonAccessibilityLabel,
    submitButtonTestID: props.submitButtonTestID,
    submitIcon: props.submitIcon ?? "arrow",
    isSubmitDisabled: props.isSubmitDisabled ?? false,
    isSubmitLoading: props.isSubmitLoading ?? false,
    preserveHeightOnSubmit: props.preserveHeightOnSubmit ?? false,
    attachments: props.attachments,
    cwd: props.cwd,
    attachmentMenuItems: props.attachmentMenuItems,
    onAttachButtonRef: props.onAttachButtonRef,
    onAddImages: props.onAddImages,
    onPasteImages: props.onPasteImages,
    client: props.client,
    isReadyForDictation: props.isReadyForDictation,
    placeholder: props.placeholder,
    autoFocus: props.autoFocus ?? false,
    autoFocusKey: props.autoFocusKey,
    disabled: props.disabled ?? false,
    leftContent: props.leftContent,
    beforeVoiceContent: props.beforeVoiceContent,
    rightContent: props.rightContent,
    activeActionContent: props.activeActionContent,
    voiceServerId: props.voiceServerId,
    voiceAgentId: props.voiceAgentId,
    isAgentRunning: props.isAgentRunning ?? false,
    defaultSendBehavior: props.defaultSendBehavior,
    sendShortcut: props.sendShortcut,
    onQueue: props.onQueue,
    onSubmitLoadingPress: props.onSubmitLoadingPress,
    onKeyPressCallback: props.onKeyPress,
    onSelectionChangeCallback: props.onSelectionChange,
    onFocusChange: props.onFocusChange,
    onHeightChange: props.onHeightChange,
    inputWrapperStyle: props.inputWrapperStyle,
    attachmentSlot: props.attachmentSlot,
    inputMode: props.inputMode ?? "chat",
    readOnly: props.readOnly ?? false,
    textReplacement: props.textReplacement,
    submitLabel: props.submitLabel,
  };
}

function extractErrorMessage(error: unknown): string | null {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return null;
}

const TOOLBAR_OVERHANG = 6;
const MESSAGE_INK_INSET = 5;
const DESKTOP_TEXT_OFFSET = 3;
const MOBILE_RAIL_INSET = 6;
/** The surface's compact top and horizontal padding, which the text surface sits inside. */
const MOBILE_SURFACE_PADDING_X = 12;

function resolvePresentationSendDisabled(input: {
  fullscreen: boolean;
  disabled: boolean;
  hasText: boolean;
  attachments: ComposerAttachment[];
  hasExternalContent: boolean;
  allowEmpty: boolean;
}): boolean {
  return (
    input.disabled || (input.fullscreen && !input.allowEmpty && !hasSendableComposerContent(input))
  );
}

function shouldShowFullscreenControl(
  compact: boolean,
  readOnly: boolean,
  overlayVisible: boolean,
  renderedLines: number,
  measuredHeight: unknown,
) {
  const hasRoom =
    isWeb && typeof measuredHeight === "number"
      ? measuredHeight >= MOBILE_MAX_INPUT_HEIGHT
      : renderedLines >= 5;
  return compact && !readOnly && !overlayVisible && hasRoom;
}

export const MessageInput = forwardRef<MessageInputRef, MessageInputProps>(
  function MessageInput(props, ref) {
    const {
      value,
      onChangeText,
      onSubmit,
      hasExternalContent,
      allowEmptySubmit,
      submitButtonAccessibilityLabel,
      submitButtonTestID,
      submitIcon,
      isSubmitDisabled,
      isSubmitLoading,
      preserveHeightOnSubmit,
      attachments,
      cwd,
      attachmentMenuItems,
      onAttachButtonRef,
      onAddImages,
      onPasteImages,
      client,
      isReadyForDictation,
      placeholder,
      autoFocus,
      autoFocusKey,
      disabled,
      leftContent,
      beforeVoiceContent,
      rightContent,
      activeActionContent,
      voiceServerId,
      voiceAgentId,
      isAgentRunning,
      defaultSendBehavior,
      sendShortcut,
      onQueue,
      onSubmitLoadingPress,
      onKeyPressCallback,
      onSelectionChangeCallback,
      onFocusChange,
      onHeightChange,
      inputWrapperStyle,
      attachmentSlot,
      inputMode,
      readOnly,
      textReplacement,
      submitLabel,
    } = resolveMessageInputProps(props);
    const { onUserEdit } = props;
    const { isPaneFocused } = useComposerKeyboardScope();
    const mode = resolveComposerInputMode(inputMode);
    const { t } = useTranslation();
    const isCompact = useIsCompactFormFactor();

    const touch = useVortonTouch();
    const editingSession = useComposerEditingSession(inputMode, props.editingSession);
    const isFullscreen = useComposerFullscreen(editingSession);
    const capsule = usePhoneComposerCapsule(inputMode, isFullscreen);
    const mobileComposer = useMobileComposerLayout(capsule);
    const showMobileQueue = useMemo(
      () => (touch || isFullscreen || capsule) && Boolean(onQueue) && !readOnly,
      [touch, isFullscreen, capsule, onQueue, readOnly],
    );
    const showSubmitModifiers = supportsSubmitModifiers({
      isWeb,
      inputMode,
      readOnly,
      isSubmitLoading,
    });
    const { modifier: submitModifier, reset: resetSubmitModifier } =
      useSubmitModifier(showSubmitModifiers);
    const isNewlineAction = !showMobileQueue && submitModifier === "newline";
    const highlightQueue = useMemo(
      () => showMobileQueue && submitModifier === "alternate",
      [showMobileQueue, submitModifier],
    );

    const { height: windowHeight } = useWindowDimensions();
    const [renderedLines, setRenderedLines] = useState(1);
    const maxInputHeight = resolveMaxInputHeight(windowHeight, isCompact, touch);
    const buttonIconSize = touch || !isWeb ? ICON_SIZE.lg : ICON_SIZE.md;
    const toast = useToast();
    const voice = useVoiceOptional();
    const voiceMuteToggleKeys = useShortcutKeys("voice-mute-toggle");
    const dictationToggleKeys = useShortcutKeys("dictation-toggle");
    const focusInputKeys = useShortcutKeys("focus-message-input");
    const [isInputFocused, setIsInputFocused] = useState(false);
    useKeyboardFocusSurface("message-input", isInputFocused && isPaneFocused);
    // Web text is DOM-owned between deferred draft publications. The action button only needs
    // this boundary, so publish empty/non-empty transitions without rerendering for every key.
    const initialHasLiveText = value.trim().length > 0;
    const [hasLiveText, setHasLiveText] = useState(initialHasLiveText);
    const hasLiveTextRef = useRef(initialHasLiveText);
    const rootRef = useRef<View | null>(null);
    const inputWrapperRef = useRef<View | null>(null);
    const textInputRef = useRef<ComposerTextInputHandle | null>(null);
    const isInputFocusedRef = useRef(false);
    const focusIntentRef = useRef(false);
    const valueRef = useRef(value);
    const selectionRef = useRef({ start: value.length, end: value.length });
    const paneFocusedRef = useRef(isPaneFocused);
    paneFocusedRef.current = isPaneFocused;
    const [webTextArea, setWebTextArea] = useState<HTMLElement | null>(null);
    const appliedTextReplacementKeyRef = useRef(textReplacement.key);
    const webTextareaRef = useRef<HTMLElement | null>(null);
    const updateLiveTextPresence = useCallback((text: string) => {
      const nextHasLiveText = text.trim().length > 0;
      if (hasLiveTextRef.current === nextHasLiveText) return;
      hasLiveTextRef.current = nextHasLiveText;
      setHasLiveText(nextHasLiveText);
    }, []);

    // One editor stays mounted through every layout mode, so this ref only follows
    // the editor's own mount and unmount.
    const assignTextInput = useCallback((input: ComposerTextInputHandle | null) => {
      textInputRef.current = input;
      if (!isWeb) return;
      const element = getWebTextAreaImpl(input) as HTMLElement | null;
      webTextareaRef.current = element;
      setWebTextArea(element);
    }, []);
    // Only mouse-driven UIs restore editing focus on navigation. Touch users return
    // to the conversation; replaying old focus would reopen their software keyboard.
    // Read pointer capability when restoring, without making a pointer change itself
    // a focus trigger.
    useLayoutEffect(() => {
      const finePointer = hasFinePointer();
      if (!isPaneFocused && isWeb && !finePointer) {
        // Hiding a retained tab only blurs its editor after the browser renders.
        // A quick return before that frame would otherwise keep touch focus.
        textInputRef.current?.blur();
      } else if (isPaneFocused && focusIntentRef.current && finePointer) {
        textInputRef.current?.focus();
      }
    }, [isPaneFocused]);
    // The compact and desktop screens mount the editor in different trees, so a
    // viewport that crosses the breakpoint remounts it. The draft owner brings the
    // text back; the session brings the caret and focus intent back. On web the
    // owner may still hold an unpublished edit while the new editor mounts, so the
    // caret is placed now against the text on screen and again when the owner's
    // hydrated text arrives.
    const retainedSelectionRef = useRef<{ start: number; end: number } | null>(null);
    useLayoutEffect(() => {
      const retained = editingSession.takeEditor();
      if (retained) {
        const text = textInputRef.current?.getText() ?? valueRef.current;
        const selection = resolveRetainedSelection(retained.selection, text.length);
        retainedSelectionRef.current = retained.selection;
        selectionRef.current = selection;
        textInputRef.current?.setSelection(selection);
        if (retained.focused && hasFinePointer()) {
          focusIntentRef.current = true;
          if (paneFocusedRef.current) textInputRef.current?.focus();
        }
      }
      return () => {
        editingSession.retainEditor({
          selection: getComposerInputSnapshot(
            textInputRef.current,
            valueRef.current,
            selectionRef.current,
          ).selection,
          focused: isInputFocusedRef.current || focusIntentRef.current,
        });
      };
    }, [editingSession]);
    const getLiveText = useCallback(() => valueRef.current, []);
    const composerHeight = useComposerHeight({
      getText: getLiveText,
      textareaRef: webTextareaRef,
      minHeight: MIN_INPUT_HEIGHT,
      maxHeight: maxInputHeight,
      onRenderedLinesChange: setRenderedLines,
      presentationKey: isFullscreen,
    });
    const { style: composerHeightStyle, scrollEnabled: isComposerScrollEnabled } = composerHeight;
    const measuredComposerHeight = composerHeight.mode === "measured" ? composerHeight : undefined;
    const updateComposerHeightForText = measuredComposerHeight?.onTextChange;
    const resetComposerHeight = measuredComposerHeight?.reset;

    const exitFullscreen = useCallback(() => editingSession.setFullscreen(false), [editingSession]);
    const enterFullscreen = useCallback(() => editingSession.setFullscreen(true), [editingSession]);

    // The conversation sizes itself against the inline composer; fullscreen covers it.
    const handleComposerLayout = useCallback(
      (event: LayoutChangeEvent) => {
        if (!isFullscreen) onHeightChange?.(event.nativeEvent.layout.height);
      },
      [isFullscreen, onHeightChange],
    );

    const replaceText = useCallback(
      (nextText: string, selection?: { start: number; end: number }) => {
        updateComposerHeightForText?.(valueRef.current, nextText);
        valueRef.current = nextText;
        updateLiveTextPresence(nextText);
        selectionRef.current = selection ?? { start: nextText.length, end: nextText.length };
        if (nextText === "") {
          textInputRef.current?.reset();
        } else {
          textInputRef.current?.replaceText(nextText, selection);
        }
        onChangeText(nextText);
      },
      [onChangeText, updateComposerHeightForText, updateLiveTextPresence],
    );

    useLayoutEffect(
      () =>
        editingSession.attachEditor({
          getText: () => textInputRef.current?.getText() ?? valueRef.current,
          replaceText,
          focus: () => textInputRef.current?.focus(),
        }),
      [editingSession, replaceText],
    );

    useImperativeHandle(ref, () => ({
      focus: () => {
        textInputRef.current?.focus();
      },
      blur: () => {
        textInputRef.current?.blur();
      },
      getText: () => textInputRef.current?.getText() ?? valueRef.current,
      getInputSnapshot: () =>
        getComposerInputSnapshot(textInputRef.current, valueRef.current, selectionRef.current),
      replaceText,
      runKeyboardAction: (action) =>
        runMessageInputKeyboardAction(action, {
          focusInput: () => textInputRef.current?.focus(),
          isDictationRecording: isDictationActive,
          markTranscriptForSend: () => {
            dictationIntentRef.current = "default";
          },
          confirmDictation,
          cancelDictation,
          startDictation: startDictationIfAvailable,
          toggleRealtimeVoice: handleToggleRealtimeVoiceShortcut,
          isRealtimeVoiceActive: isRealtimeVoiceForCurrentAgent,
          toggleRealtimeVoiceMute: () => voice?.toggleMute(),
        }),
      getNativeElement: () => (isWeb ? getTextInputNativeElement(textInputRef.current) : null),
    }));
    const dictationIntentRef = useRef<"insert" | "default" | "send" | "queue">("insert");
    const serverInfo = useSessionStore(
      useCallback(
        (state) => {
          if (!voiceServerId) {
            return null;
          }
          return state.sessions[voiceServerId]?.serverInfo ?? null;
        },
        [voiceServerId],
      ),
    );

    useEffect(() => {
      if (appliedTextReplacementKeyRef.current === textReplacement.key) return;
      appliedTextReplacementKeyRef.current = textReplacement.key;
      updateComposerHeightForText?.(valueRef.current, textReplacement.text);
      valueRef.current = textReplacement.text;
      updateLiveTextPresence(textReplacement.text);
      const retainedSelection =
        textReplacement.kind === "hydrated" ? retainedSelectionRef.current : null;
      retainedSelectionRef.current = null;
      if (textReplacement.text === "") {
        textInputRef.current?.reset();
      } else if (retainedSelection) {
        const selection = resolveRetainedSelection(retainedSelection, textReplacement.text.length);
        selectionRef.current = selection;
        textInputRef.current?.replaceText(textReplacement.text, selection);
      } else {
        textInputRef.current?.replaceText(textReplacement.text);
      }
    }, [textReplacement, updateComposerHeightForText, updateLiveTextPresence]);

    useEffect(() => {
      return () => {
        onFocusChange?.(false);
      };
    }, [onFocusChange]);

    const handleDictationTranscript = useCallback(
      (text: string, _meta: { requestId: string }) => {
        const intent = dictationIntentRef.current;
        dictationIntentRef.current = "insert";
        applyDictationTranscript(text, {
          value: valueRef.current,
          defaultSendBehavior,
          isAgentRunning,
          onQueue,
          onSubmit,
          replaceText,
          attachments,
          cwd,
          intent,
        });
      },
      [replaceText, onSubmit, onQueue, attachments, cwd, isAgentRunning, defaultSendBehavior],
    );

    const handleDictationError = useCallback(
      (error: Error) => {
        console.error("[MessageInput] Dictation error:", error);
        toast.error(toDictationErrorMessage(error));
      },
      [toast],
    );

    const dictationUnavailableMessage = resolveVoiceUnavailableMessage({
      serverInfo,
      mode: "dictation",
    });
    const voiceUnavailableMessage = resolveVoiceUnavailableMessage({
      serverInfo,
      mode: "voice",
    });

    const canStartDictation = useCallback(
      () =>
        computeCanStartDictation({
          client,
          isReadyForDictation,
          disabled,
          dictationUnavailableMessage,
        }),
      [client, disabled, dictationUnavailableMessage, isReadyForDictation],
    );

    const canConfirmDictation = useCallback(() => client?.isConnected ?? false, [client]);
    const isConnected = client?.isConnected ?? false;
    const isDictationStartEnabled = computeIsDictationStartEnabled(
      isReadyForDictation,
      isConnected,
      disabled,
    );

    const {
      isRecording: isDictating,
      isRecordingActive: isDictationActive,
      isProcessing: isDictationProcessing,
      partialTranscript: _dictationPartialTranscript,
      volume: dictationVolume,
      duration: dictationDuration,
      error: dictationError,
      status: dictationStatus,
      startDictation,
      cancelDictation,
      confirmDictation,
      retryFailedDictation,
      discardFailedDictation,
      saveFailedRecording,
      recordingPersistence,
      saveAudioState,
      recordingMayBeTruncated,
      adoptUnsentRecording,
    } = useDictation({
      client,
      onTranscript: handleDictationTranscript,
      onError: handleDictationError,
      canStart: canStartDictation,
      canConfirm: canConfirmDictation,
      enableDuration: true,
      // Keeps dictation audio on the device per thread until a transcript is confirmed.
      recordingScope: resolveDictationRecordingScope(voiceAgentId),
      recordingServerId: voiceServerId,
    });
    const dictationPersistenceNotice = resolveDictationPersistenceNotice(
      recordingPersistence,
      saveAudioState,
      recordingMayBeTruncated,
      t,
    );
    const unsentRecordings = useUnsentRecordingsEntry({
      isComposerIdle: computeIsDictationIdle(dictationStatus, isDictating, isDictationProcessing),
      isFullscreen,
      adoptUnsentRecording,
      onError: handleDictationError,
    });

    const handleSaveFailedRecording = useCallback(() => {
      // Called straight from the press, so the web share sheet keeps the user's gesture.
      void saveFailedRecording();
    }, [saveFailedRecording]);

    const isRealtimeVoiceForCurrentAgent = computeIsRealtimeVoiceForAgent(
      voice,
      voiceServerId,
      voiceAgentId,
    );
    const showDictationOverlay = computeShouldShowDictationOverlay(
      isDictating,
      isDictationProcessing,
      dictationStatus,
    );
    const showRealtimeOverlay = isRealtimeVoiceForCurrentAgent;
    const showOverlay = showDictationOverlay || showRealtimeOverlay;
    const keepDraftVisible = shouldKeepDraftVisibleDuringOverlay({
      mobileComposerEnabled: mobileComposer.enabled,
      showDictationOverlay,
      isFullscreen,
      hasLiveText,
      attachmentCount: attachments.length,
    });
    const surfacePresentation = resolveComposerSurfacePresentation(showOverlay, {
      keepDraftVisible,
    });

    useEffect(() => {
      if (dictationStatus !== "idle") {
        return;
      }
      dictationIntentRef.current = "insert";
    }, [dictationStatus, isDictating, isDictationProcessing]);

    const startDictationIfAvailable = useCallback(
      () =>
        startDictationIfAvailableImpl({
          dictationUnavailableMessage,
          canStartDictation,
          toast,
          startDictation: () => {
            dictationIntentRef.current = "insert";
            return startDictation();
          },
          exitFullscreen,
        }),
      [canStartDictation, dictationUnavailableMessage, startDictation, toast, exitFullscreen],
    );

    const handleVoicePress = useCallback(
      () =>
        handleVoicePressImpl({
          isRealtimeVoiceForCurrentAgent,
          voice,
          isDictating,
          cancelDictation,
          startDictationIfAvailable,
        }),
      [
        cancelDictation,
        isDictating,
        isRealtimeVoiceForCurrentAgent,
        startDictationIfAvailable,
        voice,
      ],
    );

    const handleCancelRecording = useCallback(async () => {
      dictationIntentRef.current = "insert";
      await cancelDictation({ source: "button" });
    }, [cancelDictation]);

    const handleAcceptRecording = useCallback(async () => {
      dictationIntentRef.current = "insert";
      await confirmDictation();
    }, [confirmDictation]);

    const handleAcceptAndSendRecording = useCallback(async () => {
      dictationIntentRef.current = "send";
      await confirmDictation();
    }, [confirmDictation]);

    const handleAcceptAndQueueRecording = useCallback(async () => {
      dictationIntentRef.current = "queue";
      await confirmDictation();
    }, [confirmDictation]);

    const handleRetryFailedRecording = useCallback(() => {
      void retryFailedDictation();
    }, [retryFailedDictation]);

    const handleDiscardFailedRecording = useCallback(() => {
      dictationIntentRef.current = "insert";
      discardFailedDictation();
    }, [discardFailedDictation]);

    const handleStopRealtimeVoice = useCallback(async () => {
      try {
        await stopRealtimeVoice({
          voice,
          isRealtimeVoiceForCurrentAgent,
          isAgentRunning,
          client,
          voiceAgentId,
        });
      } catch (error) {
        console.error("[MessageInput] Failed to stop realtime voice", error);
        const message = extractErrorMessage(error);
        if (message && message.trim().length > 0) {
          toast.error(message);
        }
      }
    }, [client, isAgentRunning, isRealtimeVoiceForCurrentAgent, toast, voice, voiceAgentId]);

    const handleToggleRealtimeVoiceShortcut = useCallback(() => {
      toggleRealtimeVoiceImpl({
        voice,
        voiceServerId,
        voiceAgentId,
        isConnected,
        disabled,
        isAgentRunning,
        voiceUnavailableMessage,
        handleStopRealtimeVoice,
        toast,
        interruptBeforeVoiceMessage: t("composer.voice.interruptBeforeVoice"),
        exitFullscreen,
      });
    }, [
      disabled,
      handleStopRealtimeVoice,
      exitFullscreen,
      isAgentRunning,
      isConnected,
      t,
      toast,
      voice,
      voiceAgentId,
      voiceServerId,
      voiceUnavailableMessage,
    ]);

    const minimizeInputHeight = useCallback(() => {
      resetComposerHeight?.();
    }, [resetComposerHeight]);

    // While dictation is recording, uploading or holding unsent audio, the overlay hides the text
    // field, but a still-focused field could take Enter. Sending then would leave the recording
    // behind, so typed sends wait until the dictation is confirmed or discarded.
    const isDictationPendingRef = useRef(showDictationOverlay);
    isDictationPendingRef.current = showDictationOverlay;

    const handleSendMessage = useCallback(() => {
      if (isDictationPendingRef.current) {
        return;
      }
      const liveValue = textInputRef.current?.getText() ?? valueRef.current;
      if (!preserveHeightOnSubmit) {
        updateLiveTextPresence("");
      }
      sendMessageImpl({
        value: liveValue,
        attachments,
        hasExternalContent,
        allowEmptySubmit,
        cwd,
        isAgentRunning,
        onSubmit,
        onMinimizeHeight: minimizeInputHeight,
        preserveHeightOnSubmit,
        exitFullscreen,
      });
    }, [
      allowEmptySubmit,
      attachments,
      cwd,
      onSubmit,
      isAgentRunning,
      hasExternalContent,
      minimizeInputHeight,
      preserveHeightOnSubmit,
      updateLiveTextPresence,
      exitFullscreen,
    ]);

    const handleQueueMessage = useCallback(() => {
      if (isDictationPendingRef.current) {
        return;
      }
      queueMessageImpl({
        value: textInputRef.current?.getText() ?? valueRef.current,
        attachments,
        cwd,
        onQueue,
        replaceText,
        onMinimizeHeight: minimizeInputHeight,
        exitFullscreen,
      });
    }, [attachments, cwd, onQueue, replaceText, minimizeInputHeight, exitFullscreen]);

    const handleDefaultSendAction = useCallback(() => {
      runDefaultSendAction({
        defaultSendBehavior,
        isAgentRunning,
        onQueue,
        handleSendMessage,
        handleQueueMessage,
      });
    }, [defaultSendBehavior, isAgentRunning, onQueue, handleQueueMessage, handleSendMessage]);

    const handleAlternateSendAction = useCallback(() => {
      runAlternateSendAction({
        defaultSendBehavior,
        isAgentRunning,
        onQueue,
        handleSendMessage,
        handleQueueMessage,
      });
    }, [defaultSendBehavior, isAgentRunning, handleSendMessage, handleQueueMessage, onQueue]);

    const handleInsertNewline = useCallback(() => {
      const snapshot = getComposerInputSnapshot(
        textInputRef.current,
        valueRef.current,
        selectionRef.current,
      );
      const { text, selection } = snapshot;
      const nextText = text.slice(0, selection.start) + "\n" + text.slice(selection.end);
      const cursor = selection.start + 1;
      replaceText(nextText, { start: cursor, end: cursor });
      textInputRef.current?.focus();
    }, [replaceText]);

    const alternateSendAction = resolveAlternateSendAction({
      defaultSendBehavior,
      isAgentRunning,
      onQueue,
    });

    const handleLongPressSend = useCallback(() => {
      if (alternateSendAction && isNative) {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }
      handleAlternateSendAction();
    }, [alternateSendAction, handleAlternateSendAction]);

    usePasteImagesEffect({
      textarea: webTextArea,
      isConnected,
      disabled,
      isDictating,
      isRealtimeVoiceForCurrentAgent,
      onAddImages,
    });

    const handleSelectionChange = useCallback(
      (event: NativeSyntheticEvent<TextInputSelectionChangeEventData>) => {
        const start = event.nativeEvent.selection?.start ?? 0;
        const end = event.nativeEvent.selection?.end ?? start;
        selectionRef.current = { start, end };
        onSelectionChangeCallback?.({ start, end });
      },
      [onSelectionChangeCallback],
    );

    const shouldHandleWebKeyPress = isWeb;
    const shouldSubmitOnEnter = isWeb && !isCompact;

    const rewinding = props.rewinding;
    const hasSendableContent = hasSendableComposerContent({
      hasText: hasLiveText,
      attachments,
      hasExternalContent,
    });
    const phoneRow = usePhoneComposerRow({
      enabled: capsule,
      fullscreen: isFullscreen,
      hasSendableContent,
      allowEmptySubmit,
      canQueue: showMobileQueue && !rewinding,
      isSubmitLoading,
    });
    const primaryAction = resolvePrimaryAction({
      hasSendableContent,
      allowEmptySubmit,
      isAgentRunning,
      isSubmitLoading,
      isSubmitDisabled,
      inputMode,
      readOnly,
    });
    const { canPressLoadingButton, isSendButtonDisabled, defaultActionQueues } =
      computeSendButtonState({
        disabled,
        isSubmitDisabled: primaryAction.isSubmitDisabled,
        isSubmitLoading,
        onSubmitLoadingPress,
        defaultSendBehavior,
        isAgentRunning,
      });
    const handleDesktopKeyPress = useCallback(
      (event: WebTextInputKeyPressEvent) => {
        if (!shouldHandleWebKeyPress) return;
        const queueShortcut =
          showMobileQueue &&
          event.nativeEvent.key === "Enter" &&
          (event.nativeEvent.metaKey || event.nativeEvent.ctrlKey) &&
          !event.nativeEvent.shiftKey;
        if (queueShortcut && !isImeComposingKeyboardEvent(event.nativeEvent)) {
          event.preventDefault();
          if (!isSendButtonDisabled) handleQueueMessage();
          return;
        }
        handleDesktopKeyPressImpl(event, {
          onKeyPressCallback,
          input: getComposerInputSnapshot(
            textInputRef.current,
            valueRef.current,
            selectionRef.current,
          ),
          submitOnEnter: shouldSubmitOnEnter,
          preferNewline: showSubmitModifiers,
          sendShortcut,
          isAgentRunning,
          onQueue,
          isSubmitDisabled,
          isSubmitLoading,
          disabled,
          handleAlternateSendAction,
          handleDefaultSendAction,
          handleInsertNewline,
        });
      },
      [
        shouldHandleWebKeyPress,
        showMobileQueue,
        isSendButtonDisabled,
        handleQueueMessage,
        onKeyPressCallback,
        shouldSubmitOnEnter,
        showSubmitModifiers,
        sendShortcut,
        isAgentRunning,
        onQueue,
        isSubmitDisabled,
        isSubmitLoading,
        disabled,
        handleAlternateSendAction,
        handleDefaultSendAction,
        handleInsertNewline,
      ],
    );
    useIosHardwareKeyboardSubmit({
      isEnabled: isInputFocused && !isSendButtonDisabled,
      onSubmit: handleDefaultSendAction,
    });
    const submitAccessibilityLabel = resolveSubmitAccessibilityLabel({
      submitButtonAccessibilityLabel,
      canPressLoadingButton,
      defaultActionQueues: !isFullscreen && defaultActionQueues,
      defaultSendBehavior,
      isAgentRunning,
      t,
    });
    const submitAccessibilityHint = resolveSubmitAccessibilityHint({
      canPressLoadingButton,
      alternateSendAction,
      t,
    });

    const voiceButtonAccessibilityLabel = resolveVoiceAccessibilityLabel({
      isRealtimeVoiceForCurrentAgent,
      isMuted: Boolean(voice?.isMuted),
      isDictating,
      t,
    });

    const voiceTooltipText = resolveVoiceTooltipText({
      disabledReason: props.submitDisabledReason,
      isRealtimeVoiceForCurrentAgent,
      isMuted: Boolean(voice?.isMuted),
      t,
    });

    const sendTooltipLabel = resolveSendTooltipLabel({
      disabledReason: props.submitDisabledReason,
      submitButtonAccessibilityLabel,
      defaultActionQueues: !isFullscreen && defaultActionQueues,
      t,
    });

    const submitAction = resolveSubmitAction({
      enabled: showSubmitModifiers,
      modifier: submitModifier,
      isCompact,
      isAgentRunning,
      canQueue: Boolean(onQueue),
      defaultActionQueues,
      separateQueueAction: useMemo(
        () => showMobileQueue && inputMode === "chat" && !isFullscreen,
        [showMobileQueue, inputMode, isFullscreen],
      ),
    });
    const buttonPresentation = resolveModifiedSendButton({
      action: submitAction.action,
      queues: submitAction.queues,
      disabled,
      namedSubmit: Boolean(submitButtonAccessibilityLabel),
      t,
      baseline: {
        buttonIcon: submitIcon,
        buttonKeys: DEFAULT_SEND_KEYS,
        buttonDisabled: isSendButtonDisabled,
        buttonKind: primaryAction.kind,
        submitAccessibilityLabel,
        sendTooltipLabel,
      },
    });
    const buttonActions = {
      send: handleSendMessage,
      default: handleDefaultSendAction,
      alternate: handleAlternateSendAction,
      newline: handleInsertNewline,
    };
    const handleButtonAction = buttonActions[submitAction.action];
    const { buttonIcon, buttonKeys, buttonDisabled, buttonKind } = buttonPresentation;

    const handleInputChange = useCallback(
      (nextValue: string, typed?: boolean) => {
        updateComposerHeightForText?.(valueRef.current, nextValue);
        valueRef.current = nextValue;
        updateLiveTextPresence(nextValue);
        if (typed) onUserEdit?.(nextValue);
        onChangeText(nextValue);
      },
      [onChangeText, onUserEdit, updateComposerHeightForText, updateLiveTextPresence],
    );

    const handleInputFocus = useCallback(() => {
      focusIntentRef.current = true;
      isInputFocusedRef.current = true;
      setIsInputFocused(true);
      onFocusChange?.(true);
    }, [onFocusChange]);

    const handleInputBlur = useCallback(() => {
      // A blur in the active pane is a dismissal; only hiding the pane preserves intent.
      if (paneFocusedRef.current) focusIntentRef.current = false;
      isInputFocusedRef.current = false;
      setIsInputFocused(false);
      onFocusChange?.(false);
    }, [onFocusChange]);

    const handlePasteError = useCallback(
      (message: string) => {
        console.error("[MessageInput] Native paste failed:", message);
        toast.error(t("composer.errors.pasteImageFailed"));
      },
      [t, toast],
    );

    // Hover is browser-owned CSS; disabled buttons and the recording state keep their own look.
    const attachButtonStyle = useMemo(
      () => [
        styles.attachButton,
        touch && styles.touchButton,
        !isConnected || disabled ? styles.iconButtonRest : styles.iconButtonHoverable,
        (!isConnected || disabled) && styles.buttonDisabled,
      ],
      [isConnected, disabled, touch],
    );

    const voiceButtonStyle = useMemo(
      () => [
        styles.voiceButton,
        touch && styles.touchDictationButton,
        !isDictating && isDictationStartEnabled
          ? styles.iconButtonHoverable
          : styles.iconButtonRest,
        !isDictationStartEnabled && styles.buttonDisabled,
        isDictating && styles.voiceButtonRecording,
      ],
      [isDictating, isDictationStartEnabled, touch],
    );

    const handleRealtimeVoiceStop = useCallback(() => {
      void handleStopRealtimeVoice();
    }, [handleStopRealtimeVoice]);

    const docked = useIsDockedChrome();
    const showFullscreenButton = shouldShowFullscreenControl(
      touch,
      readOnly,
      showOverlay,
      renderedLines,
      composerHeightStyle.height,
    );
    const inputWrapperCombinedStyle = useMemo(
      () => [
        styles.inputWrapper,
        taskCardStyles.surface,
        isWeb && !touch && !isFullscreen && styles.desktopInputSurface,
        docked && !isFullscreen && !mobileComposer.enabled && styles.dockedInputSurface,
        touch && !mobileComposer.enabled && styles.touchInputSurface,
        mobileComposer.enabled && { paddingBottom: mobileComposer.bottomPadding },
        // The mobile surface is transparent, so a shadow would only draw a stray edge line.
        isCompact && !isFullscreen && !mobileComposer.enabled && styles.inputWrapperCompact,
        readOnly && styles.inputWrapperReadOnly,
        inputWrapperStyle,
        mobileComposer.enabled && styles.mobileInputSurface,
        phoneRow.floating && styles.phoneDockSurface,
        { opacity: surfacePresentation.input.opacity },
      ],
      [
        inputWrapperStyle,
        docked,
        touch,
        readOnly,
        surfacePresentation.input.opacity,
        mobileComposer.enabled,
        mobileComposer.bottomPadding,
        phoneRow.floating,
        isFullscreen,
        isCompact,
      ],
    );
    // `withUnistyles` maps this component's `style` into a `.hash > *` child
    // rule, which ties on specificity with react-native-web's own
    // `.css-textinput-*` class and loses on source order — so a themed
    // `fontFamily` here is silently dropped while every other property lands.
    // An inline style outranks both classes. See docs/unistyles.md.
    const dictationDraftClearanceStyle = resolveDictationDraftClearanceStyle(
      keepDraftVisible,
      dictationStatus,
    );
    const textInputStyle = useMemo(
      () => [
        styles.textInput,
        mode.isMonospace && styles.textInputMonospace,
        mobileComposer.enabled && !isFullscreen && styles.mobileTextInput,
        phoneRow.floating && styles.phoneDockDraft,
        dictationDraftClearanceStyle,
        isFullscreen ? styles.fullscreenTextInput : composerHeightStyle,
        showFullscreenButton && !isFullscreen && styles.fullscreenTriggerInset,
      ],
      [
        composerHeightStyle,
        dictationDraftClearanceStyle,
        mode.isMonospace,
        mobileComposer.enabled,
        phoneRow.floating,
        isFullscreen,
        showFullscreenButton,
      ],
    );
    // Static content has no textarea to mirror, so it grows with its own text
    // instead of the measured input height.
    const readOnlyTextStyle = useMemo(
      () => [styles.textInput, mode.isMonospace && styles.textInputMonospace, styles.readOnlyText],
      [mode.isMonospace],
    );
    // Fullscreen always shows Send; without content it is disabled, and looks it.
    const isPresentedSendDisabled = resolvePresentationSendDisabled({
      fullscreen: isFullscreen,
      disabled: isSendButtonDisabled,
      hasText: hasLiveText,
      attachments,
      hasExternalContent,
      allowEmpty: allowEmptySubmit,
    });
    const sendButtonCombinedStyle = useMemo(
      () => [
        styles.sendButton,
        touch && styles.touchButton,
        submitLabel ? styles.sendButtonLabeled : undefined,
        (isNewlineAction || highlightQueue) && styles.sendButtonNewline,
        !buttonDisabled &&
          (isNewlineAction || highlightQueue
            ? styles.sendButtonNewlineHoverable
            : styles.sendButtonHoverable),
        buttonDisabled && styles.buttonDisabled,
      ],
      [buttonDisabled, isNewlineAction, highlightQueue, submitLabel, touch],
    );
    const overlayContainerStyle = useMemo(
      () => [
        styles.overlayContainer,
        mobileComposer.enabled && styles.mobileOverlayContainer,
        { opacity: surfacePresentation.overlay.opacity },
      ],
      [mobileComposer.enabled, surfacePresentation.overlay.opacity],
    );

    const renderAttachButtonIcon = useCallback(
      () => (
        <AttachButtonIcon onAttachButtonRef={onAttachButtonRef} buttonIconSize={buttonIconSize} />
      ),
      [onAttachButtonRef, buttonIconSize],
    );

    const renderVoiceButtonIcon = useCallback(
      () => (
        <VoiceButtonIcon
          isDictating={isDictating}
          isMutedRealtime={Boolean(isRealtimeVoiceForCurrentAgent && voice?.isMuted)}
          buttonIconSize={buttonIconSize}
        />
      ),
      [isDictating, isRealtimeVoiceForCurrentAgent, voice?.isMuted, buttonIconSize],
    );

    const voiceButton = useMemo(
      () => (
        <VoiceButtonTooltip
          visible={mode.showVoice}
          onVoicePress={handleVoicePress}
          isDictationStartEnabled={isDictationStartEnabled}
          voiceButtonAccessibilityLabel={voiceButtonAccessibilityLabel}
          voiceButtonStyle={voiceButtonStyle}
          renderVoiceButtonIcon={renderVoiceButtonIcon}
          voiceTooltipText={voiceTooltipText}
          isRealtimeVoiceForCurrentAgent={isRealtimeVoiceForCurrentAgent}
          voiceMuteToggleKeys={voiceMuteToggleKeys}
          dictationToggleKeys={dictationToggleKeys}
        />
      ),
      [
        mode.showVoice,
        handleVoicePress,
        isDictationStartEnabled,
        voiceButtonAccessibilityLabel,
        voiceButtonStyle,
        renderVoiceButtonIcon,
        voiceTooltipText,
        isRealtimeVoiceForCurrentAgent,
        voiceMuteToggleKeys,
        dictationToggleKeys,
      ],
    );

    const mobileQueueButton = useMemo(
      () =>
        phoneRow.showQueue ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Queue message"
            testID="mobile-queue-message"
            disabled={isSendButtonDisabled}
            onPress={handleQueueMessage}
            style={[
              styles.mobileQueueAction,
              highlightQueue && styles.mobileQueueActionActive,
              !highlightQueue &&
                (!isSendButtonDisabled ? styles.iconButtonHoverable : styles.iconButtonRest),
              isSendButtonDisabled && styles.buttonDisabled,
            ]}
          >
            <ThemedListPlus
              size={buttonIconSize}
              uniProps={highlightQueue ? iconAccentForegroundMapping : iconInheritedColorMapping}
            />
          </Pressable>
        ) : null,
      [
        phoneRow.showQueue,
        isSendButtonDisabled,
        handleQueueMessage,
        buttonIconSize,
        highlightQueue,
      ],
    );
    const queueRecordingAction = useMemo(
      () => (onQueue && !readOnly ? handleAcceptAndQueueRecording : undefined),
      [onQueue, readOnly, handleAcceptAndQueueRecording],
    );

    const sendButton = useMemo(
      () => (
        <PrimaryAction
          kind={resolveComposerActionKind(rewinding, isFullscreen, buttonKind)}
          activeActionContent={activeActionContent}
          shouldShow={phoneRow.showSend}
          canPressLoadingButton={canPressLoadingButton}
          onSubmitLoadingPress={onSubmitLoadingPress}
          onDefaultSendAction={isFullscreen ? handleSendMessage : handleButtonAction}
          onLongPressSend={handleLongPressSend}
          isSendButtonDisabled={isFullscreen ? isPresentedSendDisabled : buttonDisabled}
          submitAccessibilityLabel={
            isFullscreen ? submitAccessibilityLabel : buttonPresentation.submitAccessibilityLabel
          }
          submitAccessibilityHint={submitAccessibilityHint}
          sendButtonCombinedStyle={sendButtonCombinedStyle}
          isSubmitLoading={isSubmitLoading}
          submitIcon={isFullscreen ? submitIcon : buttonIcon}
          submitLabel={submitLabel}
          submitButtonTestID={submitButtonTestID}
          buttonIconSize={buttonIconSize}
          sendKeys={buttonKeys}
          allowDisabledTooltip={Boolean(props.submitDisabledReason)}
          sendTooltipLabel={isFullscreen ? sendTooltipLabel : buttonPresentation.sendTooltipLabel}
        />
      ),
      [
        handleSendMessage,
        submitAccessibilityLabel,
        submitIcon,
        sendTooltipLabel,
        isFullscreen,
        rewinding,
        buttonKind,
        buttonDisabled,
        buttonPresentation,
        buttonIcon,
        buttonKeys,
        handleButtonAction,
        props.submitDisabledReason,
        activeActionContent,
        phoneRow.showSend,
        canPressLoadingButton,
        onSubmitLoadingPress,
        handleLongPressSend,
        isPresentedSendDisabled,
        submitAccessibilityHint,
        sendButtonCombinedStyle,
        isSubmitLoading,
        submitLabel,
        submitButtonTestID,
        buttonIconSize,
      ],
    );
    const textSurface = useMemo(
      () => (
        <RenderProfile id="ComposerTextSurface">
          <ComposerTextSurface
            readOnly={readOnly}
            value={
              readOnly
                ? value
                : resolveComposerSurfaceText(
                    valueRef.current,
                    textReplacement,
                    appliedTextReplacementKeyRef.current,
                  )
            }
            textReplacementKey={textReplacement.key}
            textInputRef={assignTextInput}
            textInputStyle={textInputStyle}
            readOnlyTextStyle={readOnlyTextStyle}
            placeholder={placeholder ?? t("composer.placeholders.fallback")}
            accessibilityLabel={t(mode.accessibilityLabelKey)}
            onChangeText={handleInputChange}
            onExternalTextChange={resetSubmitModifier}
            onFocus={handleInputFocus}
            onBlur={handleInputBlur}
            editable={!isDictating && !isRealtimeVoiceForCurrentAgent && !disabled}
            scrollEnabled={isComposerScrollEnabled}
            autoFocus={false}
            onKeyPress={shouldHandleWebKeyPress ? handleDesktopKeyPress : undefined}
            onSelectionChange={handleSelectionChange}
            onPasteImages={onPasteImages}
            onPasteError={handlePasteError}
            fullscreen={isFullscreen}
            compact={isCompact}
            onRenderedLinesChange={setRenderedLines}
            focusHintVisible={!isFullscreen && isWeb && !touch && !isInputFocused && !value}
            focusInputKeys={focusInputKeys}
            focusHintLabel={t("composer.input.focusHint", {
              shortcut: focusInputKeys ? formatShortcut(focusInputKeys[0], getShortcutOs()) : "",
            })}
          />
        </RenderProfile>
      ),
      [
        readOnly,
        touch,
        textReplacement,
        assignTextInput,
        textInputStyle,
        readOnlyTextStyle,
        placeholder,
        t,
        mode.accessibilityLabelKey,
        handleInputChange,
        handleInputFocus,
        handleInputBlur,
        isDictating,
        isRealtimeVoiceForCurrentAgent,
        disabled,
        isComposerScrollEnabled,
        shouldHandleWebKeyPress,
        handleDesktopKeyPress,
        handleSelectionChange,
        onPasteImages,
        handlePasteError,
        isFullscreen,
        isCompact,
        isInputFocused,
        value,
        focusInputKeys,
        resetSubmitModifier,
      ],
    );
    const toolbarStyle = useMemo(
      () => [
        styles.buttonRow,
        {
          opacity: surfacePresentation.toolbar.opacity,
          pointerEvents: surfacePresentation.toolbar.pointerEvents,
        },
      ],
      [surfacePresentation.toolbar.opacity, surfacePresentation.toolbar.pointerEvents],
    );
    const toolbar = useMemo(
      () => (
        <View style={toolbarStyle}>
          {/* Toolbar left: attachment button + agent controls */}
          <View style={styles.leftButtonGroup}>
            <AttachmentDropdown
              visible={mode.showAttachments}
              isConnected={isConnected}
              disabled={disabled}
              attachButtonStyle={attachButtonStyle}
              renderAttachButtonIcon={renderAttachButtonIcon}
              attachmentMenuItems={attachmentMenuItems}
              addAttachmentLabel={t("composer.input.addAttachment")}
            />
            {leftContent}
          </View>

          {/* Right: voice button, queue button (mobile/touch), contextual button (realtime/send/cancel) */}
          <View style={styles.rightButtonGroup}>
            {beforeVoiceContent}
            {voiceButton}
            {mobileQueueButton}
            {rightContent}
            {sendButton}
          </View>
        </View>
      ),
      [
        toolbarStyle,
        mode.showAttachments,
        isConnected,
        disabled,
        attachButtonStyle,
        renderAttachButtonIcon,
        attachmentMenuItems,
        t,
        leftContent,
        beforeVoiceContent,
        voiceButton,
        mobileQueueButton,
        rightContent,
        sendButton,
      ],
    );
    const voiceOverlay = useMemo(
      () => (
        <View
          style={overlayContainerStyle}
          pointerEvents={surfacePresentation.overlay.pointerEvents}
        >
          <MessageInputOverlay
            showDictationOverlay={showDictationOverlay}
            showRealtimeOverlay={showRealtimeOverlay}
            voice={voice}
            dictationVolume={dictationVolume}
            dictationDuration={dictationDuration}
            isDictating={isDictating}
            isDictationProcessing={isDictationProcessing}
            dictationStatus={dictationStatus}
            dictationError={dictationError}
            onCancelRecording={handleCancelRecording}
            onAcceptRecording={handleAcceptRecording}
            onAcceptAndSendRecording={handleAcceptAndSendRecording}
            onAcceptAndQueueRecording={queueRecordingAction}
            onRetryFailedRecording={handleRetryFailedRecording}
            onDiscardFailedRecording={handleDiscardFailedRecording}
            onSaveFailedRecording={handleSaveFailedRecording}
            isSavingAudio={saveAudioState === "preparing"}
            dictationPersistenceNotice={dictationPersistenceNotice}
            otherUnsentAction={unsentRecordings.overlayAction}
            onRealtimeVoiceStop={handleRealtimeVoiceStop}
          />
        </View>
      ),
      [
        overlayContainerStyle,
        surfacePresentation.overlay.pointerEvents,
        showDictationOverlay,
        showRealtimeOverlay,
        voice,
        dictationVolume,
        dictationDuration,
        isDictating,
        isDictationProcessing,
        dictationStatus,
        dictationError,
        handleCancelRecording,
        handleAcceptRecording,
        handleAcceptAndSendRecording,
        queueRecordingAction,
        handleRetryFailedRecording,
        handleDiscardFailedRecording,
        handleSaveFailedRecording,
        saveAudioState,
        dictationPersistenceNotice,
        unsentRecordings.overlayAction,
        handleRealtimeVoiceStop,
      ],
    );
    const rootStyle = useMemo(
      () => [
        isFullscreen ? styles.fullscreenContainer : styles.container,
        touch && showOverlay && styles.recordingContainer,
        mobileComposer.enabled && showOverlay && styles.mobileRecordingContainer,
      ],
      [isFullscreen, touch, showOverlay, mobileComposer.enabled],
    );
    const fullscreenControls = useMemo(
      () => (
        <>
          {mode.showVoice ? voiceButton : null}
          {mobileQueueButton}
        </>
      ),
      [mode.showVoice, voiceButton, mobileQueueButton],
    );
    return (
      <View
        ref={rootRef}
        style={rootStyle}
        testID="message-input-root"
        onLayout={handleComposerLayout}
      >
        <MessageInputAutoFocus
          enabled={autoFocus}
          autoFocusKey={autoFocusKey}
          textInputRef={textInputRef}
        />
        <ComposerInputPresentation
          fullscreen={isFullscreen}
          // One extra pixel per 40px of height above 720px, up to one line of visible space.
          extraTextSpacing={
            touch ? 0 : Math.round(Math.max(0, Math.min(7, (windowHeight - 720) / 40)))
          }
          surface={
            <>
              {unsentRecordings.composerNotice}
              {textSurface}
            </>
          }
          toolbar={toolbar}
          send={sendButton}
          error={props.submissionError}
          onExit={exitFullscreen}
          inputWrapperRef={inputWrapperRef}
          inputWrapperStyle={inputWrapperCombinedStyle}
          inputPointerEvents={surfacePresentation.input.pointerEvents}
          attachmentSlot={attachmentSlot}
          showFullscreenButton={showFullscreenButton}
          onEnter={enterFullscreen}
          fullscreenControls={fullscreenControls}
          overlay={voiceOverlay}
        />
        {unsentRecordings.sheet}
      </View>
    );
  },
);

const styles = StyleSheet.create((theme: Theme) => ({
  container: {
    flexShrink: 1,
    position: "relative",
  },
  recordingContainer: { flexShrink: 0, overflow: "hidden" },
  // Phone recording paints through the composer margins and bottom safe area.
  mobileRecordingContainer: { overflow: "visible" },
  fullscreenContainer: {
    flex: 1,
    position: "relative",
  },
  inputWrapper: {
    flexShrink: 1,
    flexDirection: "column",
    gap: theme.spacing[1],
    backgroundColor: theme.colors.composerBackground,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.composerBorder,
    borderRadius: theme.borderRadius["2xl"],
    paddingTop: {
      xs: theme.spacing[2],
      md: theme.spacing[4],
    },
    // The button row bleeds 6px horizontally, so match its corner inset at the bottom.
    paddingBottom: {
      xs: theme.spacing[2],
      md: theme.spacing[3],
    },
    paddingHorizontal: {
      xs: theme.spacing[3],
      md: theme.spacing[4],
    },
    ...(isWeb
      ? {
          transitionProperty: "border-color",
          transitionDuration: "200ms",
          transitionTimingFunction: "ease-in-out",
        }
      : {}),
  },
  // The text sits three pixels farther inside the frame than the send button.
  // Take that space from the toolbar gap to preserve the frame height.
  desktopInputSurface: {
    paddingTop: {
      xs: theme.spacing[3] - TOOLBAR_OVERHANG - MESSAGE_INK_INSET + DESKTOP_TEXT_OFFSET,
      md: theme.spacing[4] - TOOLBAR_OVERHANG - MESSAGE_INK_INSET + DESKTOP_TEXT_OFFSET,
    },
    paddingBottom: {
      xs: theme.spacing[3] - TOOLBAR_OVERHANG,
      md: theme.spacing[4] - TOOLBAR_OVERHANG,
    },
    gap: theme.spacing[2] - DESKTOP_TEXT_OFFSET,
  },
  // A docked frame's composer: the card shade, tighter corners and padding.
  dockedInputSurface: {
    backgroundColor: theme.colors.depthCard,
    borderColor: theme.colors.depthCardBorder,
    borderRadius: theme.borderRadius.xl,
    paddingTop: { xs: theme.spacing[2], md: 10 },
    paddingBottom: { xs: theme.spacing[2], md: 8 },
    paddingHorizontal: { xs: theme.spacing[3], md: 12 },
  },
  // Lifts the composer off the chat it sits under on phones (flat in classic themes).
  inputWrapperCompact: {
    ...(theme.appearance ? CARD_NO_SHADOW : theme.shadow.sm),
  },
  // Dotted says "this surface is the same box, but there is nothing to type
  // into it" without swapping the border colour, which reads as an error state.
  inputWrapperReadOnly: {
    borderStyle: "dotted",
    borderColor: theme.colors.border,
  },
  touchInputSurface: {
    paddingTop: COMPOSER_CORNER_INSET,
    paddingBottom: MOBILE_RAIL_INSET,
    paddingHorizontal: MOBILE_SURFACE_PADDING_X,
    gap: theme.spacing[1],
  },
  mobileInputSurface: {
    backgroundColor: "transparent",
    borderColor: "transparent",
    borderRadius: 0,
    paddingTop: 10,
    gap: theme.spacing[1],
  },
  phoneDockSurface: {
    backgroundColor: theme.colors.composerBackground,
    borderColor: theme.colors.composerBorder,
    borderRadius: 26,
    paddingHorizontal: theme.spacing[2],
    ...(theme.appearance ? CARD_NO_SHADOW : theme.shadow.md),
  },
  // The draft owns its tap area between the cards and the action row.
  phoneDockDraft: {
    paddingVertical: theme.spacing[3],
  },
  // Aligns the placeholder's left edge with the visual left edge of the 44px touch attach "+" icon.
  mobileTextInput: {
    paddingLeft: 10,
  },
  // Clears the mobile dictation banner's top overhang and fade when existing draft text stays visible.
  mobileDictationDraftClearance: {
    marginBottom: theme.spacing[4],
  },
  mobileDictationFailedDraftClearance: {
    marginBottom: theme.spacing[12],
  },
  // Reserve room for the top-right fullscreen button only once a draft hits max mobile lines.
  fullscreenTriggerInset: { paddingRight: 52 },
  mobileQueueAction: {
    width: 44,
    height: 44,
    minWidth: 44,
    minHeight: 44,
    borderRadius: 22,
    borderWidth: theme.appearance ? 0 : 1,
    borderColor: theme.colors.controlBorderAccent,
    alignItems: "center",
    justifyContent: "center",
  },
  mobileQueueActionActive: {
    backgroundColor: theme.colors.accent,
    borderColor: theme.colors.accent,
  },
  // The band the fullscreen glyph sits in is the input's own padding, so a tap
  // anywhere in it (under the glyph, or where the glyph would be) is a tap on the
  // editor: it focuses, shows the keyboard, and places the caret. Reserved whether
  // or not the glyph shows, so text never reflows when it appears.
  compactTextInput: { paddingRight: 36 },
  fullscreenTextSurface: { flex: 1, minHeight: 0 },
  fullscreenTextInput: { flex: 1, height: "100%", textAlignVertical: "top" },
  lineMeasurement: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    opacity: 0,
    maxHeight: undefined,
    minHeight: undefined,
    height: undefined,
  },
  textInputScrollWrapper: {
    flexShrink: 1,
    position: "relative",
  },
  focusHintText: {
    position: "absolute",
    // The smaller shortcut glyphs start two pixels higher within their line.
    top: 2,
    right: 0,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    opacity: 0.5,
  },
  textInput: {
    // Preserve the controls when an ancestor constrains an overlong draft.
    flexShrink: 1,
    width: "100%",
    color: theme.colors.foreground,
    fontSize: theme.fontSize.content,
    fontWeight: theme.fontWeight.normal,
    // No lineHeight on native. React Native applies it as a span over the text, and an
    // empty trailing line is laid out from the font's own metrics on some devices, so
    // the input jumps when the first character lands on a new line. The font's natural
    // line box is the same for every line. Web keeps the CSS value.
    ...(isWeb
      ? ({
          lineHeight: theme.fontSize.content * 1.4,
          outlineStyle: "none",
          outlineWidth: 0,
          outlineColor: "transparent",
        } as object)
      : {}),
  },
  textInputMonospace: {
    fontFamily: theme.fontFamily.mono,
  },
  readOnlyText: {
    minHeight: MIN_INPUT_HEIGHT,
    color: theme.colors.foregroundMuted,
  },
  touchButton: { width: 44, height: 44, minWidth: 44, minHeight: 44, marginLeft: 0 },
  touchDictationButton: {
    width: 44,
    height: 44,
    minWidth: 44,
    minHeight: 44,
    borderRadius: 22,
    borderWidth: theme.appearance ? 0 : 1,
    borderColor: theme.colors.controlBorderAccent,
  },
  buttonRow: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[1.5],
    marginHorizontal: -TOOLBAR_OVERHANG,
  },
  leftButtonGroup: {
    minWidth: 0,
    flexShrink: 1,
    flexGrow: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  rightButtonGroup: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  attachButton: {
    width: 28,
    height: 28,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  attachButtonAnchor: {
    width: 28,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  voiceButton: {
    width: 28,
    height: 28,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  voiceButtonRecording: {
    backgroundColor: theme.colors.destructive,
  },
  sendButton: {
    width: 28,
    height: 28,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
    alignItems: "center",
    justifyContent: "center",
  },
  sendButtonHoverable: hoverStyle({
    backgroundColor: theme.colors.accentHover,
  }),
  sendButtonNewline: {
    backgroundColor: theme.colors.surface3,
  },
  sendButtonNewlineHoverable: filledHoverStyle(theme, theme.colors.surface4),
  sendButtonLabeled: {
    width: "auto",
    minWidth: 28,
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.full,
  },
  sendButtonLabel: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.accentForeground,
  },
  // `color` tints the icon, which inherits it on web through `iconInheritedColorMapping`.
  iconButtonHoverable: hoverStyle(
    { backgroundColor: theme.colors.hoverFill, color: theme.colors.foreground },
    { color: theme.colors.foregroundMuted },
  ),
  iconButtonRest: { _web: { color: theme.colors.foregroundMuted } },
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
  overlayContainer: {
    position: "absolute",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    top: 0,
    left: 0,
    width: "100%",
    height: "100%",
    right: 0,
    bottom: 0,
  },
  mobileOverlayContainer: {
    top: undefined,
    height: undefined,
    justifyContent: "flex-end",
  },
})) as unknown as Record<string, object>;

function resolveDictationDraftClearanceStyle(keepDraftVisible: boolean, dictationStatus: string) {
  if (!keepDraftVisible) return undefined;
  return dictationStatus === "failed"
    ? styles.mobileDictationFailedDraftClearance
    : styles.mobileDictationDraftClearance;
}

const ThemedPlus = withUnistyles(Plus);
const ThemedMic = withUnistyles(Mic);
const ThemedMicOff = withUnistyles(MicOff);
const ThemedListPlus = withUnistyles(ListPlus);
const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedCornerDownLeft = withUnistyles(CornerDownLeft);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

const iconForegroundMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const iconForegroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
// On web the icon inherits its button's CSS color, so browser-owned hover can brighten it.
const iconInheritedColorMapping = isWeb
  ? () => ({ color: "currentColor" })
  : iconForegroundMutedMapping;
const iconAccentForegroundMapping = (theme: Theme) => ({ color: theme.colors.accentForeground });
