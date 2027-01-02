import {
  isModel3dMime,
  questionOptions,
  type AgentQuestion,
  type QuestionMediaItem,
  type QuestionOption,
} from "@getpaseo/protocol/agent-questions";
import {
  Box,
  Check,
  ChevronLeft,
  ChevronRight,
  Grid2X2,
  Image as ImageIcon,
  PanelBottomClose,
  PanelBottomOpen,
  PanelRightClose,
  PanelRightOpen,
} from "lucide-react-native";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ComponentRef,
} from "react";
import { Image, Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ClipPlayer } from "@/components/clip-player";
import { Model3dViewer } from "@/components/model-3d-viewer";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { AdaptiveModalSheet, FULL_SHEET_SNAP_POINTS } from "@/components/adaptive-modal-sheet";
import type { ContextBridge } from "@/components/ui/isolated-bottom-sheet-modal";
import { ArtifactLinkContext, useArtifactLinkOpener } from "@/previews/artifact-link-context";
import { Button } from "@/components/ui/button";
import { AutoGrowAnswerInput } from "./auto-grow-input";
import { LinkedText } from "@/components/ui/linked-text";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { useGlobalOverlayLayer } from "@/lib/overlay-root";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import {
  resolveAdaptiveMediaChromeLayout,
  type AdaptiveMediaChromePlacement,
  type MediaDimensions,
} from "@/utils/adaptive-media-layout";
import { ZoomableImage } from "@/components/zoomable-viewport/image";
import { demoQuestionMediaUri } from "@/demo/question-media";
import { useVortonTouch } from "@/vorton-touch";
import { optionButtonLabel } from "./model";

const MODAL_ICON = <TaskCardIcon kind="question" />;
const ThemedBoxIcon = withUnistyles(Box);
const ThemedImageIcon = withUnistyles(ImageIcon);
const ThemedChevronLeft = withUnistyles(ChevronLeft);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedGrid = withUnistyles(Grid2X2);
const ThemedPanelRightClose = withUnistyles(PanelRightClose);
const ThemedPanelRightOpen = withUnistyles(PanelRightOpen);
const ThemedPanelBottomClose = withUnistyles(PanelBottomClose);
const ThemedPanelBottomOpen = withUnistyles(PanelBottomOpen);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const extraMutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });
const fgIcon = (theme: Theme) => ({ color: theme.colors.foreground });
const GALLERY_SIDE_PANEL_WIDTH = 316;
const GALLERY_BOTTOM_DOCK_HEIGHT_WITH_STRIP = 148;
const GALLERY_BOTTOM_DOCK_HEIGHT_SINGLE = 96;
const GALLERY_NOTE_MAX_HEIGHT = 140;

export interface QuestionGallerySlide {
  key: string;
  mediaId: string;
  mimeType?: string;
  optionId: string;
  optionLabel: string;
  optionDescription?: string;
  optionNeedsNote?: boolean;
  caption?: string;
  indexInOption: number;
  optionTotal: number;
}

export function questionMediaUrl(httpBase: string, mediaId: string): string {
  return new URL(
    `/api/previews/question-media/${encodeURIComponent(mediaId)}`,
    httpBase,
  ).toString();
}

/** An image source for one of a question's pictures; the demo's samples are bundled, not fetched. */
export function questionMediaSource(
  httpBase: string | null,
  mediaId: string,
): { uri: string } | null {
  const sample = demoQuestionMediaUri(mediaId);
  if (sample) return { uri: sample };
  return httpBase ? { uri: questionMediaUrl(httpBase, mediaId) } : null;
}

/** Collect every frozen image attached across a question's choices, in option order. */
export function collectQuestionGallerySlides(question: AgentQuestion): QuestionGallerySlide[] {
  const options = questionOptions(question.input);
  const slides: QuestionGallerySlide[] = [];
  for (const option of options) {
    const items = optionFrozenMedia(option);
    items.forEach((item, index) => {
      slides.push({
        key: `${option.id}:${item.id}:${index}`,
        mediaId: item.id,
        mimeType: item.mimeType,
        optionId: option.id,
        optionLabel: optionButtonLabel(option),
        optionDescription: option.description,
        optionNeedsNote: option.needsNote === true,
        caption: item.caption,
        indexInOption: index,
        optionTotal: items.length,
      });
    });
  }
  return slides;
}

export function optionFrozenMedia(
  option: QuestionOption,
): Array<QuestionMediaItem & { id: string }> {
  return (option.media ?? []).filter(
    (item): item is QuestionMediaItem & { id: string } =>
      typeof item.id === "string" && item.id.length > 0,
  );
}

function selectActionLabel(isMulti: boolean, selected: boolean, label: string): string {
  if (!isMulti) return `Select ${label}`;
  return selected ? `Selected: ${label}` : `Include ${label}`;
}

function GalleryTilePreview({
  isModel,
  source,
  size,
  imageStyle,
  showModelLabel,
}: {
  isModel: boolean;
  source: { uri: string } | null;
  size: number;
  imageStyle: typeof styles.gridTileImage | typeof styles.stripImage;
  showModelLabel?: boolean;
}) {
  if (isModel) {
    return (
      <View style={styles.tilePlaceholder}>
        <ThemedBoxIcon size={size} uniProps={mutedIcon} />
        {showModelLabel ? <Text style={styles.gridTileSub}>3D Model</Text> : null}
      </View>
    );
  }
  if (source) {
    return (
      <Image
        source={source}
        style={imageStyle}
        resizeMode="cover"
        accessibilityIgnoresInvertColors
      />
    );
  }
  return (
    <View style={styles.tilePlaceholder}>
      <ThemedImageIcon size={size} uniProps={mutedIcon} />
    </View>
  );
}

