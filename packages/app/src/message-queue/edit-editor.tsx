import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Image,
  Text,
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Plus, X } from "lucide-react-native";
import type { QueueAttachment, QueueItem } from "@getpaseo/protocol/message-queue";
import type { PickedImageAttachmentInput } from "@/hooks/image-attachment-picker";
import { useImageAttachmentPicker } from "@/hooks/use-image-attachment-picker";
import { useReportActionError } from "@/hooks/use-action-error";
import { normalizeNativePastedImages } from "@/composer/native-pasted-image";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Shortcut } from "@/components/ui/shortcut";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import { AttachmentLightbox } from "@/components/attachment-lightbox";
import { AttachmentFrame } from "@/components/attachment-pill";
import { isWeb } from "@/constants/platform";
import { hoverStyle } from "@/styles/hover";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { useVortonTouch } from "@/vorton-touch";
import type { AttachmentMetadata } from "@/attachments/types";
import type { NativePastedFile } from "@/composer/native-pasted-image";
import { queueAttachmentStore } from "./attachment-store";
import { reduceAttachedImage } from "@/attachments/service";
import { SharedQueueAttachments } from "./shared-attachments";
import { useQueueEditDrafts } from "./edit-draft-context";
import { type QueueEditDraft, draftHasChanges, draftHasContent } from "./edit-draft";
import { queueEditDraftSession, queueEditDraftStorage } from "./edit-draft-runtime";
import { QueueEditMediaInput } from "./edit-media-input";

const MIN_EDITOR_HEIGHT = 68;
const MAX_EDITOR_HEIGHT = 240;
const THUMBNAIL_SIZE = 48;
const SAVE_SHORTCUT = [["mod", "Enter"]];

