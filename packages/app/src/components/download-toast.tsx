import { useWindowDimensions } from "@/appearance/interface-geometry";
import { getInterfaceScale } from "@/appearance/interface-zoom";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { ScrollView } from "@/components/ui/scroll-view";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { getOverlayRoot, OVERLAY_Z } from "@/lib/overlay-root";
import {
  formatBytes,
  formatEta,
  formatSpeed,
  useDownloadStore,
  type Download,
} from "@/stores/download-store";
import { formatDuration } from "@/utils/duration";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  Check,
  ChevronDown,
  ChevronUp,
  CircleSlash,
  GripHorizontal,
  X,
  XCircle,
} from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AccessibilityInfo,
  PanResponder,
  Text,
  View,
  type LayoutChangeEvent,
  type PointerEvent as RNPointerEvent,
  type ViewStyle,
} from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import {
  coordsFromCornerPosition,
  cornerAnchorStyle,
  cornerPositionFromCoords,
  DEFAULT_DOWNLOAD_CARD_POSITION,
  DOWNLOAD_CARD_EDGE_MARGIN,
  readStoredDownloadCardPosition,
  writeStoredDownloadCardPosition,
  type CardSize,
  type CornerAnchorPosition,
} from "./download-card-position";

const AUTO_DISMISS_COMPLETE_MS = 3000;
const AUTO_DISMISS_CANCELLED_MS = 2500;
const DRAG_THRESHOLD_PX = 4;
const CARD_MAX_WIDTH = 360;
const CARD_MIN_WIDTH = 240;
const LIST_MAX_HEIGHT = 280;

function formatCompactValue(value: number): string {
  return value >= 100 ? `${Math.round(value)}` : value.toFixed(1).replace(/\.0$/, "");
}

function formatBytePair(written: number, total: number): string {
  if (total < 1024) {
    return `${Math.round(written)} / ${Math.round(total)} B`;
  }
  if (total < 1024 * 1024) {
    return `${formatCompactValue(written / 1024)} / ${formatCompactValue(total / 1024)} KB`;
  }
  if (total < 1024 * 1024 * 1024) {
    return `${formatCompactValue(written / (1024 * 1024))} / ${formatCompactValue(total / (1024 * 1024))} MB`;
  }
  return `${formatCompactValue(written / (1024 * 1024 * 1024))} / ${formatCompactValue(total / (1024 * 1024 * 1024))} GB`;
}

function getDownloadStatusText(download: Download, t: TFunction): string {
  if (download.status === "downloading") {
    const progress = download.progress;
    if (progress && progress.totalBytes > 0) {
      const percent = Math.round(progress.percent * 100);
      const parts = [`${percent}%`, formatBytePair(progress.bytesWritten, progress.totalBytes)];
      if (progress.speed > 0) {
        parts.push(formatSpeed(progress.speed));
      }
      if (progress.eta > 0 && percent < 100) {
        parts.push(`${formatEta(progress.eta)} left`);
      }
      return parts.join(" · ");
    }
    if (progress && progress.bytesWritten > 0) {
      const parts = ["Downloading", formatBytes(progress.bytesWritten)];
      if (progress.speed > 0) {
        parts.push(formatSpeed(progress.speed));
      }
      return parts.join(" · ");
    }
    if (download.phase === "saving") {
      return "Saving...";
    }
    if (download.phase === "downloading") {
      return download.totalBytes !== undefined && download.totalBytes > 0
        ? `Downloading · ${formatBytes(download.totalBytes)}`
        : "Downloading...";
    }
    return t("common.states.starting");
  }
  if (download.status === "complete") {
    return download.totalBytes !== undefined && download.totalBytes > 0
      ? `${t("common.states.downloadComplete")} · ${formatBytes(download.totalBytes)}`
      : t("common.states.downloadComplete");
  }
  if (download.status === "cancelled") {
    return "Cancelled";
  }
  return download.message ?? t("common.states.downloadFailed");
}

