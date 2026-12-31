import {
  isAllowedQuestionAnswerImageMime,
  type AgentQuestion,
  type QuestionAnswerMedia,
} from "@getpaseo/protocol/agent-questions";
import { AudioLines, Check, FileText, Image as ImageIcon, Play, X } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Image, Linking, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  encodeAttachmentsForSend,
  releaseAttachmentPreviewUrl,
  resolveAttachmentPreviewUrl,
} from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";
import { AttachmentLightbox } from "@/components/attachment-lightbox";
import { AttachmentFrame } from "@/components/attachment-pill";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { isWeb } from "@/constants/platform";
import { useReportActionError } from "@/hooks/use-action-error";
import { usePreviewsHttpBase } from "@/previews/use-previews";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import {
  collectQuestionGallerySlides,
  QuestionMediaGalleryModal,
  questionMediaSource,
  questionMediaUrl,
  type QuestionGallerySlide,
} from "./media-gallery";

const THUMBNAIL_SIZE = 48;
const OPTION_THUMB_WIDTH = 112;
const OPTION_THUMB_HEIGHT = 68;
const ThemedX = withUnistyles(X);
const ThemedFileText = withUnistyles(FileText);
const ThemedImageIcon = withUnistyles(ImageIcon);
const ThemedCheck = withUnistyles(Check);
const ThemedPlay = withUnistyles(Play);
const ThemedAudioLines = withUnistyles(AudioLines);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const onAccentIcon = (theme: Theme) => ({ color: theme.colors.surface0 });

function formatAttachmentBytes(size: number | null | undefined): string | null {
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) return null;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function DraftMediaChip({
  attachment,
  disabled,
  onRemove,
  onOpen,
  testIDPrefix,
}: {
  attachment: AttachmentMetadata;
  disabled: boolean;
  onRemove: (id: string) => void;
  onOpen: (attachment: AttachmentMetadata) => void;
  testIDPrefix: string;
}) {
  const isImage = isAllowedQuestionAnswerImageMime(attachment.mimeType);
  const [previewUri, setPreviewUri] = useState<string | null>(null);
  const label = attachment.fileName ?? (isImage ? "image" : "file");
  const sizeText = formatAttachmentBytes(attachment.byteSize);

  useEffect(() => {
    if (!isImage) {
      setPreviewUri(null);
      return;
    }
    let disposed = false;
    let resolvedUrl: string | null = null;
    void (async () => {
      try {
        const url = await resolveAttachmentPreviewUrl(attachment);
        if (disposed) {
          await releaseAttachmentPreviewUrl({ attachment, url });
          return;
        }
        resolvedUrl = url;
        setPreviewUri(url);
      } catch {
        if (!disposed) setPreviewUri(null);
      }
    })();
    return () => {
      disposed = true;
      if (resolvedUrl) {
        void releaseAttachmentPreviewUrl({ attachment, url: resolvedUrl });
      }
    };
  }, [attachment, isImage]);

  const source = useMemo(() => (previewUri ? { uri: previewUri } : null), [previewUri]);
  const handleRemove = useCallback(() => onRemove(attachment.id), [attachment.id, onRemove]);
  const handleOpen = useCallback(() => onOpen(attachment), [attachment, onOpen]);

  if (!isImage) {
    return (
      <View style={styles.fileChip} testID={`${testIDPrefix}-chip-${attachment.id}`}>
        <ThemedFileText size={14} uniProps={mutedIcon} />
        <Text style={styles.fileChipName} numberOfLines={1}>
          {label}
        </Text>
        {sizeText ? <Text style={styles.fileChipSize}>{sizeText}</Text> : null}
        <PressHighlight
          onPress={handleRemove}
          disabled={disabled}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={`Remove ${label}`}
          testID={`${testIDPrefix}-remove-${attachment.id}`}
          style={[styles.fileChipRemove, disabled && styles.buttonDisabled]}
        >
          <ThemedX size={12} uniProps={mutedIcon} />
        </PressHighlight>
      </View>
    );
  }

  return (
    <View style={styles.thumbnailChip} testID={`${testIDPrefix}-chip-${attachment.id}`}>
      <AttachmentFrame onPress={handleOpen} accessibilityLabel={`Open ${label}`}>
        {source ? (
          <Image source={source} style={styles.thumbnail} accessibilityLabel={label} />
        ) : (
          <View style={styles.thumbnailPlaceholder} />
        )}
      </AttachmentFrame>
      <PressHighlight
        onPress={handleRemove}
        disabled={disabled}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={`Remove ${label}`}
        testID={`${testIDPrefix}-remove-${attachment.id}`}
        style={[styles.removeBadge, disabled && styles.buttonDisabled]}
      >
        <ThemedX size={12} uniProps={mutedIcon} />
      </PressHighlight>
    </View>
  );
}

