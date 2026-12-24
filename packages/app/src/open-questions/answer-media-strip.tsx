import type { QuestionAnswerMedia } from "@getpaseo/protocol/agent-questions";
import { Image as ImageIcon, X } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Image, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  encodeAttachmentsForSend,
  releaseAttachmentPreviewUrl,
  resolveAttachmentPreviewUrl,
} from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";
import { AttachmentLightbox } from "@/components/attachment-lightbox";
import { AttachmentFrame } from "@/components/attachment-pill";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useReportActionError } from "@/hooks/use-action-error";
import { usePreviewsHttpBase } from "@/previews/use-previews";
import type { Theme } from "@/styles/theme";
import { questionMediaUrl } from "./media-gallery";

const THUMBNAIL_SIZE = 48;
const ThemedX = withUnistyles(X);
const ThemedImageIcon = withUnistyles(ImageIcon);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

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
  const [previewUri, setPreviewUri] = useState<string | null>(null);
  const label = attachment.fileName ?? "image";

  useEffect(() => {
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
  }, [attachment]);

  const source = useMemo(() => (previewUri ? { uri: previewUri } : null), [previewUri]);
  const handleRemove = useCallback(() => onRemove(attachment.id), [attachment.id, onRemove]);
  const handleOpen = useCallback(() => onOpen(attachment), [attachment, onOpen]);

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
  const source = useMemo(() => ({ uri }), [uri]);
  const handlePress = useCallback(() => onOpen(uri), [onOpen, uri]);
  return (
    <View style={styles.thumbnailChip} testID={testID}>
      <AttachmentFrame onPress={handlePress} accessibilityLabel={`Open ${item.fileName}`}>
        <Image source={source} style={styles.thumbnail} accessibilityLabel={item.fileName} />
      </AttachmentFrame>
    </View>
  );
}

/** Thumbnail strip + lightbox for frozen images saved on an answered Open Question. */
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
    return (
      <View style={styles.fallbackChip} testID={`${testIDPrefix}-fallback`}>
        <ThemedImageIcon size={14} uniProps={mutedIcon} />
        <Text style={styles.fallbackText}>
          {media.length === 1 ? "1 image attached" : `${media.length} images attached`}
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
}));
