import { Buffer } from "buffer";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Image, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { ScrollView } from "@/components/ui/scroll-view";
import { StyleSheet } from "react-native-unistyles";
import type { QueueAttachment, QueuePresentation } from "@getpaseo/protocol/message-queue";
import { AttachmentLightbox } from "@/components/attachment-lightbox";
import { AttachmentFrame } from "@/components/attachment-pill";
import { Button } from "@/components/ui/button";
import { useReportActionError } from "@/hooks/use-action-error";
import { getHostRuntimeStore, useHostRuntimeIsConnected, useHosts } from "@/runtime/host-runtime";
import { useDownloadStore } from "@/stores/download-store";

import { presentQueueContext, type QueueContext } from "./context-presentation";
import { requireQueueClient } from "./runtime";

const PREVIEWABLE_IMAGE_MIME = /^image\/(png|jpe?g|gif|webp|avif|bmp)$/i;
const MAX_AUTO_THUMBNAIL_BYTES = 20 * 1024 * 1024;
const THUMBNAIL_SIZE = 48;
const MAX_CACHED_THUMBNAILS = 64;
const MAX_CACHED_THUMBNAIL_BYTES = 24 * 1024 * 1024;

interface CachedImageEntry {
  uri: string;
  byteLength: number;
}

const imageUriCache = new Map<string, CachedImageEntry>();
const inFlightImageLoads = new Map<string, Promise<string>>();
let cachedImageBytes = 0;

/** Clears cached shared attachment thumbnails between test runs. */
export function clearSharedAttachmentThumbnailCacheForTests(): void {
  imageUriCache.clear();
  inFlightImageLoads.clear();
  cachedImageBytes = 0;
}

function isPreviewableImageMimeType(mimeType: string): boolean {
  return PREVIEWABLE_IMAGE_MIME.test(mimeType);
}

function isPreviewableImageAttachment(attachment: QueueAttachment): boolean {
  return attachment.kind === "image" && isPreviewableImageMimeType(attachment.mimeType);
}

function thumbnailCacheKey(input: {
  serverId: string;
  agentId: string;
  messageId: string;
  attachmentId: string;
}): string {
  return `${input.serverId}:${input.agentId}:${input.messageId}:${input.attachmentId}`;
}

function readCachedImageUri(key: string): string | null {
  const cached = imageUriCache.get(key);
  if (!cached) return null;
  imageUriCache.delete(key);
  imageUriCache.set(key, cached);
  return cached.uri;
}

function storeCachedImageUri(key: string, uri: string): void {
  const existing = imageUriCache.get(key);
  if (existing) {
    cachedImageBytes -= existing.byteLength;
    imageUriCache.delete(key);
  }
  const byteLength = uri.length;
  if (byteLength > MAX_CACHED_THUMBNAIL_BYTES) return;
  imageUriCache.set(key, { uri, byteLength });
  cachedImageBytes += byteLength;
  while (
    imageUriCache.size > MAX_CACHED_THUMBNAILS ||
    cachedImageBytes > MAX_CACHED_THUMBNAIL_BYTES
  ) {
    const oldestKey = imageUriCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = imageUriCache.get(oldestKey);
    if (oldest) cachedImageBytes -= oldest.byteLength;
    imageUriCache.delete(oldestKey);
  }
}

async function fetchSharedImageUri(input: {
  serverId: string;
  agentId: string;
  messageId: string;
  attachmentId: string;
}): Promise<string> {
  const key = thumbnailCacheKey(input);
  const cached = readCachedImageUri(key);
  if (cached) return cached;

  const existing = inFlightImageLoads.get(key);
  if (existing) return existing;

  const promise = (async () => {
    const client = requireQueueClient(input.serverId);
    const result = await client.getMessageQueueAttachment({
      agentId: input.agentId,
      messageId: input.messageId,
      attachmentId: input.attachmentId,
    });
    if (result.error || !result.file) {
      throw new Error(result.error?.message ?? "Attachment is unavailable.");
    }
    const file = result.file;
    if (file.attachment.kind !== "image" || !isPreviewableImageMimeType(file.attachment.mimeType)) {
      throw new Error("Attachment is not a previewable image.");
    }
    const { bytes } = await client.readFile(
      file.cwd,
      file.path,
      undefined,
      file.attachment.size + 1,
    );
    if (bytes.length !== file.attachment.size) {
      throw new Error("Attachment size changed.");
    }
    const uri = `data:${file.attachment.mimeType};base64,${Buffer.from(bytes).toString("base64")}`;
    storeCachedImageUri(key, uri);
    return uri;
  })();

  inFlightImageLoads.set(key, promise);
  try {
    return await promise;
  } finally {
    if (inFlightImageLoads.get(key) === promise) {
      inFlightImageLoads.delete(key);
    }
  }
}