function GalleryGridTile({
  slide,
  idx,
  active,
  httpBase,
  onChooseSlide,
}: {
  slide: QuestionGallerySlide;
  idx: number;
  active: boolean;
  httpBase: string | null;
  onChooseSlide: (idx: number) => void;
}) {
  const source = useMemo(
    () => questionMediaSource(httpBase, slide.mediaId),
    [httpBase, slide.mediaId],
  );
  const isModel = isModel3dMime(slide.mimeType);
  const press = useCallback(() => onChooseSlide(idx), [idx, onChooseSlide]);
  return (
    <PressHighlight
      onPress={press}
      style={[styles.gridTile, active && styles.gridTileActive]}
      accessibilityRole="button"
      accessibilityLabel={`${slide.optionLabel}${slide.caption ? `, ${slide.caption}` : ""}`}
    >
      <GalleryTilePreview
        isModel={isModel}
        source={source}
        size={24}
        imageStyle={styles.gridTileImage}
        showModelLabel
      />
      <View style={styles.gridTileCaption}>
        <Text style={styles.gridTileOption} numberOfLines={1}>
          {slide.optionLabel}
        </Text>
        {slide.caption ? (
          <Text style={styles.gridTileSub} numberOfLines={1}>
            {slide.caption}
          </Text>
        ) : null}
      </View>
    </PressHighlight>
  );
}

function GalleryStripTile({
  slide,
  idx,
  active,
  variant,
  httpBase,
  onChooseSlide,
}: {
  slide: QuestionGallerySlide;
  idx: number;
  active: boolean;
  variant: AdaptiveMediaChromePlacement;
  httpBase: string | null;
  onChooseSlide: (idx: number) => void;
}) {
  const source = useMemo(
    () => questionMediaSource(httpBase, slide.mediaId),
    [httpBase, slide.mediaId],
  );
  const isModel = isModel3dMime(slide.mimeType);
  const press = useCallback(() => onChooseSlide(idx), [idx, onChooseSlide]);
  const tileStyle = variant === "side" ? styles.sideStripTile : styles.stripTile;
  return (
    <PressHighlight
      onPress={press}
      style={[tileStyle, active && styles.stripTileActive]}
      accessibilityRole="button"
      accessibilityLabel={`Show ${slide.optionLabel}${slide.caption ? ` ${slide.caption}` : ""}`}
      testID={`question-gallery-thumb-${idx}`}
    >
      <GalleryTilePreview
        isModel={isModel}
        source={source}
        size={16}
        imageStyle={styles.stripImage}
      />
      <View style={styles.stripLabel} pointerEvents="none">
        <Text style={styles.stripLabelText} numberOfLines={1}>
          {slide.optionLabel}
        </Text>
      </View>
    </PressHighlight>
  );
}

function GalleryStage({
  current,
  httpBase,
  canNavigate,
  onPrev,
  onNext,
  onImageDimensions,
}: {
  current: QuestionGallerySlide;
  httpBase: string | null;
  canNavigate: boolean;
  onPrev: () => void;
  onNext: () => void;
  onImageDimensions: (mediaId: string, dimensions: MediaDimensions) => void;
}) {
  const source = useMemo(
    () => questionMediaSource(httpBase, current.mediaId),
    [current.mediaId, httpBase],
  );
  const handleImageDimensions = useCallback(
    (dims: MediaDimensions) => {
      onImageDimensions(current.mediaId, dims);
    },
    [current.mediaId, onImageDimensions],
  );
  const isClip = /^(audio|video)\//.test(current.mimeType ?? "");
  const isModel = isModel3dMime(current.mimeType);
  const isInteractive = isClip || isModel;
  const prevButtonStyle = isInteractive
    ? [styles.navButton, styles.navPrevInline]
    : [styles.navButton, styles.navButtonOverlay, styles.navPrevOverlay];
  const nextButtonStyle = isInteractive
    ? [styles.navButton, styles.navNextInline]
    : [styles.navButton, styles.navButtonOverlay, styles.navNextOverlay];
  return (
    <View style={styles.stageContainer}>
      {canNavigate ? (
        <PressHighlight
          onPress={onPrev}
          style={prevButtonStyle}
          accessibilityRole="button"
          accessibilityLabel="Previous item"
          testID="question-gallery-prev"
        >
          <ThemedChevronLeft size={22} uniProps={fgIcon} />
        </PressHighlight>
      ) : null}

      <View style={styles.stageImageWrap}>
        {source && isClip ? (
          <ClipPlayer
            key={current.mediaId}
            uri={source.uri}
            mime={current.mimeType!}
            label={current.caption || current.optionLabel}
          />
        ) : null}
        {source && isModel ? (
          <Model3dViewer
            key={current.mediaId}
            uri={source.uri}
            label={current.caption || current.optionLabel}
            testID="question-gallery-model-3d"
          />
        ) : null}
        {source && !isInteractive ? (
          <ZoomableImage
            key={current.mediaId}
            uri={source.uri}
            style={styles.stageImage}
            minScale={1}
            onDimensions={handleImageDimensions}
            accessibilityLabel={`${current.optionLabel}${current.caption ? ` — ${current.caption}` : ""}`}
            testID="question-gallery-image"
          />
        ) : null}
        {!source ? (
          <View style={styles.stageFallback}>
            <ThemedImageIcon size={36} uniProps={mutedIcon} />
            <Text style={styles.headerMeta}>
              Connect directly to this host to view full-resolution images.
            </Text>
          </View>
        ) : null}
      </View>

      {canNavigate ? (
        <PressHighlight
          onPress={onNext}
          style={nextButtonStyle}
          accessibilityRole="button"
          accessibilityLabel="Next image"
          testID="question-gallery-next"
        >
          <ThemedChevronRight size={22} uniProps={fgIcon} />
        </PressHighlight>
      ) : null}
    </View>
  );
}

const GALLERY_NAV_KEYS = ["ArrowLeft", "ArrowRight"] as const;

function useGalleryArrowNav({
  canNavigate,
  onPrev,
  onNext,
}: {
  canNavigate: boolean;
  onPrev: () => void;
  onNext: () => void;
}) {
  const modalLayer = useGlobalOverlayLayer("modal", true);
  const handleKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key === "ArrowLeft" && canNavigate) {
        event.preventDefault();
        event.stopPropagation();
        onPrev();
        return true;
      }
      if (event.key === "ArrowRight" && canNavigate) {
        event.preventDefault();
        event.stopPropagation();
        onNext();
        return true;
      }
      return false;
    },
    [canNavigate, onNext, onPrev],
  );
  return useOverlayRegistration({
    keys: GALLERY_NAV_KEYS,
    active: canNavigate,
    layer: modalLayer,
    focusBehavior: "none",
    manageFocus: false,
    onKeyDown: handleKeyDown,
  });
}