/** Removable thumbnail strip + lightbox for unsent photos attached to a question answer draft. */
export function DraftAnswerMediaStrip({
  attachments,
  disabled,
  onRemove,
  testIDPrefix,
}: {
  attachments: readonly AttachmentMetadata[];
  disabled: boolean;
  onRemove: (id: string) => void;
  testIDPrefix: string;
}) {
  const [previewUri, setPreviewUri] = useState<string | null>(null);
  const reportError = useReportActionError();

  const openPreview = useCallback(
    (attachment: AttachmentMetadata) => {
      void encodeAttachmentsForSend([attachment])
        .then((encoded) => {
          const first = encoded?.[0];
          if (first) setPreviewUri(`data:${first.mimeType};base64,${first.data}`);
          return;
        })
        .catch(reportError);
    },
    [reportError],
  );
  const closePreview = useCallback(() => setPreviewUri(null), []);
  const lightboxSource = useMemo(
    () => (previewUri ? { type: "uri" as const, uri: previewUri } : null),
    [previewUri],
  );

  if (attachments.length === 0) return null;

  return (
    <>
      <View style={styles.strip} testID={`${testIDPrefix}-strip`}>
        {attachments.map((attachment) => (
          <DraftMediaChip
            key={attachment.id}
            attachment={attachment}
            disabled={disabled}
            onRemove={onRemove}
            onOpen={openPreview}
            testIDPrefix={testIDPrefix}
          />
        ))}
      </View>
      <AttachmentLightbox source={lightboxSource} onClose={closePreview} />
    </>
  );
}

function AnsweredMediaThumb({
  item,
  uri,
  onOpen,
  testID,
}: {
  item: QuestionAnswerMedia;
  uri: string;
  onOpen: (uri: string) => void;
  testID: string;
}) {
  const isImage = isAllowedQuestionAnswerImageMime(item.mimeType);
  const source = useMemo(() => ({ uri }), [uri]);
  const sizeText = formatAttachmentBytes(item.size);
  const handlePress = useCallback(() => {
    if (isImage) {
      onOpen(uri);
      return;
    }
    if (isWeb && typeof window !== "undefined") {
      window.open(uri, "_blank", "noopener,noreferrer");
      return;
    }
    void Linking.openURL(uri);
  }, [isImage, onOpen, uri]);

  if (!isImage) {
    return (
      <PressHighlight
        onPress={handlePress}
        accessibilityRole="link"
        accessibilityLabel={`Download ${item.fileName}`}
        style={[styles.fileChip, styles.fileChipHoverable]}
        testID={testID}
      >
        <ThemedFileText size={14} uniProps={mutedIcon} />
        <Text style={styles.fileChipName} numberOfLines={1}>
          {item.fileName}
        </Text>
        {sizeText ? <Text style={styles.fileChipSize}>{sizeText}</Text> : null}
      </PressHighlight>
    );
  }

  return (
    <View style={styles.thumbnailChip} testID={testID}>
      <AttachmentFrame onPress={handlePress} accessibilityLabel={`Open ${item.fileName}`}>
        <Image source={source} style={styles.thumbnail} accessibilityLabel={item.fileName} />
      </AttachmentFrame>
    </View>
  );
}