export function SharedQueueAttachments({
  serverId,
  agentId,
  messageId,
  presentation,
  style,
}: {
  serverId?: string;
  agentId?: string;
  messageId?: string;
  presentation?: QueuePresentation;
  style?: StyleProp<ViewStyle>;
}) {
  if (
    !serverId ||
    !agentId ||
    !messageId ||
    !presentation ||
    (!presentation.attachments.length && !presentation.context?.length)
  )
    return null;

  const imageAttachments = presentation.attachments.filter(isPreviewableImageAttachment);
  const otherAttachments = presentation.attachments.filter(
    (attachment) => !isPreviewableImageAttachment(attachment),
  );

  return (
    <View style={[styles.list, style]}>
      {presentation.context?.map((context, index) => (
        // Context is an ordered captured snapshot without individual IDs.
        // eslint-disable-next-line react/no-array-index-key
        <SharedContext key={index} context={context} />
      ))}
      {imageAttachments.length > 0 ? (
        <View style={styles.thumbnailRow}>
          {imageAttachments.map((attachment) => (
            <SharedImageAttachment
              key={attachment.id}
              serverId={serverId}
              agentId={agentId}
              messageId={messageId}
              attachment={attachment}
            />
          ))}
        </View>
      ) : null}
      {otherAttachments.map((attachment) => (
        <SharedFileAttachment
          key={attachment.id}
          serverId={serverId}
          agentId={agentId}
          messageId={messageId}
          attachment={attachment}
        />
      ))}
    </View>
  );
}

function SharedContext({ context }: { context: QueueContext }) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  const content = useMemo(() => presentQueueContext(context), [context]);
  return (
    <View>
      <Button variant="ghost" size="sm" style={styles.touch} onPress={toggle}>
        {expanded ? "Hide" : "View"} {content.title}
      </Button>
      {expanded ? (
        <ScrollView style={styles.context}>
          <Text selectable style={styles.text}>
            {content.text}
          </Text>
        </ScrollView>
      ) : null}
    </View>
  );
}