function GalleryGridToggleButton({
  showAllGrid,
  onToggle,
}: {
  showAllGrid: boolean;
  onToggle: () => void;
}) {
  const isTouch = useVortonTouch();
  const buttonStyle = useMemo(
    () => [
      styles.iconButton,
      isTouch ? styles.iconButtonTouch : styles.iconButtonDesktop,
      showAllGrid && styles.iconButtonActive,
    ],
    [isTouch, showAllGrid],
  );
  const label = showAllGrid ? "Single image view" : "View all tiles";
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          onPress={onToggle}
          style={buttonStyle}
          accessibilityRole="button"
          accessibilityLabel={label}
          testID="question-gallery-grid-toggle"
        >
          <ThemedGrid size={17} uniProps={fgIcon} />
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="bottom" offset={6}>
        <TooltipText label={label} />
      </TooltipContent>
    </Tooltip>
  );
}

function detailsToggleIcon(placement: AdaptiveMediaChromePlacement, showDetails: boolean) {
  if (placement === "side") {
    return showDetails ? ThemedPanelRightClose : ThemedPanelRightOpen;
  }
  return showDetails ? ThemedPanelBottomClose : ThemedPanelBottomOpen;
}

function GalleryDetailsToggleButton({
  placement,
  showDetails,
  onToggle,
}: {
  placement: AdaptiveMediaChromePlacement;
  showDetails: boolean;
  onToggle: () => void;
}) {
  const isTouch = useVortonTouch();
  const buttonStyle = useMemo(
    () => [
      styles.iconButton,
      isTouch ? styles.iconButtonTouch : styles.iconButtonDesktop,
      showDetails && styles.iconButtonActive,
    ],
    [isTouch, showDetails],
  );
  const label = showDetails ? "Hide details" : "Show details";
  const Icon = detailsToggleIcon(placement, showDetails);
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          onPress={onToggle}
          style={buttonStyle}
          accessibilityRole="button"
          accessibilityLabel={label}
          aria-pressed={showDetails}
          testID="question-gallery-details-toggle"
        >
          <Icon size={17} uniProps={fgIcon} />
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="bottom" offset={6}>
        <TooltipText label={label} />
      </TooltipContent>
    </Tooltip>
  );
}

interface GalleryChromeProps {
  current: QuestionGallerySlide;
  slides: readonly QuestionGallerySlide[];
  safeIndex: number;
  showAllGrid: boolean;
  httpBase: string | null;
  isOpen: boolean;
  isMulti: boolean;
  isCurrentSelected: boolean;
  canAnswer: boolean;
  hasAction: boolean;
  note?: string;
  noteResetKey?: string;
  onChangeNote?: (text: string) => void;
  noteInputRef?: React.RefObject<ComponentRef<typeof AutoGrowAnswerInput> | null>;
  onNoteFocusChange?: (focused: boolean) => void;
  onPrimaryAction: () => void;
  onChooseSlide: (idx: number) => void;
}

function GalleryNoteInput({
  note,
  noteResetKey,
  needsNote,
  canAnswer,
  onChangeNote,
  onSubmit,
  onFocusChange,
  inputRef,
  compact,
}: {
  note: string;
  noteResetKey?: string;
  needsNote: boolean;
  canAnswer: boolean;
  onChangeNote: (text: string) => void;
  onSubmit?: () => void;
  onFocusChange?: (focused: boolean) => void;
  inputRef?: React.RefObject<ComponentRef<typeof AutoGrowAnswerInput> | null>;
  compact?: boolean;
}) {
  const handleFocus = useCallback(() => onFocusChange?.(true), [onFocusChange]);
  const handleBlur = useCallback(() => onFocusChange?.(false), [onFocusChange]);
  // Reset focus tracking if a layout switch (side <-> bottom) unmounts the input while focused.
  useEffect(
    () => () => {
      onFocusChange?.(false);
    },
    [onFocusChange],
  );
  return (
    <AutoGrowAnswerInput
      ref={inputRef}
      size="md"
      maxHeight={GALLERY_NOTE_MAX_HEIGHT}
      initialValue={note}
      resetKey={noteResetKey}
      onChangeText={onChangeNote}
      onFocus={handleFocus}
      onBlur={handleBlur}
      editable={canAnswer}
      placeholder={needsNote ? "Add a note (required)…" : "Add a note (optional)…"}
      returnKeyType={onSubmit ? "send" : "done"}
      onSubmit={onSubmit}
      style={compact ? styles.noteInputCompact : styles.noteInput}
      accessibilityLabel={needsNote ? "Required note for answer" : "Optional note for answer"}
      testID="question-gallery-note-input"
    />
  );
}

function GalleryActionButton({
  isMulti,
  isCurrentSelected,
  disabled,
  optionLabel,
  onPress,
  side,
}: {
  isMulti: boolean;
  isCurrentSelected: boolean;
  disabled: boolean;
  optionLabel: string;
  onPress: () => void;
  side?: boolean;
}) {
  const checked = isMulti && isCurrentSelected;
  return (
    <Button
      variant={checked ? "secondary" : "default"}
      size="md"
      leftIcon={checked ? Check : undefined}
      disabled={disabled}
      onPress={onPress}
      style={side ? styles.sideSelectButton : styles.selectButton}
      testID="question-gallery-select-option"
    >
      {selectActionLabel(isMulti, isCurrentSelected, optionLabel)}
    </Button>
  );
}