/** Thumbnail and file chip strip for frozen attachments saved on an answered Open Question. */
export function AnsweredMediaStrip({
  media,
  serverId,
  testIDPrefix,
}: {
  media: readonly QuestionAnswerMedia[] | undefined;
  serverId?: string;
  testIDPrefix: string;
}) {
  const httpBase = usePreviewsHttpBase(serverId ?? "");
  const [previewUri, setPreviewUri] = useState<string | null>(null);
  const closePreview = useCallback(() => setPreviewUri(null), []);
  const lightboxSource = useMemo(
    () => (previewUri ? { type: "uri" as const, uri: previewUri } : null),
    [previewUri],
  );

  if (!media || media.length === 0) return null;

  if (!httpBase) {
    const allImages = media.every((item) => isAllowedQuestionAnswerImageMime(item.mimeType));
    const singular = allImages ? "image" : "file";
    const plural = allImages ? "images" : "files";
    return (
      <View style={styles.fallbackChip} testID={`${testIDPrefix}-fallback`}>
        {allImages ? (
          <ThemedImageIcon size={14} uniProps={mutedIcon} />
        ) : (
          <ThemedFileText size={14} uniProps={mutedIcon} />
        )}
        <Text style={styles.fallbackText}>
          {media.length === 1 ? `1 ${singular} attached` : `${media.length} ${plural} attached`}
        </Text>
      </View>
    );
  }

  return (
    <>
      <View style={styles.strip} testID={`${testIDPrefix}-strip`}>
        {media.map((item) => (
          <AnsweredMediaThumb
            key={item.id}
            item={item}
            uri={questionMediaUrl(httpBase, item.id)}
            onOpen={setPreviewUri}
            testID={`${testIDPrefix}-item-${item.id}`}
          />
        ))}
      </View>
      <AttachmentLightbox source={lightboxSource} onClose={closePreview} />
    </>
  );
}

function OptionThumbVisual({
  isAudio,
  isVideo,
  source,
  loadImage,
  imageError,
  onError,
  testID,
}: {
  isAudio: boolean;
  isVideo: boolean;
  source: { uri: string } | null;
  loadImage: boolean;
  imageError: boolean;
  onError: () => void;
  testID: string;
}) {
  if (isAudio || isVideo) {
    return (
      <View style={styles.optionThumbClip}>
        {isAudio ? (
          <ThemedAudioLines size={18} uniProps={mutedIcon} />
        ) : (
          <ThemedPlay size={18} uniProps={mutedIcon} />
        )}
        <Text style={styles.optionThumbClipLabel}>{isAudio ? "Audio" : "Video"}</Text>
      </View>
    );
  }
  if (!loadImage) {
    return (
      <View style={styles.optionThumbClip}>
        <ThemedImageIcon size={16} uniProps={mutedIcon} />
      </View>
    );
  }
  if (source && !imageError) {
    return (
      <Image
        source={source}
        style={styles.optionThumbImage}
        resizeMode="cover"
        onError={onError}
        accessibilityIgnoresInvertColors
      />
    );
  }
  return (
    <View style={styles.optionThumbClip} testID={`${testID}-unavailable`}>
      <ThemedImageIcon size={16} uniProps={mutedIcon} />
      <Text style={styles.optionThumbClipLabel}>Unavailable</Text>
    </View>
  );
}

