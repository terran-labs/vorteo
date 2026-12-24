import { useMobileComposerLayout } from "@/composer/mobile-layout";
import { EdgeFade } from "@/components/ui/edge-fade";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { View, Text, Pressable, Keyboard } from "react-native";
import {
  getInterfaceWindow,
  interfaceRect,
  useWindowDimensions,
} from "@/appearance/interface-geometry";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import {
  X,
  ArrowUp,
  RefreshCcw,
  Check,
  Mic,
  Pencil,
  ListPlus,
  Download,
} from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { VolumeMeter } from "./volume-meter";
import { isWeb } from "@/constants/platform";
import { FOOTER_HEIGHT } from "@/constants/layout";
import type { DictationStatus } from "@/hooks/use-dictation";
import { useVortonTouch } from "@/vorton-touch";
import { toErrorMessage } from "@/utils/error-messages";

// A long recording on a slow Host can take minutes to transcribe. After this long, say that it
// is still working so a quiet spinner does not read as a failure. A real failure ends processing.
const STILL_TRANSCRIBING_AFTER_MS = 20_000;

function useStillTranscribing(isProcessing: boolean): boolean {
  const [still, setStill] = useState(false);
  useEffect(() => {
    setStill(false);
    if (!isProcessing) return;
    const timer = setTimeout(() => setStill(true), STILL_TRANSCRIBING_AFTER_MS);
    return () => clearTimeout(timer);
  }, [isProcessing]);
  return still;
}

interface DictationControlsProps {
  volume: number;
  duration: number;
  transcript?: string;
  isRecording: boolean;
  isProcessing: boolean;
  status: DictationStatus;
  onStart: () => void;
  onCancel: () => void;
  onAccept: () => void;
  onAcceptAndSend: () => void;
  onAcceptAndQueue?: () => void;
  onRetry?: () => void;
  onDiscard?: () => void;
  disabled?: boolean;
}

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

export function DictationControls({
  volume,
  duration,
  isRecording,
  isProcessing,
  status,
  onStart,
  onCancel,
  onAccept,
  onAcceptAndSend,
  onRetry,
  onDiscard,
  disabled = false,
}: DictationControlsProps) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const isFailed = status === "failed";
  const showActiveState = isRecording || isProcessing || isFailed;
  const actionsDisabled = isProcessing;
  const handleCancel = isFailed && onDiscard ? onDiscard : onCancel;

  const micButtonStyle = useMemo(
    () => [styles.micButton, disabled && styles.buttonDisabled],
    [disabled],
  );
  const timerTextStyle = useMemo(
    () => [styles.timerText, { color: theme.colors.foreground }],
    [theme.colors.foreground],
  );
  const cancelButtonStyle = useMemo(
    () => [
      styles.actionButton,
      styles.actionButtonCancel,
      actionsDisabled && !isFailed ? styles.buttonDisabled : undefined,
    ],
    [actionsDisabled, isFailed],
  );

  if (!showActiveState) {
    return (
      <Pressable
        onPress={onStart}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={t("message.dictation.start")}
        style={micButtonStyle}
      >
        <Mic size={theme.iconSize.md} color={theme.colors.foreground} />
      </Pressable>
    );
  }

  return (
    <View style={styles.activeContainer}>
      <View style={styles.meterWrapper}>
        <VolumeMeter volume={volume} isMuted={false} isSpeaking={false} orientation="horizontal" />
      </View>
      <Text style={timerTextStyle}>
        {status === "paused" ? t("message.dictation.paused") : formatDuration(duration)}
      </Text>
      <View style={styles.actionGroup}>
        <Pressable
          onPress={handleCancel}
          disabled={actionsDisabled && !isFailed}
          accessibilityLabel={t("message.dictation.cancel")}
          style={cancelButtonStyle}
        >
          <X size={theme.iconSize.sm} color={theme.colors.foreground} />
        </Pressable>
        {actionsDisabled ? (
          <View style={styles.loadingContainer}>
            <LoadingSpinner size="small" color={theme.colors.foreground} prominent />
          </View>
        ) : null}
        {!actionsDisabled && isFailed ? (
          <Pressable
            onPress={onRetry}
            accessibilityLabel={t("message.dictation.retry")}
            style={[styles.actionButton, styles.actionButtonConfirm]}
          >
            <RefreshCcw size={theme.iconSize.sm} color={theme.colors.surface0} />
          </Pressable>
        ) : null}
        {!actionsDisabled && !isFailed ? (
          <>
            <Pressable
              onPress={onAccept}
              accessibilityLabel={t("message.dictation.insert")}
              style={[styles.actionButton, styles.actionButtonSecondary]}
            >
              <Check size={theme.iconSize.sm} color={theme.colors.foreground} />
            </Pressable>
            <Pressable
              onPress={onAcceptAndSend}
              accessibilityLabel={t("message.dictation.insertAndSend")}
              style={[styles.actionButton, styles.actionButtonConfirm]}
            >
              <ArrowUp size={theme.iconSize.sm} color={theme.colors.surface0} />
            </Pressable>
          </>
        ) : null}
      </View>
    </View>
  );
}