function GallerySideInspector({
  current,
  slides,
  safeIndex,
  showAllGrid,
  httpBase,
  isOpen,
  isMulti,
  isCurrentSelected,
  canAnswer,
  hasAction,
  note,
  noteResetKey,
  onChangeNote,
  noteInputRef,
  onNoteFocusChange,
  onPrimaryAction,
  onChooseSlide,
}: GalleryChromeProps) {
  const detail = current.caption ?? current.optionDescription;
  const showActions = isOpen && hasAction;
  const actionDisabled = !canAnswer;
  return (
    <View style={styles.sideInspector} testID="question-gallery-chrome-side">
      <View style={styles.sideMetaSection}>
        <View style={styles.sideTitleRow}>
          <Text style={styles.footerOptionTitle} numberOfLines={2}>
            {current.optionLabel}
          </Text>
          {slides.length > 1 ? (
            <Text style={styles.sideSlideCount}>{`${safeIndex + 1} / ${slides.length}`}</Text>
          ) : null}
        </View>
        {detail ? (
          <ScrollView style={styles.sideDetailScroll} showsVerticalScrollIndicator={false}>
            <LinkedText style={styles.footerOptionDesc}>{detail}</LinkedText>
          </ScrollView>
        ) : null}
        {showActions && onChangeNote ? (
          <GalleryNoteInput
            note={note ?? ""}
            noteResetKey={noteResetKey}
            needsNote={!isMulti && Boolean(current.optionNeedsNote)}
            canAnswer={canAnswer}
            onChangeNote={onChangeNote}
            onSubmit={isMulti ? undefined : onPrimaryAction}
            onFocusChange={onNoteFocusChange}
            inputRef={noteInputRef}
          />
        ) : null}
        {showActions ? (
          <GalleryActionButton
            isMulti={isMulti}
            isCurrentSelected={isCurrentSelected}
            disabled={actionDisabled}
            optionLabel={current.optionLabel}
            onPress={onPrimaryAction}
            side
          />
        ) : null}
      </View>

      {slides.length > 1 ? (
        <View style={styles.sideStripContainer}>
          <ScrollView
            style={styles.sideStripScroll}
            contentContainerStyle={styles.sideStripContent}
            showsVerticalScrollIndicator={false}
            testID="question-gallery-strip"
          >
            {slides.map((slide, idx) => (
              <GalleryStripTile
                key={slide.key}
                slide={slide}
                idx={idx}
                active={idx === safeIndex && !showAllGrid}
                variant="side"
                httpBase={httpBase}
                onChooseSlide={onChooseSlide}
              />
            ))}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}

function GalleryBottomDock({
  current,
  slides,
  safeIndex,
  showAllGrid,
  isCompact,
  httpBase,
  isOpen,
  isMulti,
  isCurrentSelected,
  canAnswer,
  hasAction,
  note,
  noteResetKey,
  onChangeNote,
  noteInputRef,
  onNoteFocusChange,
  onPrimaryAction,
  onChooseSlide,
}: GalleryChromeProps & { isCompact: boolean }) {
  const detail = current.caption ?? current.optionDescription;
  const showActions = isOpen && hasAction;
  const actionDisabled = !canAnswer;
  return (
    <View style={styles.footer} testID="question-gallery-chrome-bottom">
      <View style={styles.footerRow}>
        <View style={styles.footerInfo}>
          <View style={styles.sideTitleRow}>
            <Text style={styles.footerOptionTitle} numberOfLines={1}>
              {current.optionLabel}
            </Text>
            {slides.length > 1 ? (
              <Text style={styles.sideSlideCount}>{`${safeIndex + 1} / ${slides.length}`}</Text>
            ) : null}
          </View>
          {detail ? (
            <LinkedText style={styles.footerOptionDesc} numberOfLines={isCompact ? 3 : 1}>
              {detail}
            </LinkedText>
          ) : null}
        </View>
        {showActions ? (
          <View style={isCompact ? styles.footerActionsCompact : styles.footerActions}>
            {onChangeNote ? (
              <GalleryNoteInput
                note={note ?? ""}
                noteResetKey={noteResetKey}
                needsNote={!isMulti && Boolean(current.optionNeedsNote)}
                canAnswer={canAnswer}
                onChangeNote={onChangeNote}
                onSubmit={isMulti ? undefined : onPrimaryAction}
                onFocusChange={onNoteFocusChange}
                inputRef={noteInputRef}
                compact
              />
            ) : null}
            <GalleryActionButton
              isMulti={isMulti}
              isCurrentSelected={isCurrentSelected}
              disabled={actionDisabled}
              optionLabel={current.optionLabel}
              onPress={onPrimaryAction}
            />
          </View>
        ) : null}
      </View>

      {slides.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.strip}
          testID="question-gallery-strip"
        >
          {slides.map((slide, idx) => (
            <GalleryStripTile
              key={slide.key}
              slide={slide}
              idx={idx}
              active={idx === safeIndex && !showAllGrid}
              variant="bottom"
              httpBase={httpBase}
              onChooseSlide={onChooseSlide}
            />
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

function GalleryHeaderActions({
  slideCount,
  showAllGrid,
  chromePlacement,
  showDetails,
  onToggleGrid,
  onToggleDetails,
}: {
  slideCount: number;
  showAllGrid: boolean;
  chromePlacement: AdaptiveMediaChromePlacement;
  showDetails: boolean;
  onToggleGrid: () => void;
  onToggleDetails: () => void;
}) {
  return (
    <>
      {slideCount > 1 ? (
        <GalleryGridToggleButton showAllGrid={showAllGrid} onToggle={onToggleGrid} />
      ) : null}
      {!showAllGrid ? (
        <GalleryDetailsToggleButton
          placement={chromePlacement}
          showDetails={showDetails}
          onToggle={onToggleDetails}
        />
      ) : null}
    </>
  );
}

function GalleryHeaderBreadcrumbs({
  questionTitle,
  previewTitle,
  isCompact,
  showAllGrid,
  onClose,
  onPressPreview,
}: {
  questionTitle: string;
  previewTitle: string;
  isCompact: boolean;
  showAllGrid: boolean;
  onClose: () => void;
  onPressPreview: () => void;
}) {
  const isTouch = useVortonTouch();
  const rootButtonStyle = useMemo(
    () => [
      styles.breadcrumbButton,
      isCompact && styles.breadcrumbButtonCompact,
      isTouch ? styles.breadcrumbButtonTouch : styles.breadcrumbButtonDesktop,
      styles.breadcrumbButtonHover,
    ],
    [isCompact, isTouch],
  );
  const questionButtonStyle = useMemo(
    () => [
      styles.breadcrumbButton,
      isCompact && styles.breadcrumbButtonCompact,
      isTouch ? styles.breadcrumbButtonTouch : styles.breadcrumbButtonDesktop,
      styles.breadcrumbButtonHover,
      isCompact ? styles.breadcrumbQuestionButtonCompact : styles.breadcrumbQuestionButton,
    ],
    [isCompact, isTouch],
  );
  const previewButtonStyle = useMemo(
    () => [
      styles.breadcrumbButton,
      isCompact && styles.breadcrumbButtonCompact,
      isTouch ? styles.breadcrumbButtonTouch : styles.breadcrumbButtonDesktop,
      styles.breadcrumbButtonHover,
      isCompact ? styles.breadcrumbPreviewButtonCompact : styles.breadcrumbPreviewButton,
    ],
    [isCompact, isTouch],
  );
  const chevronSize = isCompact ? 12 : 14;
  return (
    <View style={styles.breadcrumbTrail} testID="question-gallery-breadcrumbs">
      <PressHighlight
        onPress={onClose}
        style={rootButtonStyle}
        accessibilityRole="button"
        accessibilityLabel="Back to Questions"
        testID="question-gallery-breadcrumb-questions"
      >
        {MODAL_ICON}
        {isCompact ? null : (
          <Text style={styles.breadcrumbRootText} numberOfLines={1}>
            Questions
          </Text>
        )}
      </PressHighlight>
      <View style={styles.breadcrumbSep} pointerEvents="none">
        <ThemedChevronRight size={chevronSize} uniProps={extraMutedIcon} />
      </View>
      <PressHighlight
        onPress={onClose}
        style={questionButtonStyle}
        accessibilityRole="button"
        accessibilityLabel={`Back to question: ${questionTitle}`}
        testID="question-gallery-breadcrumb-question"
      >
        <Text style={styles.breadcrumbQuestionText} numberOfLines={1} ellipsizeMode="tail">
          {questionTitle}
        </Text>
      </PressHighlight>
      {previewTitle ? (
        <>
          <View style={styles.breadcrumbSep} pointerEvents="none">
            <ThemedChevronRight size={chevronSize} uniProps={extraMutedIcon} />
          </View>
          <PressHighlight
            onPress={onPressPreview}
            style={previewButtonStyle}
            accessibilityRole="button"
            accessibilityLabel={`Current preview: ${previewTitle}`}
            aria-current={showAllGrid ? undefined : "page"}
            testID="question-gallery-breadcrumb-preview"
          >
            <Text style={styles.breadcrumbPreviewText} numberOfLines={1} ellipsizeMode="tail">
              {previewTitle}
            </Text>
          </PressHighlight>
        </>
      ) : null}
    </View>
  );
}

function GalleryBody({
  current,
  slides,
  safeIndex,
  showAllGrid,
  showDetails,
  isCompact,
  chromePlacement,
  httpBase,
  canNavigate,
  noteFocused,
  isOpen,
  isMulti,
  isCurrentSelected,
  canAnswer,
  hasAction,
  note,
  noteResetKey,
  onChangeNote,
  noteInputRef,
  onNoteFocusChange,
  onBodyLayout,
  onPrev,
  onNext,
  onPrimaryAction,
  onChooseSlide,
  onImageDimensions,
}: GalleryChromeProps & {
  isCompact: boolean;
  chromePlacement: AdaptiveMediaChromePlacement;
  showDetails: boolean;
  canNavigate: boolean;
  noteFocused: boolean;
  onBodyLayout: (event: LayoutChangeEvent) => void;
  onPrev: () => void;
  onNext: () => void;
  onImageDimensions: (mediaId: string, dims: MediaDimensions) => void;
}) {
  const setArrowScope = useGalleryArrowNav({
    canNavigate: canNavigate && !noteFocused,
    onPrev,
    onNext,
  });
  const useSideInspector = !showAllGrid && showDetails && chromePlacement === "side";
  const showBottomDock = (showAllGrid || showDetails) && !useSideInspector;

  return (
    <View
      ref={setArrowScope}
      onLayout={onBodyLayout}
      style={[styles.root, useSideInspector && styles.rootRow]}
    >
      {showAllGrid ? (
        <ScrollView
          style={styles.gridScroll}
          contentContainerStyle={styles.gridContent}
          testID="question-gallery-grid"
        >
          {slides.map((slide, idx) => (
            <GalleryGridTile
              key={slide.key}
              slide={slide}
              idx={idx}
              active={idx === safeIndex}
              httpBase={httpBase}
              onChooseSlide={onChooseSlide}
            />
          ))}
        </ScrollView>
      ) : (
        <GalleryStage
          current={current}
          httpBase={httpBase}
          canNavigate={canNavigate}
          onPrev={onPrev}
          onNext={onNext}
          onImageDimensions={onImageDimensions}
        />
      )}

      {useSideInspector ? (
        <GallerySideInspector
          current={current}
          slides={slides}
          safeIndex={safeIndex}
          showAllGrid={showAllGrid}
          httpBase={httpBase}
          isOpen={isOpen}
          isMulti={isMulti}
          isCurrentSelected={isCurrentSelected}
          canAnswer={canAnswer}
          hasAction={hasAction}
          note={note}
          noteResetKey={noteResetKey}
          onChangeNote={onChangeNote}
          noteInputRef={noteInputRef}
          onNoteFocusChange={onNoteFocusChange}
          onPrimaryAction={onPrimaryAction}
          onChooseSlide={onChooseSlide}
        />
      ) : null}

      {showBottomDock ? (
        <GalleryBottomDock
          current={current}
          slides={slides}
          safeIndex={safeIndex}
          showAllGrid={showAllGrid}
          isCompact={isCompact}
          httpBase={httpBase}
          isOpen={isOpen}
          isMulti={isMulti}
          isCurrentSelected={isCurrentSelected}
          canAnswer={canAnswer}
          hasAction={hasAction}
          note={note}
          noteResetKey={noteResetKey}
          onChangeNote={onChangeNote}
          noteInputRef={noteInputRef}
          onNoteFocusChange={onNoteFocusChange}
          onPrimaryAction={onPrimaryAction}
          onChooseSlide={onChooseSlide}
        />
      ) : null}
    </View>
  );
}

interface GalleryLayoutState {
  bodySize: MediaDimensions;
  mediaDimensions: Record<string, MediaDimensions>;
  placement: AdaptiveMediaChromePlacement | null;
}

interface GalleryLayoutContext {
  compact: boolean;
  showAllGrid: boolean;
  currentMediaId: string | null;
  currentIsClip: boolean;
  bottomDockHeight: number;
}

type GalleryLayoutAction =
  | { type: "bodyLayout"; size: MediaDimensions; context: GalleryLayoutContext }
  | {
      type: "imageDimensions";
      mediaId: string;
      dims: MediaDimensions;
      context: GalleryLayoutContext;
    }
  | { type: "resolve"; context: GalleryLayoutContext };

const INITIAL_GALLERY_LAYOUT_STATE: GalleryLayoutState = {
  bodySize: { width: 0, height: 0 },
  mediaDimensions: {},
  placement: null,
};

function computeNextGalleryPlacement(
  bodySize: MediaDimensions,
  mediaDimensions: Record<string, MediaDimensions>,
  previousPlacement: AdaptiveMediaChromePlacement | null,
  context: GalleryLayoutContext,
): AdaptiveMediaChromePlacement {
  if (context.showAllGrid) return "bottom";
  const dims =
    context.currentMediaId && !context.currentIsClip
      ? mediaDimensions[context.currentMediaId]
      : undefined;
  return resolveAdaptiveMediaChromeLayout({
    compact: context.compact,
    containerWidth: bodySize.width,
    containerHeight: bodySize.height,
    mediaWidth: dims?.width,
    mediaHeight: dims?.height,
    sidePanelWidth: GALLERY_SIDE_PANEL_WIDTH,
    bottomBarHeight: context.bottomDockHeight,
    previousPlacement,
  }).placement;
}

function galleryLayoutReducer(
  state: GalleryLayoutState,
  action: GalleryLayoutAction,
): GalleryLayoutState {
  if (action.type === "bodyLayout") {
    const unchanged =
      Math.abs(state.bodySize.width - action.size.width) < 2 &&
      Math.abs(state.bodySize.height - action.size.height) < 2;
    if (unchanged && state.placement !== null) return state;
    const bodySize = unchanged ? state.bodySize : action.size;
    const placement = computeNextGalleryPlacement(
      bodySize,
      state.mediaDimensions,
      state.placement,
      action.context,
    );
    return { ...state, bodySize, placement };
  }
  if (action.type === "imageDimensions") {
    const existing = state.mediaDimensions[action.mediaId];
    if (
      existing &&
      existing.width === action.dims.width &&
      existing.height === action.dims.height
    ) {
      return state;
    }
    const mediaDimensions = { ...state.mediaDimensions, [action.mediaId]: action.dims };
    const placement = computeNextGalleryPlacement(
      state.bodySize,
      mediaDimensions,
      state.placement,
      action.context,
    );
    return { ...state, mediaDimensions, placement };
  }
  const placement = computeNextGalleryPlacement(
    state.bodySize,
    state.mediaDimensions,
    state.placement,
    action.context,
  );
  return placement === state.placement ? state : { ...state, placement };
}

/**
 * Full-screen gallery lightbox for all preview images associated with one Open Question.
 * Supports prev/next (buttons + arrow keys), a full tile overview / thumbnail strip of every
 * image in the question, aspect-ratio-aware inspector placement, and direct option selection.
 */
export function QuestionMediaGalleryModal({
  question,
  slides,
  initialIndex,
  httpBase,
  canAnswer,
  selectedOptionIds,
  note,
  noteResetKey,
  onChangeNote,
  onSelectOption,
  onToggleMultiOption,
  onClose,
}: {
  question: AgentQuestion;
  slides: readonly QuestionGallerySlide[];
  initialIndex: number;
  httpBase: string | null;
  canAnswer: boolean;
  selectedOptionIds?: readonly string[];
  note?: string;
  noteResetKey?: string;
  onChangeNote?: (optionId: string, text: string) => void;
  onSelectOption?: (optionId: string) => boolean | void;
  onToggleMultiOption?: (optionId: string) => void;
  onClose: () => void;
}) {
  const isCompact = useIsCompactFormFactor();
  const [index, setIndex] = useState(() =>
    Math.max(0, Math.min(initialIndex, Math.max(0, slides.length - 1))),
  );
  const [showAllGrid, setShowAllGrid] = useState(false);
  const [showDetails, setShowDetails] = useState(true);
  const [noteFocused, setNoteFocused] = useState(false);
  const noteInputRef = useRef<ComponentRef<typeof AutoGrowAnswerInput> | null>(null);
  const [layoutState, dispatchLayout] = useReducer(
    galleryLayoutReducer,
    INITIAL_GALLERY_LAYOUT_STATE,
  );

  const safeIndex = Math.max(0, Math.min(index, Math.max(0, slides.length - 1)));
  const current = slides[safeIndex];
  const canNavigate = slides.length > 1;
  const bottomDockHeight = canNavigate
    ? GALLERY_BOTTOM_DOCK_HEIGHT_WITH_STRIP
    : GALLERY_BOTTOM_DOCK_HEIGHT_SINGLE;
  const currentIsClip = /^(audio|video)\//.test(current?.mimeType ?? "");

  const layoutContextForSlide = useCallback(
    (slide: QuestionGallerySlide | undefined, gridOpen: boolean): GalleryLayoutContext => ({
      compact: isCompact,
      showAllGrid: gridOpen,
      currentMediaId: slide?.mediaId ?? null,
      currentIsClip: /^(audio|video)\//.test(slide?.mimeType ?? ""),
      bottomDockHeight,
    }),
    [bottomDockHeight, isCompact],
  );

  const goPrev = useCallback(() => {
    const nextIdx = safeIndex <= 0 ? slides.length - 1 : safeIndex - 1;
    setShowAllGrid(false);
    setIndex(nextIdx);
    dispatchLayout({ type: "resolve", context: layoutContextForSlide(slides[nextIdx], false) });
  }, [layoutContextForSlide, safeIndex, slides]);

  const goNext = useCallback(() => {
    const nextIdx = safeIndex >= slides.length - 1 ? 0 : safeIndex + 1;
    setShowAllGrid(false);
    setIndex(nextIdx);
    dispatchLayout({ type: "resolve", context: layoutContextForSlide(slides[nextIdx], false) });
  }, [layoutContextForSlide, safeIndex, slides]);

  const toggleGrid = useCallback(() => {
    const next = !showAllGrid;
    setShowAllGrid(next);
    dispatchLayout({ type: "resolve", context: layoutContextForSlide(current, next) });
  }, [current, layoutContextForSlide, showAllGrid]);
  const toggleDetails = useCallback(() => setShowDetails((v) => !v), []);
  const chooseSlide = useCallback(
    (idx: number) => {
      setIndex(idx);
      setShowAllGrid(false);
      dispatchLayout({ type: "resolve", context: layoutContextForSlide(slides[idx], false) });
    },
    [layoutContextForSlide, slides],
  );

  const handleBodyLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      if (width <= 0 || height <= 0) return;
      dispatchLayout({
        type: "bodyLayout",
        size: { width, height },
        context: layoutContextForSlide(current, showAllGrid),
      });
    },
    [current, layoutContextForSlide, showAllGrid],
  );

  const handleImageDimensions = useCallback(
    (mediaId: string, dims: MediaDimensions) => {
      dispatchLayout({
        type: "imageDimensions",
        mediaId,
        dims,
        context: layoutContextForSlide(current, showAllGrid),
      });
    },
    [current, layoutContextForSlide, showAllGrid],
  );

  const isMulti = question.input?.kind === "multi";
  const isOpen = question.status === "open";
  const currentOptionId = current?.optionId ?? "";
  const isCurrentSelected = Boolean(selectedOptionIds?.includes(currentOptionId));

  const chromePlacement: AdaptiveMediaChromePlacement = useMemo(
    () =>
      computeNextGalleryPlacement(
        layoutState.bodySize,
        layoutState.mediaDimensions,
        layoutState.placement,
        {
          compact: isCompact,
          showAllGrid,
          currentMediaId: current?.mediaId ?? null,
          currentIsClip,
          bottomDockHeight,
        },
      ),
    [
      bottomDockHeight,
      current?.mediaId,
      currentIsClip,
      isCompact,
      layoutState.bodySize,
      layoutState.mediaDimensions,
      layoutState.placement,
      showAllGrid,
    ],
  );

  const exitGrid = useCallback(() => {
    if (!showAllGrid) return;
    setShowAllGrid(false);
    dispatchLayout({ type: "resolve", context: layoutContextForSlide(current, false) });
  }, [current, layoutContextForSlide, showAllGrid]);

  const handleNoteChange = useCallback(
    (nextText: string) => {
      if (!currentOptionId) return;
      onChangeNote?.(currentOptionId, nextText);
    },
    [currentOptionId, onChangeNote],
  );

  const handlePrimaryAction = useCallback(() => {
    if (!isOpen || !canAnswer || !currentOptionId) return;
    if (isMulti) {
      onToggleMultiOption?.(currentOptionId);
      return;
    }
    const accepted = onSelectOption?.(currentOptionId);
    if (accepted === false) {
      noteInputRef.current?.focus();
      return;
    }
    onClose();
  }, [canAnswer, currentOptionId, isMulti, isOpen, onClose, onSelectOption, onToggleMultiOption]);

  const hiddenDetailsSummary =
    !showDetails && !showAllGrid && current && slides.length > 1
      ? `${safeIndex + 1} / ${slides.length}`
      : null;

  const header = useMemo(
    () => ({
      layout: "compact" as const,
      title: question.question,
      titleContent: (
        <GalleryHeaderBreadcrumbs
          questionTitle={question.question}
          previewTitle={current?.optionLabel ?? ""}
          isCompact={isCompact}
          showAllGrid={showAllGrid}
          onClose={onClose}
          onPressPreview={exitGrid}
        />
      ),
      ...(hiddenDetailsSummary
        ? {
            inline: (
              <Text style={styles.hiddenDetailsSummary} numberOfLines={1}>
                {hiddenDetailsSummary}
              </Text>
            ),
          }
        : {}),
      actions: (
        <GalleryHeaderActions
          slideCount={slides.length}
          showAllGrid={showAllGrid}
          chromePlacement={chromePlacement}
          showDetails={showDetails}
          onToggleGrid={toggleGrid}
          onToggleDetails={toggleDetails}
        />
      ),
    }),
    [
      chromePlacement,
      current?.optionLabel,
      exitGrid,
      hiddenDetailsSummary,
      isCompact,
      onClose,
      question.question,
      showAllGrid,
      showDetails,
      slides.length,
      toggleDetails,
      toggleGrid,
    ],
  );

  const openArtifactLink = useArtifactLinkOpener();
  const contextBridge = useMemo<ContextBridge | null>(
    () =>
      openArtifactLink
        ? (content) => (
            <ArtifactLinkContext.Provider value={openArtifactLink}>
              {content}
            </ArtifactLinkContext.Provider>
          )
        : null,
    [openArtifactLink],
  );

  if (!current) return null;

  return (
    <AdaptiveModalSheet
      compactFullScreen
      visible
      onClose={onClose}
      header={header}
      snapPoints={FULL_SHEET_SNAP_POINTS}
      desktopMaxWidth={1680}
      desktopHeight="100%"
      desktopEdgePadding="compact"
      scrollable={false}
      enableContentPanningGesture={showAllGrid}
      contentStyle={styles.sheetContentFlush}
      contextBridge={contextBridge}
      testID="question-media-gallery"
    >
      <GalleryBody
        current={current}
        slides={slides}
        safeIndex={safeIndex}
        showAllGrid={showAllGrid}
        showDetails={showDetails}
        isCompact={isCompact}
        chromePlacement={chromePlacement}
        httpBase={httpBase}
        canNavigate={canNavigate}
        noteFocused={noteFocused}
        isOpen={isOpen}
        isMulti={isMulti}
        isCurrentSelected={isCurrentSelected}
        canAnswer={canAnswer}
        hasAction={Boolean(onSelectOption || onToggleMultiOption)}
        note={note}
        noteResetKey={noteResetKey}
        onChangeNote={onChangeNote ? handleNoteChange : undefined}
        noteInputRef={noteInputRef}
        onNoteFocusChange={setNoteFocused}
        onBodyLayout={handleBodyLayout}
        onPrev={goPrev}
        onNext={goNext}
        onPrimaryAction={handlePrimaryAction}
        onChooseSlide={chooseSlide}
        onImageDimensions={handleImageDimensions}
      />
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  tilePlaceholder: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface2,
  },
  sheetContentFlush: {
    padding: 0,
    gap: 0,
    flex: 1,
    minHeight: 0,
  },
  root: {
    flex: 1,
    minHeight: 0,
    justifyContent: "space-between",
    backgroundColor: theme.colors.surface0,
  },
  rootRow: {
    flexDirection: "row",
  },
  headerMeta: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  hiddenDetailsSummary: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginLeft: theme.spacing[2],
    flexShrink: 1,
  },
  breadcrumbTrail: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[0.5],
    minWidth: 0,
    flexShrink: 1,
    marginLeft: -theme.spacing[2],
  },
  breadcrumbSep: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  breadcrumbButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.shape.controlRadius,
    backgroundColor: "transparent",
    flexShrink: 0,
    overflow: "hidden",
  },
  breadcrumbButtonCompact: {
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[1.5],
  },
  breadcrumbButtonDesktop: {
    height: 32,
  },
  breadcrumbButtonTouch: {
    height: 40,
  },
  breadcrumbButtonHover: hoverStyle({
    backgroundColor: theme.colors.interactionHighlight,
  }),
  breadcrumbRootText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  breadcrumbQuestionButton: {
    flexShrink: 3,
    minWidth: 72,
  },
  breadcrumbQuestionButtonCompact: {
    flexShrink: 3,
    minWidth: 44,
  },
  breadcrumbQuestionText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    flexShrink: 1,
    minWidth: 0,
  },
  breadcrumbPreviewButton: {
    flexShrink: 1,
    minWidth: 96,
  },
  breadcrumbPreviewButtonCompact: {
    flexShrink: 1,
    minWidth: 68,
  },
  breadcrumbPreviewText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    flexShrink: 1,
    minWidth: 0,
  },
  noteInput: {
    width: "100%",
  },
  noteInputCompact: {
    flex: 1,
    minWidth: 180,
    maxWidth: 340,
  },
  noteLimitError: {
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.sm,
  },
  iconButton: {
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    ...hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  },
  iconButtonDesktop: { width: 32, height: 32 },
  iconButtonTouch: { width: 44, height: 44 },
  iconButtonActive: {
    backgroundColor: theme.colors.surface2,
  },
  stageContainer: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.background,
    position: "relative",
  },
  stageImageWrap: {
    flex: 1,
    width: "100%",
    height: "100%",
    alignItems: "center",
    justifyContent: "center",
  },
  stageImage: {
    flex: 1,
    width: "100%",
    height: "100%",
  },
  stageFallback: {
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[4],
  },
  navButton: {
    width: 44,
    height: 44,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    zIndex: 2,
    opacity: 0.9,
    ...hoverStyle({
      backgroundImage: `linear-gradient(${theme.colors.hoverFill}, ${theme.colors.hoverFill})`,
      opacity: 1,
    }),
  },
  navButtonOverlay: { position: "absolute" },
  navPrevOverlay: { left: theme.spacing[3] },
  navNextOverlay: { right: theme.spacing[3] },
  navPrevInline: { marginRight: theme.spacing[2] },
  navNextInline: { marginLeft: theme.spacing[2] },
  gridScroll: { flex: 1 },
  gridContent: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[3],
    padding: theme.spacing[4],
  },
  gridTile: {
    width: 240,
    borderRadius: theme.borderRadius.md,
    borderWidth: 2,
    borderColor: theme.colors.border,
    overflow: "hidden",
    backgroundColor: theme.colors.surface1,
  },
  gridTileActive: {
    borderColor: theme.colors.accent,
  },
  gridTileImage: {
    width: "100%",
    aspectRatio: 16 / 10,
  },
  gridTileCaption: {
    padding: theme.spacing[2],
    gap: 2,
  },
  gridTileOption: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  gridTileSub: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  sideInspector: {
    width: GALLERY_SIDE_PANEL_WIDTH,
    flexShrink: 0,
    minHeight: 0,
    borderLeftWidth: 1,
    borderLeftColor: theme.colors.divider,
    backgroundColor: theme.colors.surface0,
  },
  sideMetaSection: {
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[4],
    paddingBottom: theme.spacing[3],
    gap: theme.spacing[3],
    flexShrink: 0,
  },
  sideTitleRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  sideSlideCount: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    paddingTop: 2,
    flexShrink: 0,
  },
  sideDetailScroll: {
    maxHeight: 160,
  },
  sideSelectButton: {
    width: "100%",
    minHeight: 44,
  },
  sideStripContainer: {
    flex: 1,
    minHeight: 0,
    borderTopWidth: 1,
    borderTopColor: theme.colors.divider,
  },
  sideStripScroll: {
    flex: 1,
    minHeight: 0,
  },
  sideStripContent: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    padding: theme.spacing[3],
  },
  sideStripTile: {
    width: 130,
    height: 78,
    borderRadius: theme.borderRadius.sm,
    borderWidth: 2,
    borderColor: theme.colors.border,
    overflow: "hidden",
    backgroundColor: theme.colors.surface2,
    position: "relative",
  },
  footer: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.divider,
    backgroundColor: theme.colors.surface0,
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
    gap: theme.spacing[2],
    flexShrink: 0,
  },
  footerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
  },
  footerInfo: { flex: 1, minWidth: 180, gap: 2 },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 1,
    flexGrow: 0,
  },
  footerActionsCompact: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
    width: "100%",
  },
  footerOptionTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    flexShrink: 1,
  },
  footerOptionDesc: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  selectButton: { minHeight: 44 },
  strip: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  stripTile: {
    width: 92,
    height: 54,
    borderRadius: theme.borderRadius.sm,
    borderWidth: 2,
    borderColor: theme.colors.border,
    overflow: "hidden",
    backgroundColor: theme.colors.surface2,
    position: "relative",
  },
  stripTileActive: {
    borderColor: theme.colors.accent,
  },
  stripImage: { width: "100%", height: "100%" },
  stripLabel: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: "rgba(0,0,0,0.68)",
    paddingHorizontal: 5,
    paddingVertical: 2,
  },
  stripLabelText: {
    color: "#FFFFFF",
    fontSize: 10,
    fontWeight: theme.fontWeight.medium,
  },
}));