function getHeaderSummary(downloads: Download[]): string {
  let active = 0;
  let failed = 0;
  let complete = 0;
  let cancelled = 0;
  for (const item of downloads) {
    if (item.status === "downloading") active += 1;
    else if (item.status === "error") failed += 1;
    else if (item.status === "complete") complete += 1;
    else cancelled += 1;
  }
  const parts: string[] = [];
  if (active > 0) parts.push(`${active} active`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (active === 0 && failed === 0 && complete > 0) parts.push(`${complete} complete`);
  if (active === 0 && failed === 0 && complete === 0 && cancelled > 0) {
    parts.push(`${cancelled} cancelled`);
  }
  return parts.join(" · ");
}

function getAggregateProgress(downloads: Download[]): number | null {
  let totalBytes = 0;
  let writtenBytes = 0;
  let hasDeterminate = false;
  for (const item of downloads) {
    if (item.status !== "downloading") continue;
    if (item.progress && item.progress.totalBytes > 0) {
      hasDeterminate = true;
      totalBytes += item.progress.totalBytes;
      writtenBytes += Math.min(item.progress.bytesWritten, item.progress.totalBytes);
    }
  }
  if (!hasDeterminate || totalBytes <= 0) return null;
  return Math.min(1, writtenBytes / totalBytes);
}

function isInteractiveEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof Element === "undefined" || !(target instanceof Element)) {
    return false;
  }
  return Boolean(target.closest('button, [role="button"], a, input, textarea, select'));
}

function measureWebCardBounds(
  cardEl: HTMLElement | null,
  position: CornerAnchorPosition,
  fallbackSize: CardSize,
  insets: { top: number; right: number; bottom: number; left: number },
): { originLeft: number; originTop: number; width: number; height: number } {
  const scale = getInterfaceScale();
  const rect = cardEl?.getBoundingClientRect?.();
  if (rect && rect.width > 0 && rect.height > 0) {
    return {
      originLeft: rect.left / scale,
      originTop: rect.top / scale,
      width: rect.width / scale,
      height: rect.height / scale,
    };
  }
  const fallback = coordsFromCornerPosition(
    position,
    fallbackSize,
    { width: window.innerWidth / scale, height: window.innerHeight / scale },
    insets,
  );
  return {
    originLeft: fallback.left,
    originTop: fallback.top,
    width: fallbackSize.width,
    height: fallbackSize.height,
  };
}