function AnsweredOptionMediaTile({
  slide,
  index,
  chosen,
  httpBase,
  loadImage,
  onOpen,
  testID,
}: {
  slide: QuestionGallerySlide;
  index: number;
  chosen: boolean;
  httpBase: string | null;
  loadImage: boolean;
  onOpen: (index: number) => void;
  testID: string;
}) {
  const source = useMemo(
    () => questionMediaSource(httpBase, slide.mediaId),
    [httpBase, slide.mediaId],
  );
  const [imageError, setImageError] = useState(false);
  const sourceUri = source?.uri ?? null;
  useEffect(() => {
    setImageError(false);
  }, [sourceUri]);
  const handleImageError = useCallback(() => setImageError(true), []);
  const mime = slide.mimeType ?? "";
  const isAudio = mime.startsWith("audio/");
  const isVideo = mime.startsWith("video/");
  const unavailable = !isAudio && !isVideo && (imageError || !source);
  const handlePress = useCallback(() => onOpen(index), [index, onOpen]);
  const label = unavailable
    ? `${slide.optionLabel} preview unavailable`
    : `Open ${slide.optionLabel}${chosen ? " (chosen)" : ""}${
        slide.caption ? `, ${slide.caption}` : ""
      }`;
  return (
    <PressHighlight
      onPress={handlePress}
      disabled={unavailable}
      style={[
        styles.optionThumbCard,
        !unavailable && styles.optionThumbCardHoverable,
        chosen && styles.optionThumbCardChosen,
        unavailable && styles.buttonDisabled,
      ]}
      accessibilityRole="button"
      accessibilityLabel={label}
      testID={testID}
    >
      <View style={styles.optionThumbFrame}>
        <OptionThumbVisual
          isAudio={isAudio}
          isVideo={isVideo}
          source={source}
          loadImage={loadImage}
          imageError={imageError}
          onError={handleImageError}
          testID={testID}
        />
        {chosen ? (
          <View
            style={styles.optionChosenBadge}
            aria-hidden
            importantForAccessibility="no-hide-descendants"
          >
            <ThemedCheck size={10} uniProps={onAccentIcon} />
          </View>
        ) : null}
      </View>
      <View style={styles.optionThumbCaption}>
        <Text
          style={[styles.optionThumbLabel, chosen && styles.optionThumbLabelChosen]}
          numberOfLines={1}
        >
          {slide.optionLabel}
        </Text>
      </View>
    </PressHighlight>
  );
}

/** Observes when a strip approaches the viewport on web so off-screen answered rows do not fetch full images. */
function useNearViewport(enabled: boolean): {
  nearViewport: boolean;
  setContainerNode: (node: View | null) => void;
} {
  const canObserve = enabled && isWeb && typeof IntersectionObserver !== "undefined";
  const [nearViewport, setNearViewport] = useState(!canObserve);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const setContainerNode = useCallback(
    (node: View | null) => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      if (!canObserve || nearViewport || !node) return;
      const element = node as unknown as Element;
      if (typeof element.getBoundingClientRect !== "function") {
        setNearViewport(true);
        return;
      }
      const observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            setNearViewport(true);
            observer.disconnect();
          }
        },
        { rootMargin: "300px 0px" },
      );
      observer.observe(element);
      observerRef.current = observer;
    },
    [canObserve, nearViewport],
  );
  useEffect(() => () => observerRef.current?.disconnect(), []);
  return { nearViewport, setContainerNode };
}

/**
 * Thumbnail strip of every original option preview image/clip attached to an answered question so
 * the owner can revisit and inspect visuals after answering. Clicking any tile opens the full
 * read-only `QuestionMediaGalleryModal` at that slide. On web, images wait until the row nears the
 * viewport; on native, deeper rows (`deferPreviews`) wait behind a lightweight reveal button.
 */