function SharedImageAttachment({
  serverId,
  agentId,
  messageId,
  attachment,
}: {
  serverId: string;
  agentId: string;
  messageId: string;
  attachment: QueueAttachment;
}) {
  const isConnected = useHostRuntimeIsConnected(serverId);
  const reportError = useReportActionError();
  const cacheKey = thumbnailCacheKey({
    serverId,
    agentId,
    messageId,
    attachmentId: attachment.id,
  });
  const [thumbnailUri, setThumbnailUri] = useState<string | null>(() =>
    readCachedImageUri(cacheKey),
  );
  const [autoLoadFailed, setAutoLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const cached = readCachedImageUri(cacheKey);
    if (cached) {
      setThumbnailUri(cached);
      setAutoLoadFailed(false);
      return;
    }
    setThumbnailUri(null);
    setAutoLoadFailed(false);
    if (!isConnected || attachment.size > MAX_AUTO_THUMBNAIL_BYTES) return;
    let cancelled = false;
    void (async () => {
      try {
        const uri = await fetchSharedImageUri({
          serverId,
          agentId,
          messageId,
          attachmentId: attachment.id,
        });
        if (!cancelled && mounted.current) {
          setThumbnailUri(uri);
          setAutoLoadFailed(false);
        }
      } catch {
        if (!cancelled && mounted.current) {
          setAutoLoadFailed(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agentId, attachment.id, attachment.size, cacheKey, isConnected, messageId, serverId]);

  const open = useCallback(async () => {
    if (thumbnailUri) {
      setLightboxOpen(true);
      return;
    }
    setBusy(true);
    try {
      const uri = await fetchSharedImageUri({
        serverId,
        agentId,
        messageId,
        attachmentId: attachment.id,
      });
      if (mounted.current) {
        setThumbnailUri(uri);
        setAutoLoadFailed(false);
        setLightboxOpen(true);
      }
    } catch (failure) {
      reportError(failure);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [agentId, attachment.id, messageId, reportError, serverId, thumbnailUri]);

  const press = useCallback(() => {
    void open();
  }, [open]);
  const close = useCallback(() => setLightboxOpen(false), []);
  const thumbSource = useMemo(() => (thumbnailUri ? { uri: thumbnailUri } : null), [thumbnailUri]);
  const lightboxSource = useMemo(
    () => (lightboxOpen && thumbnailUri ? { type: "uri" as const, uri: thumbnailUri } : null),
    [lightboxOpen, thumbnailUri],
  );

  if (autoLoadFailed && !thumbnailUri) {
    return (
      <View>
        <Button variant="ghost" size="sm" style={styles.touch} onPress={press} disabled={busy}>
          {busy ? "Loading..." : attachment.fileName}
        </Button>
        <AttachmentLightbox source={lightboxSource} onClose={close} />
      </View>
    );
  }

  return (
    <View>
      <AttachmentFrame
        onPress={press}
        accessibilityLabel={`Open image ${attachment.fileName}`}
        testID={`shared-attachment-thumbnail-${attachment.id}`}
      >
        {thumbSource ? (
          <Image
            source={thumbSource}
            style={styles.thumbnail}
            resizeMode="cover"
            accessibilityLabel={attachment.fileName}
          />
        ) : (
          <View style={styles.thumbnailPlaceholder} />
        )}
      </AttachmentFrame>
      <AttachmentLightbox source={lightboxSource} onClose={close} />
    </View>
  );
}

interface QueueAttachmentRef {
  serverId: string;
  agentId: string;
  messageId: string;
  attachmentId: string;
}

/** Opens a captured upload: images in the lightbox, anything else as a download. */
export function useQueueAttachmentOpener({
  serverId,
  agentId,
  messageId,
  attachmentId,
}: QueueAttachmentRef) {
  const hosts = useHosts();
  const [busy, setBusy] = useState(false);
  const reportError = useReportActionError();
  const [uri, setUri] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const preview = useMemo(() => (uri ? { type: "uri" as const, uri } : null), [uri]);
  const closePreview = useCallback(() => setUri(null), []);
  const load = useCallback(async () => {
    setBusy(true);
    try {
      const client = requireQueueClient(serverId);
      const result = await client.getMessageQueueAttachment({ agentId, messageId, attachmentId });
      if (result.error || !result.file)
        throw new Error(result.error?.message ?? "Attachment is unavailable.");
      const file = result.file;
      if (
        file.attachment.kind === "image" &&
        isPreviewableImageMimeType(file.attachment.mimeType)
      ) {
        const { bytes } = await client.readFile(
          file.cwd,
          file.path,
          undefined,
          file.attachment.size + 1,
        );
        if (bytes.length !== file.attachment.size) throw new Error("Attachment size changed.");
        if (mounted.current)
          setUri(
            `data:${file.attachment.mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
          );
      } else {
        await useDownloadStore.getState().startDownload({
          serverId,
          scopeId: `queue:${agentId}`,
          fileName: file.attachment.fileName,
          path: file.path,
          daemonProfile: hosts.find((host) => host.serverId === serverId),
          activeConnectionId:
            getHostRuntimeStore().getSnapshot(serverId)?.activeConnectionId ?? null,
          readFile: (targetPath, maxBytes) =>
            client.readFile(file.cwd, targetPath, undefined, maxBytes, 0),
          streamFile: (targetPath, options) =>
            client.streamFile(file.cwd, targetPath, { ...options, timeout: 0 }),
          requestFileDownloadToken: async () => {
            const download = await client.getMessageQueueAttachment({
              agentId,
              messageId,
              attachmentId,
              download: true,
            });
            return {
              token: download.file?.downloadToken ?? null,
              fileName: download.file?.attachment.fileName ?? null,
              mimeType: download.file?.attachment.mimeType ?? null,
              size: download.file?.attachment.size ?? null,
              error: download.error?.message ?? null,
            };
          },
        });
      }
    } catch (failure) {
      reportError(failure);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [serverId, agentId, messageId, attachmentId, hosts, reportError]);
  const open = useCallback(() => {
    void load();
  }, [load]);
  return { busy, open, preview, closePreview };
}

function SharedFileAttachment({
  serverId,
  agentId,
  messageId,
  attachment,
}: {
  serverId: string;
  agentId: string;
  messageId: string;
  attachment: QueueAttachment;
}) {
  const { busy, open, preview, closePreview } = useQueueAttachmentOpener({
    serverId,
    agentId,
    messageId,
    attachmentId: attachment.id,
  });
  return (
    <View>
      <Button variant="ghost" size="sm" style={styles.touch} onPress={open} disabled={busy}>
        {busy ? "Loading..." : attachment.fileName}
      </Button>
      <AttachmentLightbox source={preview} onClose={closePreview} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  context: { maxHeight: 180 },
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  list: { gap: theme.spacing[1] },
  thumbnailRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  thumbnail: {
    width: THUMBNAIL_SIZE,
    height: THUMBNAIL_SIZE,
  },
  thumbnailPlaceholder: {
    width: THUMBNAIL_SIZE,
    height: THUMBNAIL_SIZE,
    backgroundColor: theme.colors.surface1,
  },
  touch: { minHeight: 44, minWidth: 44, alignSelf: "flex-start" },
}));