function startWebCardDrag(params: {
  cardEl: HTMLElement | null;
  pointerId: number;
  startX: number;
  startY: number;
  originLeft: number;
  originTop: number;
  width: number;
  height: number;
  getInsets: () => { top: number; right: number; bottom: number; left: number };
  onPosition: (next: CornerAnchorPosition) => void;
  onDraggingChange: (active: boolean) => void;
  onComplete: () => void;
}): () => void {
  const {
    cardEl,
    pointerId,
    startX,
    startY,
    originLeft,
    originTop,
    width,
    height,
    getInsets,
    onPosition,
    onDraggingChange,
    onComplete,
  } = params;

  let moved = false;
  let latestPosition: CornerAnchorPosition | null = null;
  let previousBodyCursor = "";

  const onPointerMove = (moveEvent: PointerEvent) => {
    if (pointerId !== 0 && moveEvent.pointerId !== pointerId) return;
    const dx = moveEvent.clientX - startX;
    const dy = moveEvent.clientY - startY;
    if (!moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      moved = true;
      onDraggingChange(true);
      previousBodyCursor = document.body.style.cursor;
      document.body.style.cursor = "grabbing";
      try {
        cardEl?.setPointerCapture?.(pointerId);
      } catch {
        // Synthetic pointer events in tests may not support capture.
      }
    }
    moveEvent.preventDefault();
    const scale = getInterfaceScale();
    const next = cornerPositionFromCoords(
      originLeft + dx / scale,
      originTop + dy / scale,
      { width, height },
      { width: window.innerWidth / scale, height: window.innerHeight / scale },
      getInsets(),
    );
    latestPosition = next;
    onPosition(next);
  };

  const cleanup = () => {
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", finishDrag);
    window.removeEventListener("pointercancel", finishDrag);
    if (moved) {
      try {
        if (cardEl?.hasPointerCapture?.(pointerId)) {
          cardEl.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore capture cleanup errors.
      }
      document.body.style.cursor = previousBodyCursor;
    }
    onComplete();
  };

  const finishDrag = (endEvent: PointerEvent) => {
    if (pointerId !== 0 && endEvent.pointerId !== pointerId) return;
    const wasMoved = moved;
    cleanup();
    if (wasMoved) {
      onDraggingChange(false);
      if (latestPosition) {
        writeStoredDownloadCardPosition(latestPosition);
      }
    }
  };

  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", finishDrag);
  window.addEventListener("pointercancel", finishDrag);
  return cleanup;
}

// The region stays mounted when the card folds. Only a terminal status changes its text.
function DownloadAnnouncement({ download, t }: { download: Download; t: TFunction }) {
  const { fileName, status } = download;
  const [message, setMessage] = useState("");
  const announced = useRef(false);
  useEffect(() => {
    if (announced.current || (status !== "complete" && status !== "error")) return;
    announced.current = true;
    const outcome =
      status === "complete"
        ? t("common.states.downloadComplete")
        : t("common.states.downloadFailed");
    const announcement = `${outcome}. ${fileName}`;
    if (isWeb) {
      setMessage(announcement);
    } else {
      AccessibilityInfo.announceForAccessibilityWithOptions(announcement, { queue: true });
    }
  }, [fileName, status, t]);

  return isWeb ? (
    <Text aria-live="polite" style={styles.visuallyHidden}>
      {message}
    </Text>
  ) : null;
}

export function DownloadToast() {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const viewport = useWindowDimensions();

  const downloads = useDownloadStore((state) => state.downloads);
  const cancelDownload = useDownloadStore((state) => state.cancelDownload);
  const dismissDownload = useDownloadStore((state) => state.dismissDownload);
  const dismissAllCompleted = useDownloadStore((state) => state.dismissAllCompleted);

  const downloadList = useMemo(() => Array.from(downloads.values()), [downloads]);
  const activeCount = useMemo(
    () => downloadList.filter((item) => item.status === "downloading").length,
    [downloadList],
  );
  const finishedCount = downloadList.length - activeCount;
  const hasErrors = useMemo(
    () => downloadList.some((item) => item.status === "error"),
    [downloadList],
  );

  const [collapsed, setCollapsed] = useState(false);
  const [position, setPosition] = useState<CornerAnchorPosition>(readStoredDownloadCardPosition);
  const [isDragging, setIsDragging] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const cardWidth = useMemo(() => {
    const available = viewport.width - insets.left - insets.right - DOWNLOAD_CARD_EDGE_MARGIN * 2;
    if (available <= 0) return CARD_MIN_WIDTH;
    return Math.min(CARD_MAX_WIDTH, Math.max(Math.min(CARD_MIN_WIDTH, available), available));
  }, [viewport.width, insets.left, insets.right]);

  const [cardSize, setCardSize] = useState<CardSize>({ width: cardWidth, height: 112 });

  const cardRef = useRef<View | null>(null);
  const headerRef = useRef<View | null>(null);
  const webDragCleanupRef = useRef<(() => void) | null>(null);
  const lastHeaderPressRef = useRef(0);
  const positionRef = useRef(position);
  positionRef.current = position;
  const cardSizeRef = useRef(cardSize);
  cardSizeRef.current = cardSize;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const insetsRef = useRef(insets);
  insetsRef.current = insets;

  useEffect(() => () => webDragCleanupRef.current?.(), []);

  // Reset collapsed state once all downloads clear so the next download starts expanded.
  useEffect(() => {
    if (downloadList.length === 0) {
      setCollapsed(false);
      setIsHovered(false);
    }
  }, [downloadList.length]);

  // Live 1-second ticker only while at least one download is active.
  useEffect(() => {
    if (activeCount === 0) return;
    setNow(Date.now());
    const interval = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => clearInterval(interval);
  }, [activeCount]);

  // Independent per-download auto-dismiss for completed and cancelled items.
  // Errors never auto-dismiss; hover or active drag pauses pending timers.
  const remainingDismissMsRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const remaining = remainingDismissMsRef.current;
    const activeAutoDismissIds = new Set<string>();

    for (const item of downloadList) {
      if (item.status === "complete" || item.status === "cancelled") {
        activeAutoDismissIds.add(item.id);
        if (!remaining.has(item.id)) {
          remaining.set(
            item.id,
            item.status === "complete" ? AUTO_DISMISS_COMPLETE_MS : AUTO_DISMISS_CANCELLED_MS,
          );
        }
      }
    }

    for (const trackedId of Array.from(remaining.keys())) {
      if (!activeAutoDismissIds.has(trackedId)) {
        remaining.delete(trackedId);
      }
    }

    if (isHovered || isDragging || activeAutoDismissIds.size === 0) {
      return;
    }

    const startedAt = Date.now();
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    for (const id of activeAutoDismissIds) {
      const delay = remaining.get(id) ?? AUTO_DISMISS_COMPLETE_MS;
      timers.push(
        setTimeout(
          () => {
            remaining.delete(id);
            dismissDownload(id);
          },
          Math.max(0, delay),
        ),
      );
    }

    return () => {
      const elapsed = Date.now() - startedAt;
      for (const timer of timers) {
        clearTimeout(timer);
      }
      for (const id of activeAutoDismissIds) {
        const prev = remaining.get(id);
        if (prev !== undefined) {
          remaining.set(id, Math.max(0, prev - elapsed));
        }
      }
    };
  }, [downloadList, dismissDownload, isHovered, isDragging]);

  // Web pointer dragging across the card (ignoring interactive buttons) + double-click header reset.
  const handleWebPointerDown = useCallback((event: RNPointerEvent) => {
    if (!isWeb || typeof window === "undefined" || webDragCleanupRef.current) return;
    const native = event.nativeEvent as unknown as PointerEvent;
    if ((native.button ?? 0) !== 0 && native.pointerType === "mouse") return;
    if (isInteractiveEventTarget(native.target)) return;

    const headerEl = headerRef.current as unknown as HTMLElement | null;
    if (headerEl && native.target instanceof Node && headerEl.contains(native.target)) {
      const nowMs = Date.now();
      if (nowMs - lastHeaderPressRef.current < 350) {
        lastHeaderPressRef.current = 0;
        setPosition(DEFAULT_DOWNLOAD_CARD_POSITION);
        writeStoredDownloadCardPosition(DEFAULT_DOWNLOAD_CARD_POSITION);
        return;
      }
      lastHeaderPressRef.current = nowMs;
    }

    const cardEl =
      (cardRef.current as unknown as HTMLElement | null) ??
      (event.currentTarget as unknown as HTMLElement | null);
    const bounds = measureWebCardBounds(
      cardEl,
      positionRef.current,
      cardSizeRef.current,
      insetsRef.current,
    );

    webDragCleanupRef.current = startWebCardDrag({
      cardEl,
      pointerId: native.pointerId ?? 0,
      startX: native.clientX,
      startY: native.clientY,
      ...bounds,
      getInsets: () => insetsRef.current,
      onPosition: setPosition,
      onDraggingChange: setIsDragging,
      onComplete: () => {
        webDragCleanupRef.current = null;
      },
    });
  }, []);

  // Pause auto-dismiss while hovering the card on web.
  const hasDownloads = downloadList.length > 0;
  useEffect(() => {
    if (!isWeb || !hasDownloads) return;
    const cardEl = cardRef.current as unknown as HTMLElement | null;
    if (!cardEl) return;
    const onEnter = () => setIsHovered(true);
    const onLeave = () => setIsHovered(false);
    cardEl.addEventListener("pointerenter", onEnter);
    cardEl.addEventListener("pointerleave", onLeave);
    return () => {
      cardEl.removeEventListener("pointerenter", onEnter);
      cardEl.removeEventListener("pointerleave", onLeave);
    };
  }, [hasDownloads]);

  // Native PanResponder dragging on the header bar.
  const nativeDragOriginRef = useRef<{ left: number; top: number } | null>(null);
  const nativePanResponder = useMemo(() => {
    if (isWeb) return null;
    return PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_event, gestureState) =>
        Math.hypot(gestureState.dx, gestureState.dy) >= DRAG_THRESHOLD_PX,
      onPanResponderGrant: () => {
        nativeDragOriginRef.current = coordsFromCornerPosition(
          positionRef.current,
          cardSizeRef.current,
          viewportRef.current,
          insetsRef.current,
        );
        setIsDragging(true);
      },
      onPanResponderMove: (_event, gestureState) => {
        const origin = nativeDragOriginRef.current;
        if (!origin) return;
        const next = cornerPositionFromCoords(
          origin.left + gestureState.dx,
          origin.top + gestureState.dy,
          cardSizeRef.current,
          viewportRef.current,
          insetsRef.current,
        );
        setPosition(next);
      },
      onPanResponderRelease: () => {
        nativeDragOriginRef.current = null;
        setIsDragging(false);
      },
      onPanResponderTerminate: () => {
        nativeDragOriginRef.current = null;
        setIsDragging(false);
      },
    });
  }, []);

  const handleCardLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (width <= 0 || height <= 0) return;
    setCardSize((prev) =>
      Math.abs(prev.width - width) < 1 && Math.abs(prev.height - height) < 1
        ? prev
        : { width, height },
    );
  }, []);

  const toggleCollapsed = useCallback(() => {
    setCollapsed((prev) => !prev);
  }, []);

  const anchoredPositionStyle = useMemo<ViewStyle>(
    () =>
      cornerAnchorStyle(position, { width: cardWidth, height: cardSize.height }, viewport, insets),
    [position, cardWidth, cardSize.height, viewport, insets],
  );

  const listMaxHeight = useMemo(() => {
    const available = viewport.height - insets.top - insets.bottom - 140;
    return Math.min(LIST_MAX_HEIGHT, Math.max(120, available));
  }, [viewport.height, insets.top, insets.bottom]);

  const headerSummary = useMemo(() => getHeaderSummary(downloadList), [downloadList]);
  const aggregateProgress = useMemo(() => getAggregateProgress(downloadList), [downloadList]);

  if (downloadList.length === 0) {
    return null;
  }

  const expandIcon = (position.anchorY === "bottom") === collapsed ? ChevronUp : ChevronDown;
  let dragHandleStyle: ViewStyle | null = null;
  if (isWeb) {
    dragHandleStyle = isDragging ? styles.dragHandleGrabbing : styles.dragHandleGrab;
  }

  const overlay = (
    <View
      style={styles.viewportLayer}
      pointerEvents={isWeb ? undefined : "box-none"}
      collapsable={false}
    >
      {downloadList.map((download) => (
        <DownloadAnnouncement key={download.id} download={download} t={t} />
      ))}
      <View
        ref={cardRef}
        onLayout={handleCardLayout}
        onPointerDown={isWeb ? handleWebPointerDown : undefined}
        testID="download-toast"
        style={[styles.card, { width: cardWidth }, anchoredPositionStyle, dragHandleStyle]}
      >
        <View
          ref={headerRef}
          testID="download-card-header"
          {...(nativePanResponder ? nativePanResponder.panHandlers : {})}
          style={[styles.header, !collapsed ? styles.headerExpanded : null]}
        >
          <View style={styles.headerLeading}>
            <GripHorizontal size={14} color={theme.colors.foregroundExtraMuted} />
            {collapsed ? (
              <HeaderStatusGlyph
                activeCount={activeCount}
                hasErrors={hasErrors}
                accentColor={theme.colors.accent}
                successColor={theme.colors.statusSuccess}
                dangerColor={theme.colors.statusDanger}
              />
            ) : null}
            <Text style={styles.headerTitle} numberOfLines={1}>
              Downloads
            </Text>
            {headerSummary ? (
              <Text style={styles.headerSummary} numberOfLines={1}>
                {headerSummary}
              </Text>
            ) : null}
          </View>
          <View style={styles.headerActions}>
            {finishedCount > 0 && downloadList.length > 1 ? (
              <Button
                variant="ghost"
                size="sm"
                onPress={dismissAllCompleted}
                testID="download-clear-finished"
                accessibilityLabel="Clear finished downloads"
              >
                Clear
              </Button>
            ) : null}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  leftIcon={expandIcon}
                  onPress={toggleCollapsed}
                  testID="download-toggle-collapse"
                  accessibilityLabel={collapsed ? "Expand downloads" : "Collapse downloads"}
                />
              </TooltipTrigger>
              <TooltipContent side="top">
                <TooltipText label={collapsed ? "Expand" : "Collapse"} />
              </TooltipContent>
            </Tooltip>
          </View>
        </View>

        {collapsed && activeCount > 0 ? (
          <DownloadProgressTrack percent={aggregateProgress} />
        ) : null}

        {!collapsed ? (
          <ScrollView
            style={[styles.list, { maxHeight: listMaxHeight }]}
            contentContainerStyle={styles.listContent}
            bounces={false}
            keyboardShouldPersistTaps="handled"
          >
            {downloadList.map((download, index) => (
              <DownloadRow
                key={download.id}
                download={download}
                isFirst={index === 0}
                now={now}
                t={t}
                onCancel={cancelDownload}
                onDismiss={dismissDownload}
              />
            ))}
          </ScrollView>
        ) : null}
      </View>
    </View>
  );

  if (isWeb && typeof document !== "undefined") {
    return createPortal(overlay, getOverlayRoot());
  }

  return overlay;
}