export function AnsweredOptionMediaStrip({
  question,
  serverId,
  deferPreviews = false,
  testIDPrefix,
}: {
  question: AgentQuestion;
  serverId?: string;
  /** On native, defers mounting full-size images for rows further down long answered lists. */
  deferPreviews?: boolean;
  testIDPrefix: string;
}) {
  const slides = useMemo(() => collectQuestionGallerySlides(question), [question]);
  const httpBase = usePreviewsHttpBase(serverId ?? "");
  const [galleryIndex, setGalleryIndex] = useState<number | null>(null);
  const [revealed, setRevealed] = useState(!deferPreviews || isWeb);
  const revealPreviews = useCallback(() => setRevealed(true), []);
  const closeGallery = useCallback(() => setGalleryIndex(null), []);
  const chosenOptionIds = useMemo(
    () => new Set(question.answerOptionIds ?? []),
    [question.answerOptionIds],
  );
  const hasAnySource = useMemo(
    () => slides.some((slide) => questionMediaSource(httpBase, slide.mediaId) !== null),
    [httpBase, slides],
  );
  const { nearViewport, setContainerNode } = useNearViewport(slides.length > 0 && hasAnySource);

  if (slides.length === 0) return null;

  if (!hasAnySource) {
    return (
      <View style={styles.fallbackChip} testID={`${testIDPrefix}-fallback`}>
        <ThemedImageIcon size={14} uniProps={mutedIcon} />
        <Text style={styles.fallbackText}>
          {slides.length === 1 ? "1 original preview" : `${slides.length} original previews`}
        </Text>
      </View>
    );
  }

  if (!revealed) {
    return (
      <View style={styles.fallbackChip} testID={`${testIDPrefix}-deferred`}>
        <Button
          variant="ghost"
          size="sm"
          leftIcon={ImageIcon}
          onPress={revealPreviews}
          testID={`${testIDPrefix}-reveal`}
        >
          {slides.length === 1 ? "Show 1 preview" : `Show ${slides.length} previews`}
        </Button>
      </View>
    );
  }

  return (
    <>
      <View ref={setContainerNode} style={styles.optionMediaStrip} testID={`${testIDPrefix}-strip`}>
        {slides.map((slide, index) => (
          <AnsweredOptionMediaTile
            key={slide.key}
            slide={slide}
            index={index}
            chosen={chosenOptionIds.has(slide.optionId)}
            httpBase={httpBase}
            loadImage={nearViewport}
            onOpen={setGalleryIndex}
            testID={`${testIDPrefix}-item-${index}`}
          />
        ))}
      </View>
      {galleryIndex !== null ? (
        <QuestionMediaGalleryModal
          question={question}
          slides={slides}
          initialIndex={galleryIndex}
          httpBase={httpBase}
          canAnswer={false}
          selectedOptionIds={question.answerOptionIds}
          onClose={closeGallery}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  strip: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingTop: theme.spacing[1],
  },
  thumbnailChip: {
    position: "relative",
    marginTop: 4,
    marginRight: 4,
  },
  fileChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    maxWidth: 240,
    minHeight: 32,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface2,
  },
  fileChipHoverable: hoverStyle({
    borderColor: theme.colors.foregroundMuted,
  }),
  fileChipName: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  fileChipSize: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    flexShrink: 0,
  },
  fileChipRemove: {
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  thumbnail: {
    width: THUMBNAIL_SIZE,
    height: THUMBNAIL_SIZE,
  },
  thumbnailPlaceholder: {
    width: THUMBNAIL_SIZE,
    height: THUMBNAIL_SIZE,
    backgroundColor: theme.colors.surface2,
  },
  removeBadge: {
    position: "absolute",
    top: -6,
    right: -6,
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: theme.colors.surface2,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 1,
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  fallbackChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingTop: theme.spacing[0.5],
  },
  fallbackText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  optionMediaStrip: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "flex-start",
    gap: theme.spacing[2],
    paddingTop: theme.spacing[1],
  },
  optionThumbCard: {
    width: OPTION_THUMB_WIDTH,
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface2,
    overflow: "hidden",
  },
  optionThumbCardHoverable: hoverStyle({
    borderColor: theme.colors.foregroundMuted,
  }),
  optionThumbCardChosen: {
    borderColor: theme.colors.accent,
  },
  optionThumbFrame: {
    position: "relative",
    width: "100%",
    height: OPTION_THUMB_HEIGHT,
    backgroundColor: theme.colors.surface1,
  },
  optionThumbImage: {
    width: "100%",
    height: "100%",
  },
  optionThumbClip: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
  },
  optionThumbClipLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: 11,
    fontWeight: theme.fontWeight.medium,
  },
  optionChosenBadge: {
    position: "absolute",
    top: 4,
    right: 4,
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: theme.colors.accent,
    alignItems: "center",
    justifyContent: "center",
  },
  optionThumbCaption: {
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: 4,
  },
  optionThumbLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: 11,
    fontWeight: theme.fontWeight.medium,
  },
  optionThumbLabelChosen: {
    color: theme.colors.foreground,
  },
}));