/** Present on a browser key event; a native soft keyboard reports the key alone. */
interface SaveShortcutKeys {
  metaKey?: boolean;
  ctrlKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export function QueueEditEditor({
  draft,
  current,
}: {
  draft: QueueEditDraft;
  current: QueueItem | undefined;
}) {
  const touch = useVortonTouch();
  const size = touch ? "md" : "sm";
  const buttonIconSize = touch || !isWeb ? ICON_SIZE.lg : ICON_SIZE.md;
  const { refresh } = useQueueEditDrafts();
  const [working, setWorking] = useState(draft);
  const latest = useRef(draft);
  const writes = useRef(Promise.resolve());
  const inputRef = useRef<EditingTextInputHandle | null>(null);
  // Local draft persistence failed; the editor stays locked until the draft is saved again.
  const [unsaved, setUnsaved] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const active = useRef(true);
  const report = useReportActionError();
  const { pickImages } = useImageAttachmentPicker(report);
  const markUnsaved = useCallback(() => setUnsaved(true), []);

  const syncInputHeight = useCallback(() => {
    if (!isWeb) return;
    const node = inputRef.current?.getNativeRef() as unknown as HTMLTextAreaElement | null;
    if (!node || !("scrollHeight" in node)) return;
    node.style.height = "auto";
    const contentHeight = node.scrollHeight;
    const clamped = Math.min(Math.max(contentHeight, MIN_EDITOR_HEIGHT), MAX_EDITOR_HEIGHT);
    node.style.height = `${clamped}px`;
    node.style.overflowY = contentHeight > MAX_EDITOR_HEIGHT ? "auto" : "hidden";
  }, []);

  useLayoutEffect(() => {
    syncInputHeight();
  }, [syncInputHeight, working.text]);

  const update = useCallback(
    (changes: Partial<Pick<QueueEditDraft, "text" | "attachments" | "localAttachments">>) => {
      setWorking((value) => ({ ...value, ...changes }));
      writes.current = writes.current.then(async () => {
        latest.current = await queueEditDraftSession.update(latest.current, {
          ...latest.current,
          ...changes,
        });
        return;
      });
      void writes.current.catch(markUnsaved);
    },
    [markUnsaved],
  );
  const add = useCallback(
    (images: PickedImageAttachmentInput[]) => {
      if (!active.current || saving || processing || !images.length) return;
      setProcessing(true);
      void (async () => {
        const added: QueueEditDraft["localAttachments"] = [];
        try {
          for (const image of images)
            added.push({
              kind: "image",
              metadata: await queueAttachmentStore.save(await reduceAttachedImage(image)),
            });
          await writes.current;
          if (!active.current) {
            await Promise.all(
              added.map(({ metadata }) => queueAttachmentStore.delete({ attachment: metadata })),
            );
            return;
          }
          const next = await queueEditDraftSession.update(latest.current, {
            ...latest.current,
            localAttachments: [...latest.current.localAttachments, ...added],
          });
          latest.current = next;
          setWorking(next);
        } catch (failure) {
          await Promise.allSettled(
            added.map(({ metadata }) => queueAttachmentStore.delete({ attachment: metadata })),
          );
          report(failure);
        } finally {
          setProcessing(false);
        }
      })();
    },
    [processing, saving, report],
  );
  const choose = useCallback(() => {
    void pickImages()
      .then((images) => {
        if (images) add(images);
        return;
      })
      .catch(report);
  }, [pickImages, add, report]);
  const cancel = useCallback(() => {
    active.current = false;
    setSaving(true);
    void writes.current
      .catch(() => undefined)
      .then(() => queueEditDraftSession.discard(latest.current))
      .then(refresh)
      .catch((failure) => {
        active.current = true;
        report(failure);
      })
      .finally(() => setSaving(false));
  }, [refresh, report]);
  const save = useCallback(() => {
    setSaving(true);
    void writes.current
      .then(() => queueEditDraftSession.save(latest.current))
      .then(refresh)
      .catch(async (failure) => {
        const persisted = (await queueEditDraftStorage.list()).find(
          (entry) => entry.id === draft.id,
        );
        if (persisted) latest.current = persisted;
        report(failure);
        await refresh();
      })
      .finally(() => setSaving(false));
  }, [refresh, report, draft.id]);
  const retryDraft = useCallback(() => {
    writes.current = writes.current
      .catch(() => undefined)
      .then(async () => {
        latest.current = await queueEditDraftSession.update(latest.current, working);
        setUnsaved(false);
        return;
      });
    void writes.current.catch(markUnsaved);
  }, [working, markUnsaved]);
  const changeText = useCallback(
    (text: string) => {
      update({ text });
      syncInputHeight();
    },
    [syncInputHeight, update],
  );
  const pasteImages = useCallback(
    (files: readonly NativePastedFile[]) => {
      try {
        add(normalizeNativePastedImages(files));
      } catch (failure) {
        report(failure);
      }
    },
    [add, report],
  );
  const contextPresentation = useMemo(
    () => ({ ...draft.original, attachments: [] }),
    [draft.original],
  );
  const source = useMemo(
    () => (preview ? { type: "uri" as const, uri: preview } : null),
    [preview],
  );
  const closePreview = useCallback(() => setPreview(null), []);
  const removeRemote = useCallback(
    (id: string) => update({ attachments: working.attachments.filter((file) => file.id !== id) }),
    [working.attachments, update],
  );
  const removeLocal = useCallback(
    (metadata: AttachmentMetadata) => {
      update({
        localAttachments: working.localAttachments.filter(
          (file) => file.metadata.id !== metadata.id,
        ),
      });
      void writes.current
        .then(() => queueAttachmentStore.delete({ attachment: metadata }))
        .catch(report);
    },
    [working.localAttachments, update, report],
  );
  const openLocal = useCallback(
    (metadata: AttachmentMetadata) => {
      void queueAttachmentStore
        .encodeBase64({ attachment: metadata })
        .then((base64) => {
          setPreview(`data:${metadata.mimeType};base64,${base64}`);
          return;
        })
        .catch(report);
    },
    [report],
  );
  const changedElsewhere = current && current.revision !== draft.original.revision;
  const unavailable = !current || current.delivery.status !== "queued";
  useQueueEditHold({ draft, current, latest, report });
  const disabled = saving || processing || unsaved || !!draft.submissionId;
  const hasMedia = working.attachments.length > 0 || working.localAttachments.length > 0;
  const saveDisabled =
    disabled || unavailable || !draftHasContent(working) || !draftHasChanges(working);
  // Command or Control with Enter saves, like the Save button; Enter alone still starts a line.
  const saveOnShortcut = useCallback(
    (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
      const key = event.nativeEvent as TextInputKeyPressEventData & SaveShortcutKeys;
      if (key.key !== "Enter" || !(key.metaKey || key.ctrlKey)) return;
      if (isImeComposingKeyboardEvent(key)) return;
      event.preventDefault();
      if (!saveDisabled) save();
    },
    [save, saveDisabled],
  );
  return (
    <QueueEditMediaInput add={add} disabled={disabled} onError={report}>
      <View style={styles.editor} testID={`queue-edit-draft-${draft.id}`}>
        <View style={styles.surface}>
          <QueueEditNotices
            unavailable={unavailable}
            changedElsewhere={Boolean(changedElsewhere)}
            hasSubmissionId={Boolean(draft.submissionId)}
          />
          <SharedQueueAttachments
            serverId={draft.serverId}
            agentId={draft.agentId}
            messageId={draft.original.id}
            presentation={contextPresentation}
          />
          {hasMedia ? (
            <View style={styles.media}>
              {working.attachments.map((attachment) => (
                <RemoteMedia
                  key={attachment.id}
                  draft={draft}
                  attachment={attachment}
                  disabled={disabled}
                  remove={removeRemote}
                />
              ))}
              {working.localAttachments.map(({ metadata }) => (
                <LocalMedia
                  key={metadata.id}
                  metadata={metadata}
                  disabled={disabled}
                  remove={removeLocal}
                  open={openLocal}
                />
              ))}
            </View>
          ) : null}
          <EditingTextInput
            ref={inputRef}
            initialValue={working.text}
            onChangeText={changeText}
            multiline
            editable={!saving && !processing && !draft.submissionId}
            onPasteImages={pasteImages}
            onPasteError={report}
            onKeyPress={saveOnShortcut}
            style={styles.input}
            accessibilityLabel="Edit queued message"
          />
          {unsaved ? (
            <View style={styles.errorRow}>
              <Text style={styles.error} accessibilityRole="alert">
                This draft could not be saved on this device.
              </Text>
              {!draft.submissionId ? (
                <Button size={size} variant="outline" onPress={retryDraft}>
                  Retry saving draft
                </Button>
              ) : null}
            </View>
          ) : null}
          <QueueEditActions
            touch={touch}
            size={size}
            buttonIconSize={buttonIconSize}
            disabled={disabled}
            cancelDisabled={saving || processing}
            saveDisabled={saveDisabled}
            onChoose={choose}
            onCancel={cancel}
            onSave={save}
          />
        </View>
        <AttachmentLightbox source={source} onClose={closePreview} />
      </View>
    </QueueEditMediaInput>
  );
}

function QueueEditNotices({
  unavailable,
  changedElsewhere,
  hasSubmissionId,
}: {
  unavailable: boolean;
  changedElsewhere: boolean;
  hasSubmissionId: boolean;
}) {
  return (
    <>
      {unavailable ? (
        <Text style={styles.muted}>
          This message is no longer editable in the queue. Your draft is still saved on this device.
        </Text>
      ) : null}
      {changedElsewhere ? (
        <Text style={styles.muted}>
          The message changed on another device. Saving this original revision will preserve your
          edit as a conflict for review.
        </Text>
      ) : null}
      {hasSubmissionId ? (
        <Text style={styles.muted}>
          This edit may already be saved. Check its queue synchronization status before discarding
          this local draft.
        </Text>
      ) : null}
    </>
  );
}

function QueueEditActions({
  touch,
  size,
  buttonIconSize,
  disabled,
  cancelDisabled,
  saveDisabled,
  onChoose,
  onCancel,
  onSave,
}: {
  touch: boolean;
  size: "sm" | "md";
  buttonIconSize: number;
  disabled: boolean;
  cancelDisabled: boolean;
  saveDisabled: boolean;
  onChoose: () => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const attachButtonStyle = useMemo(
    () => [
      styles.attachButton,
      touch && styles.touchAttachButton,
      disabled ? styles.iconButtonRest : styles.iconButtonHoverable,
      disabled && styles.buttonDisabled,
    ],
    [disabled, touch],
  );
  return (
    <View style={styles.actions}>
      <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <PressHighlight
            accessibilityRole="button"
            accessibilityLabel="Add images"
            disabled={disabled}
            onPress={onChoose}
            style={attachButtonStyle}
            testID="queue-edit-add-images"
          >
            <ThemedPlus size={buttonIconSize} uniProps={iconInheritedColorMapping} />
          </PressHighlight>
        </TooltipTrigger>
        <TooltipContent side="top" align="center" offset={8}>
          <Text style={styles.tooltipText}>Add images</Text>
        </TooltipContent>
      </Tooltip>
      <View style={styles.saveActions}>
        <Button size={size} variant="outline" disabled={cancelDisabled} onPress={onCancel}>
          Cancel
        </Button>
        <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <Button size={size} variant="default" disabled={saveDisabled} onPress={onSave}>
              Save
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top" align="center" offset={8}>
            <View style={styles.tooltipRow}>
              <Text style={styles.tooltipText}>Save</Text>
              <Shortcut chord={SAVE_SHORTCUT} />
            </View>
          </TooltipContent>
        </Tooltip>
      </View>
    </View>
  );
}
/**
 * Holds the message from delivery while this editor shows its current revision: renews every
 * 30 seconds, acquiring again after a reload. Closing the editor never releases the hold: the
 * draft outlives the editor and every tab showing the thread shares its holder, so a release on
 * unmount could free a message another tab is still editing. Discarding releases through the
 * draft session, a submitted edit releases on the daemon, and an editor that simply closed is
 * covered by the daemon's two-minute expiry.
 */
function useQueueEditHold({
  draft,
  current,
  latest,
  report,
}: {
  draft: QueueEditDraft;
  current: QueueItem | undefined;
  latest: { readonly current: QueueEditDraft };
  report: (error: unknown) => void;
}) {
  const holdable =
    current?.delivery.status === "queued" &&
    current.revision === draft.original.revision &&
    !draft.submissionId;
  useEffect(() => {
    if (!holdable) return;
    return queueEditDraftSession.keepHeld(() => latest.current, report);
  }, [holdable, latest, report]);
}

function RemoteMedia({
  draft,
  attachment,
  disabled,
  remove,
}: {
  draft: QueueEditDraft;
  attachment: QueueAttachment;
  disabled: boolean;
  remove(id: string): void;
}) {
  const touch = useVortonTouch();
  const presentation = useMemo(
    () => ({ ...draft.original, context: [], attachments: [attachment] }),
    [draft.original, attachment],
  );
  const onRemove = useCallback(() => remove(attachment.id), [remove, attachment.id]);
  if (attachment.kind === "image") {
    return (
      <View style={styles.thumbnailChip}>
        <SharedQueueAttachments
          serverId={draft.serverId}
          agentId={draft.agentId}
          messageId={draft.original.id}
          presentation={presentation}
        />
        <PressHighlight
          onPress={onRemove}
          disabled={disabled}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={`Remove ${attachment.fileName}`}
          style={[styles.removeBadge, disabled && styles.buttonDisabled]}
        >
          <ThemedX size={12} uniProps={iconForegroundMutedMapping} />
        </PressHighlight>
      </View>
    );
  }
  return (
    <View style={styles.attachment}>
      <SharedQueueAttachments
        serverId={draft.serverId}
        agentId={draft.agentId}
        messageId={draft.original.id}
        presentation={presentation}
      />
      <Button
        size={touch ? "md" : "sm"}
        variant="ghost"
        leftIcon={X}
        accessibilityLabel={`Remove ${attachment.fileName}`}
        disabled={disabled}
        onPress={onRemove}
      />
    </View>
  );
}
function LocalMedia({
  metadata,
  disabled,
  remove,
  open,
}: {
  metadata: AttachmentMetadata;
  disabled: boolean;
  remove(metadata: AttachmentMetadata): void;
  open(metadata: AttachmentMetadata): void;
}) {
  const [previewUri, setPreviewUri] = useState<string | null>(null);
  const onRemove = useCallback(() => remove(metadata), [remove, metadata]);
  const onOpen = useCallback(() => open(metadata), [open, metadata]);
  const label = metadata.fileName ?? "image";

  useEffect(() => {
    let disposed = false;
    let resolvedUrl: string | null = null;
    void (async () => {
      try {
        const url = await queueAttachmentStore.resolvePreviewUrl({ attachment: metadata });
        if (disposed) {
          await queueAttachmentStore.releasePreviewUrl?.({ attachment: metadata, url });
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
        void queueAttachmentStore.releasePreviewUrl?.({ attachment: metadata, url: resolvedUrl });
      }
    };
  }, [metadata]);

  const imageSource = useMemo(() => (previewUri ? { uri: previewUri } : null), [previewUri]);

  return (
    <View style={styles.thumbnailChip}>
      <AttachmentFrame onPress={onOpen} accessibilityLabel={`Open ${label}`}>
        {imageSource ? (
          <Image source={imageSource} style={styles.thumbnail} accessibilityLabel={label} />
        ) : (
          <View style={styles.thumbnailPlaceholder} />
        )}
      </AttachmentFrame>
      <PressHighlight
        onPress={onRemove}
        disabled={disabled}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={`Remove ${label}`}
        style={[styles.removeBadge, disabled && styles.buttonDisabled]}
      >
        <ThemedX size={12} uniProps={iconForegroundMutedMapping} />
      </PressHighlight>
    </View>
  );
}

const ThemedPlus = withUnistyles(Plus);
const ThemedX = withUnistyles(X);
const iconForegroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const iconInheritedColorMapping = isWeb
  ? () => ({ color: "currentColor" })
  : iconForegroundMutedMapping;

const styles = StyleSheet.create((theme) => ({
  editor: {
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
  },
  surface: {
    backgroundColor: theme.colors.composerBackground,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.composerBorder,
    borderRadius: theme.borderRadius.xl,
    paddingTop: {
      xs: theme.spacing[3],
      md: theme.spacing[4],
    },
    paddingBottom: {
      xs: theme.spacing[2],
      md: theme.spacing[3],
    },
    paddingHorizontal: {
      xs: theme.spacing[3],
      md: theme.spacing[4],
    },
    gap: theme.spacing[2],
  },
  input: {
    width: "100%",
    color: theme.colors.foreground,
    fontSize: theme.fontSize.content,
    fontWeight: theme.fontWeight.normal,
    minHeight: MIN_EDITOR_HEIGHT,
    paddingHorizontal: 0,
    paddingVertical: theme.spacing[1],
    borderWidth: 0,
    textAlignVertical: "top",
    ...(isWeb
      ? ({
          lineHeight: theme.fontSize.content * 1.4,
          maxHeight: MAX_EDITOR_HEIGHT,
          outlineStyle: "none",
          outlineWidth: 0,
          outlineColor: "transparent",
          resize: "none",
        } as object)
      : {}),
  },
  muted: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  error: { color: theme.colors.destructive, fontSize: theme.fontSize.sm },
  errorRow: {
    gap: theme.spacing[2],
    alignItems: "flex-start",
  },
  media: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingBottom: theme.spacing[1],
  },
  attachment: { flexDirection: "row", alignItems: "center" },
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
    backgroundColor: theme.appearance ? theme.colors.statusBadgeBackground : theme.colors.surface2,
  },
  removeBadge: {
    position: "absolute",
    top: -6,
    right: -6,
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: theme.appearance ? theme.colors.statusBadgeBackground : theme.colors.surface2,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 1,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  attachButton: {
    width: 28,
    height: 28,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    marginLeft: -6,
  },
  touchAttachButton: {
    width: 44,
    height: 44,
    minWidth: 44,
    minHeight: 44,
    marginLeft: 0,
  },
  iconButtonHoverable: hoverStyle(
    { backgroundColor: theme.colors.hoverFill, color: theme.colors.foreground },
    { color: theme.colors.foregroundMuted },
  ),
  iconButtonRest: { _web: { color: theme.colors.foregroundMuted } },
  buttonDisabled: {
    opacity: 0.5,
  },
  tooltipRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
  saveActions: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
}));