function HeaderStatusGlyph({
  activeCount,
  hasErrors,
  accentColor,
  successColor,
  dangerColor,
}: {
  activeCount: number;
  hasErrors: boolean;
  accentColor: string;
  successColor: string;
  dangerColor: string;
}) {
  if (activeCount > 0) {
    return <LoadingSpinner size={14} color={accentColor} accessibilityLabel="Downloads active" />;
  }
  if (hasErrors) {
    return <XCircle size={14} color={dangerColor} />;
  }
  return <Check size={14} color={successColor} />;
}

function DownloadRow({
  download,
  isFirst,
  now,
  t,
  onCancel,
  onDismiss,
}: {
  download: Download;
  isFirst: boolean;
  now: number;
  t: TFunction;
  onCancel: (id: string) => void;
  onDismiss: (id: string) => void;
}) {
  const { theme } = useUnistyles();
  const isDownloading = download.status === "downloading";
  const isError = download.status === "error";
  const elapsedMs = Math.max(0, (download.finishedAt ?? now) - download.startedAt);
  const elapsedLabel = formatDuration(elapsedMs);
  const statusText = getDownloadStatusText(download, t);
  const determinatePercent =
    isDownloading && download.progress && download.progress.totalBytes > 0
      ? download.progress.percent
      : null;

  const handleAction = useCallback(() => {
    if (isDownloading) {
      onCancel(download.id);
    } else {
      onDismiss(download.id);
    }
  }, [download.id, isDownloading, onCancel, onDismiss]);

  return (
    <View
      style={[styles.row, !isFirst ? styles.rowDivider : null]}
      testID={`download-item-${download.id}`}
    >
      <View style={styles.rowIconSlot}>
        {isDownloading ? (
          <LoadingSpinner
            size={16}
            color={theme.colors.accent}
            accessibilityLabel={`Downloading ${download.fileName}`}
          />
        ) : null}
        {download.status === "complete" ? (
          <Check size={16} color={theme.colors.statusSuccess} />
        ) : null}
        {download.status === "cancelled" ? (
          <CircleSlash size={16} color={theme.colors.foregroundMuted} />
        ) : null}
        {isError ? <XCircle size={16} color={theme.colors.statusDanger} /> : null}
      </View>

      <View style={styles.rowBody}>
        <View style={styles.rowTopLine}>
          <Text style={styles.fileName} numberOfLines={1} ellipsizeMode="middle">
            {download.fileName}
          </Text>
          <Text style={styles.elapsed} testID={`download-elapsed-${download.id}`}>
            {elapsedLabel}
          </Text>
        </View>

        <Text
          style={[styles.status, isError ? styles.statusError : null]}
          numberOfLines={isError ? 2 : 1}
        >
          {statusText}
        </Text>

        {isDownloading ? <DownloadProgressTrack percent={determinatePercent} /> : null}
      </View>

      <View style={styles.rowAction}>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              leftIcon={X}
              onPress={handleAction}
              testID={
                isDownloading ? `download-cancel-${download.id}` : `download-dismiss-${download.id}`
              }
              accessibilityLabel={
                isDownloading ? `Cancel ${download.fileName}` : `Dismiss ${download.fileName}`
              }
            />
          </TooltipTrigger>
          <TooltipContent side="top">
            <TooltipText label={isDownloading ? "Cancel download" : "Dismiss"} />
          </TooltipContent>
        </Tooltip>
      </View>
    </View>
  );
}