/**
 * Full-width overlay variant for the agent input footer.
 * Uses blue background with white icons.
 */
interface WindowEdges {
  left: number;
  right: number;
  bottom: number;
}

// Used until the panel has measured itself: the composer's 8px field inset plus its 8px margin.
const FALLBACK_WINDOW_EDGES: WindowEdges = { left: 16, right: 16, bottom: 16 };

/**
 * Distances from the panel to the window's left, right and bottom edges, so the phone recording
 * background can run full-bleed, including the bottom safe area, whatever insets the composer's
 * ancestors add. Measured in layout units, which exclude interface zoom.
 */
function useWindowEdges(enabled: boolean) {
  const ref = useRef<View>(null);
  const [edges, setEdges] = useState<WindowEdges>(FALLBACK_WINDOW_EDGES);
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const measure = useCallback(() => {
    if (!enabled) {
      return;
    }
    ref.current?.measureInWindow((x, y, width, height) => {
      if (width === 0 && height === 0) {
        return;
      }
      const rect = interfaceRect({ x, y, width, height });
      const window = getInterfaceWindow();
      const next = {
        left: Math.max(0, rect.x),
        right: Math.max(0, window.width - rect.x - rect.width),
        bottom: Math.max(0, window.height - rect.y - rect.height),
      };
      setEdges((previous) =>
        previous.left === next.left &&
        previous.right === next.right &&
        previous.bottom === next.bottom
          ? previous
          : next,
      );
    });
  }, [enabled]);
  // Window size changes move the panel without resizing it, so onLayout alone would miss them.
  useLayoutEffect(measure, [measure, windowWidth, windowHeight]);
  useEffect(() => {
    if (!enabled) return;
    // Ancestor keyboard translations move the panel without triggering its onLayout.
    let frame = 0;
    const refresh = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const viewport = isWeb ? window.visualViewport : null;
    viewport?.addEventListener("resize", refresh);
    viewport?.addEventListener("scroll", refresh);
    const shown = Keyboard.addListener("keyboardDidShow", refresh);
    const hidden = Keyboard.addListener("keyboardDidHide", refresh);
    return () => {
      cancelAnimationFrame(frame);
      viewport?.removeEventListener("resize", refresh);
      viewport?.removeEventListener("scroll", refresh);
      shown.remove();
      hidden.remove();
    };
  }, [enabled, measure]);
  return { ref, edges, onLayout: measure };
}