function DownloadProgressTrack({ percent }: { percent: number | null }) {
  if (percent !== null) {
    const clamped = Math.max(2, Math.min(100, Math.round(percent * 100)));
    return (
      <View style={styles.progressBar}>
        <View style={[styles.progressFill, { width: `${clamped}%` }]} />
      </View>
    );
  }
  return <IndeterminateProgressTrack />;
}

function IndeterminateProgressTrack() {
  const travel = useSharedValue(0);

  useEffect(() => {
    travel.value = 0;
    travel.value = withRepeat(
      withTiming(1, { duration: 1400, easing: Easing.inOut(Easing.ease) }),
      -1,
      true,
    );
    return () => cancelAnimation(travel);
  }, [travel]);

  const barStyle = useAnimatedStyle(() => ({
    left: `${travel.value * 68}%`,
  }));

  return (
    <View style={styles.progressBar}>
      <Animated.View style={[styles.progressIndeterminate, barStyle]} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  visuallyHidden: { position: "absolute", width: 1, height: 1, overflow: "hidden", opacity: 0 },
  viewportLayer: {
    position: isWeb ? ("fixed" as unknown as "absolute") : "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: OVERLAY_Z.toast,
    ...(isWeb ? { pointerEvents: "none" as const } : {}),
  },
  card: {
    position: "absolute",
    backgroundColor: theme.colors.surfaceSidebar,
    borderRadius: theme.borderRadius.xl,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.appearance ? theme.colors.popoverBorder : theme.colors.border,
    overflow: "hidden",
    ...(isWeb
      ? {
          pointerEvents: "auto" as const,
          userSelect: "none" as const,
          touchAction: "none" as const,
        }
      : {}),
    ...theme.shadow.lg,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[1.5],
    paddingVertical: theme.spacing[1.5],
    minHeight: 38,
    ...(isWeb ? { userSelect: "none" as const, touchAction: "none" as const } : {}),
  },
  headerExpanded: {
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
  },
  dragHandleGrab: {
    _web: { cursor: "grab" },
  },
  dragHandleGrabbing: {
    _web: { cursor: "grabbing" },
  },
  headerLeading: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  headerTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  headerSummary: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[0.5],
    flexShrink: 0,
  },
  list: {
    width: "100%",
  },
  listContent: {
    paddingVertical: theme.spacing[0.5],
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[1.5],
    paddingVertical: theme.spacing[2],
  },
  rowDivider: {
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.divider,
  },
  rowIconSlot: {
    width: 18,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  rowTopLine: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  fileName: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  elapsed: {
    flexShrink: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    fontVariant: ["tabular-nums"],
  },
  status: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  statusError: {
    color: theme.colors.statusDanger,
  },
  rowAction: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  progressBar: {
    height: 3,
    width: "100%",
    backgroundColor: theme.colors.surface3,
    borderRadius: theme.borderRadius.full,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    backgroundColor: theme.colors.accent,
    borderRadius: theme.borderRadius.full,
  },
  progressIndeterminate: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: "32%",
    backgroundColor: theme.colors.accent,
    borderRadius: theme.borderRadius.full,
  },
}));