/** Resolves the overlay's status message: paused, still transcribing, or why it failed. */
function useOverlayStatusText({
  status,
  isProcessing,
  errorText,
  notice,
}: {
  status: DictationStatus;
  isProcessing: boolean;
  errorText?: string;
  notice?: string;
}): string | null {
  const { t } = useTranslation();
  const isFailed = status === "failed";
  const stillTranscribing = useStillTranscribing(isProcessing && !isFailed);
  if (status === "paused") return t("message.dictation.paused");
  if (isFailed) {
    const base = errorText
      ? t("message.dictation.failed", { error: toErrorMessage(errorText) })
      : t("message.dictation.failedRetry");
    return notice ? `${base} ${notice}` : base;
  }
  if (stillTranscribing) return t("message.dictation.stillTranscribing");
  return null;
}

/** The overlay's status text line: paused, still transcribing, or why it failed. */
function OverlayStatusLine({
  text,
  isFailed,
  hasNotice,
  style,
}: {
  text: string | null;
  isFailed: boolean;
  hasNotice: boolean;
  style: ComponentProps<typeof Text>["style"];
}) {
  if (!text) return null;
  return (
    <Text numberOfLines={isFailed && hasNotice ? 4 : 2} style={style}>
      {text}
    </Text>
  );
}

/** A quiet link from the failed overlay to the Unsent recordings list. */
function OverlayUnsentLink({
  action,
}: {
  action: { label: string; onPress: () => void } | null | undefined;
}) {
  const { theme } = useUnistyles();
  const textStyle = useMemo(
    () => ({ color: theme.colors.accentForeground, textDecorationLine: "underline" as const }),
    [theme.colors.accentForeground],
  );
  if (!action) {
    return null;
  }
  return (
    <Pressable
      onPress={action.onPress}
      accessibilityRole="button"
      hitSlop={12}
      testID="dictation-other-unsent"
    >
      <Text style={textStyle}>{action.label}</Text>
    </Pressable>
  );
}

/** Saves the unsent recording as an audio file; waits while its file is being built. */
function SaveAudioButton({
  onSave,
  isSaving,
  style,
}: {
  onSave: () => void;
  isSaving: boolean;
  style: ComponentProps<typeof Pressable>["style"];
}) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const accessibilityState = useMemo(() => ({ disabled: isSaving, busy: isSaving }), [isSaving]);
  const buttonStyle = useMemo(
    () => [style, isSaving && overlayStyles.buttonDisabled],
    [isSaving, style],
  );
  return (
    <Pressable
      onPress={onSave}
      disabled={isSaving}
      accessibilityRole="button"
      accessibilityLabel={t("message.dictation.saveAudio")}
      accessibilityState={accessibilityState}
      style={buttonStyle as ComponentProps<typeof Pressable>["style"]}
    >
      <Download size={theme.iconSize.lg} color={theme.colors.accentForeground} strokeWidth={2.5} />
    </Pressable>
  );
}

/** Right-hand action buttons for the dictation overlay (loading, failed retry/save, or recording actions). */
function DictationOverlayActions({
  actionsDisabled,
  isFailed,
  touch,
  onSave,
  isSavingAudio,
  onRetry,
  onAccept,
  onAcceptAndQueue,
  onAcceptAndSend,
}: {
  actionsDisabled: boolean;
  isFailed: boolean;
  touch: boolean;
  onSave?: () => void;
  isSavingAudio?: boolean;
  onRetry?: () => void;
  onAccept: () => void;
  onAcceptAndQueue?: () => void;
  onAcceptAndSend: () => void;
}) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const primaryButtonStyle = useMemo(
    () => [overlayStyles.actionButton, { backgroundColor: theme.colors.accentForeground }],
    [theme.colors.accentForeground],
  );
  const secondaryButtonStyle = useMemo(
    () => [overlayStyles.actionButton, OVERLAY_ACCEPT_BUTTON_BG],
    [],
  );
  const queueButtonStyle = useMemo(
    () => [
      overlayStyles.actionButton,
      OVERLAY_ACCEPT_BUTTON_BG,
      actionsDisabled && overlayStyles.buttonDisabled,
    ],
    [actionsDisabled],
  );

  let content: React.ReactNode;
  if (actionsDisabled) {
    content = (
      <View style={overlayStyles.loadingContainer}>
        <LoadingSpinner size="small" color={theme.colors.accentForeground} prominent />
      </View>
    );
  } else if (isFailed) {
    content = (
      <>
        {onSave ? (
          <SaveAudioButton
            onSave={onSave}
            isSaving={isSavingAudio === true}
            style={secondaryButtonStyle}
          />
        ) : null}
        <Pressable
          onPress={onRetry}
          accessibilityRole="button"
          accessibilityLabel={t("message.dictation.retry")}
          style={primaryButtonStyle}
        >
          <RefreshCcw size={theme.iconSize.lg} color={theme.colors.accent} strokeWidth={2.5} />
        </Pressable>
      </>
    );
  } else {
    content = (
      <>
        <Pressable
          onPress={onAccept}
          accessibilityRole="button"
          accessibilityLabel={t("message.dictation.insert")}
          style={secondaryButtonStyle}
        >
          <Pencil
            size={theme.iconSize.lg}
            color={theme.colors.accentForeground}
            strokeWidth={2.5}
          />
        </Pressable>
        {onAcceptAndQueue ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Queue recorded message"
            disabled={actionsDisabled}
            onPress={onAcceptAndQueue}
            style={queueButtonStyle}
          >
            <ListPlus size={theme.iconSize.lg} color={theme.colors.accentForeground} />
          </Pressable>
        ) : null}
        <Pressable
          onPress={onAcceptAndSend}
          accessibilityRole="button"
          accessibilityLabel={t("message.dictation.insertAndSend")}
          style={primaryButtonStyle}
        >
          <ArrowUp size={theme.iconSize.lg} color={theme.colors.accent} strokeWidth={2.5} />
        </Pressable>
      </>
    );
  }

  return (
    <View
      style={[
        overlayStyles.actionButtonsContainer,
        touch && overlayStyles.touchActionButtonsContainer,
      ]}
    >
      {content}
    </View>
  );
}

export function DictationOverlay({
  volume,
  duration,
  isRecording,
  isProcessing,
  status,
  errorText,
  onCancel,
  onAccept,
  onAcceptAndSend,
  onAcceptAndQueue,
  onRetry,
  onDiscard,
  onSave,
  isSavingAudio,
  persistenceNotice,
  otherUnsentAction,
}: Omit<DictationControlsProps, "onStart" | "disabled" | "transcript"> & {
  /** Opens the Unsent recordings list; shown in the failed state when others exist. */
  otherUnsentAction?: { label: string; onPress: () => void } | null;
  errorText?: string;
  /** Saves the unsent recording as an audio file; shown in the failed state. */
  onSave?: () => void;
  /** The file is being built; the button waits so presses cannot start a second build. */
  isSavingAudio?: boolean;
  persistenceNotice?: string;
}) {
  const { theme } = useUnistyles();
  const touch = useVortonTouch();
  const mobileComposer = useMobileComposerLayout();
  const windowEdges = useWindowEdges(mobileComposer.enabled);
  const { t } = useTranslation();
  const isFailed = status === "failed";
  const showActiveState = isRecording || isProcessing || isFailed;
  const actionsDisabled = isProcessing;
  const handleCancel = isFailed && onDiscard ? onDiscard : onCancel;
  const statusText = useOverlayStatusText({
    status,
    isProcessing,
    errorText,
    notice: persistenceNotice,
  });
  const hasStatusBanner = Boolean(statusText || otherUnsentAction);

  const containerStyle = useMemo(
    () => [
      overlayStyles.container,
      { backgroundColor: theme.colors.accent },
      mobileComposer.enabled && [
        overlayStyles.mobileContainer,
        { paddingBottom: mobileComposer.bottomPadding },
      ],
    ],
    [theme.colors.accent, mobileComposer.enabled, mobileComposer.bottomPadding],
  );
  const overlayCancelButtonStyle = useMemo(
    () => [
      overlayStyles.cancelButton,
      actionsDisabled && !isFailed && overlayStyles.buttonDisabled,
    ],
    [actionsDisabled, isFailed],
  );
  const overlayTimerTextStyle = useMemo(
    () => [
      overlayStyles.timerText,
      mobileComposer.enabled && overlayStyles.mobileTimerText,
      { color: theme.colors.accentForeground },
    ],
    [theme.colors.accentForeground, mobileComposer.enabled],
  );
  const overlayTranscriptTextStyle = useMemo(
    () => [overlayStyles.transcriptText, { color: theme.colors.accentForeground, opacity: 0.95 }],
    [theme.colors.accentForeground],
  );
  const mobileBackgroundStyle = useMemo(
    () => [
      overlayStyles.mobileBackground,
      {
        left: -windowEdges.edges.left,
        right: -windowEdges.edges.right,
        bottom: -windowEdges.edges.bottom,
        backgroundColor: theme.colors.accent,
      },
    ],
    [windowEdges.edges, theme.colors.accent],
  );
  const mobileFadeStyle = useMemo(
    () => [
      overlayStyles.mobileFade,
      { left: -windowEdges.edges.left, right: -windowEdges.edges.right },
    ],
    [windowEdges.edges],
  );

  if (!showActiveState) {
    return null;
  }

  const controlsRow = (
    <View style={[overlayStyles.controlsRow, mobileComposer.enabled && overlayStyles.mobileRow]}>
      <Pressable
        onPress={handleCancel}
        disabled={actionsDisabled && !isFailed}
        accessibilityRole="button"
        accessibilityLabel={t("message.dictation.cancel")}
        style={overlayCancelButtonStyle}
      >
        <X size={theme.iconSize.lg} color={theme.colors.accentForeground} strokeWidth={2.5} />
      </Pressable>

      <View
        pointerEvents={touch ? "box-none" : "auto"}
        style={[
          overlayStyles.centerContainer,
          mobileComposer.enabled && overlayStyles.mobileCenter,
        ]}
      >
        <View
          style={[overlayStyles.meterRow, mobileComposer.enabled && overlayStyles.mobileMeterRow]}
        >
          <VolumeMeter
            volume={volume}
            isMuted={false}
            isSpeaking={false}
            orientation="horizontal"
            variant="compact"
            color={theme.colors.accentForeground}
          />
          <Text style={overlayTimerTextStyle}>{formatDuration(duration)}</Text>
        </View>
        {!mobileComposer.enabled && hasStatusBanner ? (
          <>
            <OverlayStatusLine
              text={statusText}
              isFailed={isFailed}
              hasNotice={Boolean(persistenceNotice)}
              style={overlayTranscriptTextStyle}
            />
            <OverlayUnsentLink action={otherUnsentAction} />
          </>
        ) : null}
      </View>

      <DictationOverlayActions
        actionsDisabled={actionsDisabled}
        isFailed={isFailed}
        touch={touch}
        onSave={onSave}
        isSavingAudio={isSavingAudio}
        onRetry={onRetry}
        onAccept={onAccept}
        onAcceptAndQueue={onAcceptAndQueue}
        onAcceptAndSend={onAcceptAndSend}
      />
    </View>
  );

  return (
    <View
      ref={windowEdges.ref}
      onLayout={windowEdges.onLayout}
      style={containerStyle}
      testID="dictation-overlay"
    >
      {mobileComposer.enabled ? (
        <>
          <EdgeFade edge="bottom" solidFraction={0} backdrop="accent" style={mobileFadeStyle} />
          <View
            pointerEvents="none"
            testID="mobile-recording-background"
            style={mobileBackgroundStyle}
          />
        </>
      ) : null}
      {mobileComposer.enabled && hasStatusBanner ? (
        <View style={overlayStyles.mobileStatusSlot}>
          <OverlayStatusLine
            text={statusText}
            isFailed={isFailed}
            hasNotice={Boolean(persistenceNotice)}
            style={overlayTranscriptTextStyle}
          />
          <OverlayUnsentLink action={otherUnsentAction} />
        </View>
      ) : null}
      {controlsRow}
    </View>
  );
}

const BUTTON_SIZE = 32;

const styles = StyleSheet.create((theme) => ({
  micButton: {
    width: BUTTON_SIZE,
    height: BUTTON_SIZE,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface0,
  },
  activeContainer: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  meterWrapper: {
    width: 80,
    alignItems: "center",
    justifyContent: "center",
  },
  timerText: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    fontVariant: ["tabular-nums"],
  },
  actionGroup: {
    flexDirection: "row",
    gap: theme.spacing[2],
  },
  actionButton: {
    width: BUTTON_SIZE,
    height: BUTTON_SIZE,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: theme.borderWidth[1],
  },
  actionButtonCancel: {
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface0,
  },
  actionButtonSecondary: {
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface0,
  },
  actionButtonConfirm: {
    borderColor: theme.colors.foreground,
    backgroundColor: theme.colors.foreground,
  },
  buttonDisabled: {
    opacity: 0.4,
  },
  loadingContainer: {
    width: BUTTON_SIZE,
    height: BUTTON_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  statusLabel: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
}));

const OVERLAY_BUTTON_SIZE = 44;
const MOBILE_SOLID_OVERHANG = 4;
const MOBILE_FADE_HEIGHT = 12;

const overlayStyles = StyleSheet.create((theme) => ({
  mobileContainer: {
    backgroundColor: "transparent",
    borderRadius: 0,
    minHeight: 0,
    paddingHorizontal: 0,
    paddingTop: theme.spacing[2],
    gap: theme.spacing[2],
  },
  // Full-bleed to the window's sides and bottom (see useWindowEdges). A tight top fade avoids
  // bleeding up into cards above the composer.
  mobileBackground: { position: "absolute", top: -MOBILE_SOLID_OVERHANG },
  mobileFade: {
    position: "absolute",
    top: -MOBILE_SOLID_OVERHANG - MOBILE_FADE_HEIGHT,
    height: MOBILE_FADE_HEIGHT,
  },
  mobileStatusSlot: {
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[3],
    gap: theme.spacing[1],
  },
  container: {
    flexDirection: "column",
    alignItems: "stretch",
    justifyContent: "center",
    width: "100%",
    borderRadius: theme.borderRadius["2xl"],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: 10,
    minHeight: FOOTER_HEIGHT,
  },
  controlsRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    width: "100%",
    gap: theme.spacing[3],
  },
  // Match the mobile composer's horizontal button inset (12px padding + 1px border - 6px row bleed).
  mobileRow: {
    paddingHorizontal: 7,
    gap: theme.spacing[2],
  },
  cancelButton: {
    width: OVERLAY_BUTTON_SIZE,
    height: OVERLAY_BUTTON_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: "rgba(0, 0, 0, 0.15)",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  centerContainer: {
    flex: 1,
    minWidth: 0,
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[0.5],
  },
  mobileCenter: {
    gap: 0,
  },
  meterRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
  },
  mobileMeterRow: {
    gap: theme.spacing[2],
  },
  timerText: {
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    fontVariant: ["tabular-nums"],
  },
  mobileTimerText: {
    fontSize: theme.fontSize.base,
  },
  transcriptText: {
    fontSize: theme.fontSize.sm,
    lineHeight: 18,
    fontWeight: theme.fontWeight.normal,
    textAlign: "center",
    paddingHorizontal: theme.spacing[2],
    opacity: 0.9,
  },
  actionButtonsContainer: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 0,
  },
  touchActionButtonsContainer: {
    gap: theme.spacing[1.5],
  },
  actionButton: {
    width: OVERLAY_BUTTON_SIZE,
    height: OVERLAY_BUTTON_SIZE,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  loadingContainer: {
    width: OVERLAY_BUTTON_SIZE,
    height: OVERLAY_BUTTON_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
}));

const OVERLAY_ACCEPT_BUTTON_BG = { backgroundColor: "rgba(255, 255, 255, 0.25)" };
