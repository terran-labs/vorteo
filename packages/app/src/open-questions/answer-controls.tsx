import {
  isAllowedQuestionAnswerImageMime,
  QUESTION_ANSWER_MAX_ATTACHMENT_BYTES,
  QUESTION_ANSWER_MAX_ATTACHMENTS,
  questionAllowsOther,
  questionOptions,
  type AgentQuestion,
  type QuestionOption,
} from "@getpaseo/protocol/agent-questions";
import { CheckSquare, Image as ImageIcon, Sparkles, Square, Trash2 } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  deleteAttachments,
  persistAttachmentFromBlob,
  persistAttachmentFromDataUrl,
  persistAttachmentFromFileUri,
} from "@/attachments/service";
import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import type { AttachmentMetadata } from "@/attachments/types";
import { normalizeNativePastedImages, type NativePastedFile } from "@/composer/native-pasted-image";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { LinkedText } from "@/components/ui/linked-text";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { isNative, isWeb } from "@/constants/platform";
import type { ForgeShorthand } from "@/git/forge-shorthand";
import { useReportActionError } from "@/hooks/use-action-error";
import type { PickedImageAttachmentInput } from "@/hooks/image-attachment-picker";
import { useImageAttachmentPicker } from "@/hooks/use-image-attachment-picker";
import { usePreviewsHttpBase } from "@/previews/use-previews";
import { useSessionStore } from "@/stores/session-store";
import { hoverStyle } from "@/styles/hover";
import { useIsOnSidebarSurface } from "@/styles/surface-backdrop";
import type { Theme } from "@/styles/theme";
import { useVortonTouch } from "@/vorton-touch";
import { QuestionAnswerMediaInput } from "./answer-media-input";
import { DraftAnswerMediaStrip } from "./answer-media-strip";
import {
  EVERY_CARD,
  questionDraftKey,
  sameComposer,
  useQuestionDraft,
  type DraftComposer,
} from "./drafts";
import { collectQuestionGallerySlides, QuestionMediaGalleryModal } from "./media-gallery";
import {
  composeOptionAnswer,
  composeTextAnswer,
  answerName,
  openBoxContent,
  optionButtonLabel,
  type ComposedAnswer,
} from "./model";
import { MediaOptionGrid, questionUsesMediaGrid } from "./media-option-grid";
import { NoteButton } from "./note-button";

/** Long recommendations get a taller field so the owner can read what they are accepting. */
const MULTILINE_THRESHOLD = 60;
/** The daemon's limits for a note and for a written answer. */
const NOTE_MAX_LENGTH = 2000;
const ANSWER_MAX_LENGTH = 4000;
const ThemedTrash = withUnistyles(Trash2);
const ThemedImageIcon = withUnistyles(ImageIcon);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const DISABLED_STATE = { disabled: true };
const ENABLED_STATE = { disabled: false };

function useQuestionAnswerMediaSupported(
  serverId: string | undefined,
  askedBy: string | undefined,
): boolean {
  // COMPAT(agentQuestionAnswerMedia): added December 2026; hide photo controls on older daemons.
  return useSessionStore((state) =>
    Boolean(
      askedBy !== "daemon:lead-launch" &&
      serverId &&
      state.sessions[serverId]?.serverInfo?.features?.agentQuestionAnswerMedia === true,
    ),
  );
}

async function persistPickedQuestionPhoto(
  image: PickedImageAttachmentInput,
): Promise<AttachmentMetadata> {
  if (image.source.kind === "blob") {
    return persistAttachmentFromBlob({
      blob: image.source.blob,
      mimeType: image.mimeType,
      fileName: image.fileName,
    });
  }
  if (image.source.kind === "data_url") {
    return persistAttachmentFromDataUrl({
      dataUrl: image.source.dataUrl,
      mimeType: image.mimeType,
      fileName: image.fileName,
    });
  }
  return persistAttachmentFromFileUri({
    uri: image.source.uri,
    mimeType: image.mimeType,
    fileName: image.fileName,
  });
}

function useDraftAnswerPhotos({
  draftKey,
  enabled,
  disabled,
  attachments,
  addAttachments,
}: {
  /** A pick that finishes after the draft key changed deletes its photos instead of adding them. */
  draftKey: string;
  enabled: boolean;
  disabled: boolean;
  attachments: readonly AttachmentMetadata[];
  addAttachments: (items: readonly AttachmentMetadata[]) => void;
}) {
  const [processing, setProcessing] = useState(false);
  const processingRef = useRef(false);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const reportError = useReportActionError();
  const { pickImages } = useImageAttachmentPicker(reportError);

  useEffect(
    () => () => {
      mountedRef.current = false;
      generationRef.current += 1;
    },
    [],
  );

  useEffect(
    () => () => {
      generationRef.current += 1;
    },
    [draftKey],
  );

  const invalidate = useCallback(() => {
    generationRef.current += 1;
  }, []);

  const addPickedPhotos = useCallback(
    (images: PickedImageAttachmentInput[]) => {
      if (!enabled || disabled || processingRef.current || images.length === 0) return;
      const room = Math.max(0, QUESTION_ANSWER_MAX_ATTACHMENTS - attachments.length);
      if (room === 0) {
        reportError(
          new Error(`Attach at most ${QUESTION_ANSWER_MAX_ATTACHMENTS} images per answer.`),
        );
        return;
      }
      const batch = images.slice(0, room);
      if (images.length > room) {
        reportError(
          new Error(`Only ${QUESTION_ANSWER_MAX_ATTACHMENTS} images can be attached per answer.`),
        );
      }
      const runGeneration = generationRef.current;
      processingRef.current = true;
      setProcessing(true);
      void (async () => {
        const persisted: AttachmentMetadata[] = [];
        // Each saved photo is held from the moment it lands, so attachment clean-up never takes it.
        const holds: (() => void)[] = [];
        const isStale = () => !mountedRef.current || generationRef.current !== runGeneration;
        try {
          for (const image of batch) {
            if (isStale()) break;
            const saved = await persistPickedQuestionPhoto(image);
            holds.push(retainAttachmentForGarbageCollection(saved.id));
            if (isStale()) {
              await deleteAttachments([saved]);
              break;
            }
            if (!isAllowedQuestionAnswerImageMime(saved.mimeType)) {
              await deleteAttachments([saved]);
              reportError(
                new Error(
                  "Only PNG, JPEG, GIF, WebP, and AVIF images can be attached to question answers.",
                ),
              );
              continue;
            }
            if ((saved.byteSize ?? 0) > QUESTION_ANSWER_MAX_ATTACHMENT_BYTES) {
              await deleteAttachments([saved]);
              reportError(new Error("Attached images must be 25 MB or smaller."));
              continue;
            }
            persisted.push(saved);
          }
          if (isStale()) {
            if (persisted.length > 0) await deleteAttachments(persisted);
          } else if (persisted.length > 0) {
            addAttachments(persisted);
          }
        } catch (error) {
          if (persisted.length > 0) {
            await deleteAttachments(persisted);
          }
          if (!isStale()) reportError(error);
        } finally {
          for (const release of holds) release();
          processingRef.current = false;
          if (mountedRef.current) setProcessing(false);
        }
      })();
    },
    [addAttachments, attachments.length, disabled, enabled, reportError],
  );

  const pickPhotos = useCallback(() => {
    if (!enabled || disabled || processingRef.current) return;
    void pickImages()
      .then((images) => {
        if (images?.length) addPickedPhotos(images);
        return;
      })
      .catch(reportError);
  }, [addPickedPhotos, disabled, enabled, pickImages, reportError]);

  const pasteNativeImages = useCallback(
    (files: readonly NativePastedFile[]) => {
      if (!enabled || disabled) return;
      try {
        addPickedPhotos(normalizeNativePastedImages(files));
      } catch (error) {
        reportError(error);
      }
    },
    [addPickedPhotos, disabled, enabled, reportError],
  );

  return {
    processing,
    invalidate,
    pickPhotos,
    addPickedPhotos,
    pasteNativeImages,
    reportError,
  };
}

function AttachPhotoButton({
  disabled,
  onPress,
  testID,
}: {
  disabled: boolean;
  onPress: () => void;
  testID: string;
}) {
  const isTouch = useVortonTouch();
  const onSidebarSurface = useIsOnSidebarSurface();
  const buttonStyle = useMemo(
    () => [
      styles.attachPhotoButton,
      isTouch ? styles.attachPhotoButtonTouch : styles.attachPhotoButtonDesktop,
      !disabled &&
        (onSidebarSurface
          ? styles.attachPhotoButtonSidebarHoverable
          : styles.attachPhotoButtonHoverable),
      disabled && styles.deleteButtonDisabled,
    ],
    [disabled, isTouch, onSidebarSurface],
  );
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          onPress={onPress}
          disabled={disabled}
          style={buttonStyle}
          accessibilityRole="button"
          accessibilityLabel="Add photo"
          accessibilityState={disabled ? DISABLED_STATE : ENABLED_STATE}
          testID={testID}
        >
          {isWeb ? (
            <ImageIcon size={15} color="currentColor" />
          ) : (
            <ThemedImageIcon size={15} uniProps={mutedIcon} />
          )}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="top" offset={6}>
        <TooltipText label="Add photo" description="Attach, paste, or drop screenshots" />
      </TooltipContent>
    </Tooltip>
  );
}

interface ControlsProps {
  serverId?: string;
  question: AgentQuestion;
  canAnswer: boolean;
  pending: boolean;
  onAnswer: (answer: ComposedAnswer) => void;
  canDismiss?: boolean;
  dismissing?: boolean;
  onRequestDismiss?: () => void;
  shorthand?: ForgeShorthand | null;
  testIDPrefix: string;
}

function DeleteQuestionButton({
  questionId,
  disabled,
  onPress,
  testIDPrefix,
}: {
  questionId: string;
  disabled: boolean;
  onPress: () => void;
  testIDPrefix: string;
}) {
  const isTouch = useVortonTouch();
  const onSidebarSurface = useIsOnSidebarSurface();
  const buttonStyle = useMemo(
    () => [
      styles.deleteButton,
      isTouch ? styles.deleteButtonTouch : styles.deleteButtonDesktop,
      !disabled &&
        (onSidebarSurface ? styles.deleteButtonSidebarHoverable : styles.deleteButtonHoverable),
      disabled && styles.deleteButtonDisabled,
    ],
    [disabled, isTouch, onSidebarSurface],
  );
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          onPress={onPress}
          disabled={disabled}
          style={buttonStyle}
          accessibilityRole="button"
          accessibilityLabel="Delete question"
          accessibilityState={disabled ? DISABLED_STATE : ENABLED_STATE}
          testID={`${testIDPrefix}-delete-${questionId}`}
        >
          {isWeb ? (
            <Trash2 size={15} color="currentColor" />
          ) : (
            <ThemedTrash size={15} uniProps={mutedIcon} />
          )}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="top" offset={6}>
        <TooltipText label="Delete question" description="Remove without answering" />
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Answer controls for one question. Free-text questions get one editable field pre-filled with the
 * recommendation. Button questions answer in one click; each answer has its own note button, an
 * answer the agent marked as needing words opens its box first, and unless the agent turned it off
 * an Other answer covers the case where none of the options fit.
 */
export function QuestionAnswerControls(props: ControlsProps) {
  const kind = props.question.input?.kind ?? "text";
  return kind === "text" ? <TextAnswer {...props} /> : <OptionAnswer {...props} />;
}

function TextAnswerActions({
  questionId,
  canAnswer,
  pending,
  processing,
  hasAnswer,
  edited,
  mediaSupported,
  attachDisabled,
  canDismiss,
  dismissing,
  onSend,
  onPickPhoto,
  onReset,
  onRequestDismiss,
  testIDPrefix,
}: {
  questionId: string;
  canAnswer: boolean;
  pending: boolean;
  processing: boolean;
  hasAnswer: boolean;
  edited: boolean;
  mediaSupported: boolean;
  attachDisabled: boolean;
  canDismiss: boolean;
  dismissing: boolean;
  onSend: () => void;
  onPickPhoto: () => void;
  onReset: () => void;
  onRequestDismiss?: () => void;
  testIDPrefix: string;
}) {
  return (
    <View style={styles.footerActions}>
      <Button
        variant="default"
        size="md"
        disabled={!canAnswer || pending || processing || !hasAnswer}
        loading={pending}
        onPress={onSend}
        testID={`${testIDPrefix}-send-${questionId}`}
      >
        {edited ? "Send answer" : "Accept recommendation"}
      </Button>
      {mediaSupported ? (
        <AttachPhotoButton
          disabled={attachDisabled}
          onPress={onPickPhoto}
          testID={`${testIDPrefix}-attach-photo-${questionId}`}
        />
      ) : null}
      {edited ? (
        <Button
          variant="ghost"
          size="md"
          onPress={onReset}
          testID={`${testIDPrefix}-reset-${questionId}`}
        >
          Reset
        </Button>
      ) : null}
      {onRequestDismiss ? (
        <DeleteQuestionButton
          questionId={questionId}
          disabled={!canDismiss || pending || dismissing}
          onPress={onRequestDismiss}
          testIDPrefix={testIDPrefix}
        />
      ) : null}
    </View>
  );
}

function TextAnswer({
  serverId,
  question,
  canAnswer,
  pending,
  onAnswer,
  canDismiss = false,
  dismissing = false,
  onRequestDismiss,
  testIDPrefix,
}: ControlsProps) {
  const recommended = question.recommendedDefault;
  const mediaSupported = useQuestionAnswerMediaSupported(serverId, question.askedBy);
  const draftKey = questionDraftKey(serverId, question);
  // Shared with every other card showing this question, such as the left sidebar's.
  const {
    text: draft,
    textResetKey,
    setText,
    attachments,
    addAttachments,
    removeAttachment,
    clearAttachments,
  } = useQuestionDraft(draftKey, recommended);
  const setDraft = useCallback((value: string) => setText(value), [setText]);
  const photos = useDraftAnswerPhotos({
    draftKey,
    enabled: mediaSupported,
    disabled: !canAnswer || pending,
    attachments,
    addAttachments,
  });
  const multiline =
    (question.input?.kind === "text" && question.input.multiline === true) ||
    recommended.length > MULTILINE_THRESHOLD ||
    // A line break in the default shows as one: a single-line input would drop it.
    recommended.includes("\n");
  const composed = composeTextAnswer(question, draft, attachments);
  const edited = composed.source === "edited" || attachments.length > 0;
  const busy = !canAnswer || pending || photos.processing;
  const send = useCallback(() => {
    if (composed.answer && !photos.processing) onAnswer(composed);
  }, [composed, onAnswer, photos.processing]);
  const reset = useCallback(() => {
    photos.invalidate();
    setText(recommended, EVERY_CARD);
    clearAttachments();
  }, [clearAttachments, photos, recommended, setText]);
  return (
    <QuestionAnswerMediaInput
      enabled={mediaSupported}
      add={photos.addPickedPhotos}
      disabled={busy}
      onError={photos.reportError}
    >
      <View style={styles.stack}>
        <FormTextInput
          size="md"
          initialValue={draft}
          resetKey={textResetKey}
          onChangeText={setDraft}
          onSubmitEditing={multiline ? undefined : send}
          onPasteImages={mediaSupported ? photos.pasteNativeImages : undefined}
          onPasteError={mediaSupported ? photos.reportError : undefined}
          editable={canAnswer}
          multiline={multiline}
          selectTextOnFocus
          maxLength={ANSWER_MAX_LENGTH}
          accessibilityLabel={`Answer: ${question.question}`}
          testID={`${testIDPrefix}-answer-${question.id}`}
        />
        {mediaSupported ? (
          <DraftAnswerMediaStrip
            attachments={attachments}
            disabled={busy}
            onRemove={removeAttachment}
            testIDPrefix={`${testIDPrefix}-draft-media-${question.id}`}
          />
        ) : null}
        <TextAnswerActions
          questionId={question.id}
          canAnswer={canAnswer}
          pending={pending}
          processing={photos.processing}
          hasAnswer={Boolean(composed.answer)}
          edited={edited}
          mediaSupported={mediaSupported}
          attachDisabled={busy || attachments.length >= QUESTION_ANSWER_MAX_ATTACHMENTS}
          canDismiss={canDismiss}
          dismissing={dismissing}
          onSend={send}
          onPickPhoto={photos.pickPhotos}
          onReset={reset}
          onRequestDismiss={onRequestDismiss}
          testIDPrefix={testIDPrefix}
        />
      </View>
    </QuestionAnswerMediaInput>
  );
}

interface ComposerMediaProps {
  supported: boolean;
  attachments: readonly AttachmentMetadata[];
  processing: boolean;
  onPick: () => void;
  onAdd: (images: PickedImageAttachmentInput[]) => void;
  onPasteNative: (files: readonly NativePastedFile[]) => void;
  onRemove: (id: string) => void;
  onError: (message: string) => void;
}

function AnswerComposerFooter({
  media,
  attachDisabled,
  onSend,
  onCancel,
  ready,
  pending,
  sendLabel,
  testID,
}: {
  media?: ComposerMediaProps;
  attachDisabled: boolean;
  onSend?: () => void;
  onCancel?: () => void;
  ready: boolean;
  pending: boolean;
  sendLabel?: string;
  testID: string;
}) {
  const showAttach = Boolean(media?.supported);
  if (!onSend) {
    if (!showAttach || !media) return null;
    return (
      <View style={styles.composerAttachOnly}>
        <AttachPhotoButton
          disabled={attachDisabled}
          onPress={media.onPick}
          testID={`${testID}-attach-photo`}
        />
      </View>
    );
  }
  return (
    <View style={styles.composerActions}>
      {showAttach && media ? (
        <View style={styles.composerLeading}>
          <AttachPhotoButton
            disabled={attachDisabled}
            onPress={media.onPick}
            testID={`${testID}-attach-photo`}
          />
        </View>
      ) : null}
      {onCancel ? (
        <Button variant="ghost" size="md" onPress={onCancel} testID={`${testID}-cancel`}>
          Cancel
        </Button>
      ) : null}
      <Button
        variant="default"
        size="md"
        disabled={!ready}
        loading={pending}
        onPress={onSend}
        testID={`${testID}-send`}
      >
        {sendLabel ?? "Send"}
      </Button>
    </View>
  );
}

const NOOP_ADD = (_images: PickedImageAttachmentInput[]) => {};
const NOOP_ERROR = (_message: string) => {};

/**
 * The one answer box, opened under whatever it belongs to: an option's note, the Other answer, or
 * a tick-box selection's note. Its Send names the answer it sends.
 */
const EMPTY_MEDIA_PROPS: ComposerMediaProps = {
  supported: false,
  attachments: [],
  processing: false,
  onPick: () => {},
  onAdd: NOOP_ADD,
  onPasteNative: () => {},
  onRemove: () => {},
  onError: NOOP_ERROR,
};

function AnswerComposer({
  label,
  placeholder,
  sendLabel,
  value,
  resetKey,
  required,
  maxLength = NOTE_MAX_LENGTH,
  autoFocus,
  canAnswer,
  pending,
  onChangeText,
  onSend,
  onCancel,
  media = EMPTY_MEDIA_PROPS,
  testID,
}: {
  label: string;
  placeholder: string;
  sendLabel?: string;
  value: string;
  resetKey: string;
  required: boolean;
  maxLength?: number;
  autoFocus: boolean;
  canAnswer: boolean;
  pending: boolean;
  onChangeText: (value: string) => void;
  onSend?: () => void;
  onCancel?: () => void;
  media?: ComposerMediaProps;
  testID: string;
}) {
  const busy = !canAnswer || pending || media.processing;
  const hasContent = value.trim().length > 0 || media.attachments.length > 0;
  const ready = !busy && (!required || hasContent);
  const submit = useCallback(() => {
    if (ready) onSend?.();
  }, [onSend, ready]);
  const cancelOnEscape = useCallback(
    (event: { nativeEvent: { key: string } }) => {
      if (event.nativeEvent.key === "Escape") onCancel?.();
    },
    [onCancel],
  );
  const attachDisabled = busy || media.attachments.length >= QUESTION_ANSWER_MAX_ATTACHMENTS;
  return (
    <QuestionAnswerMediaInput
      enabled={media.supported}
      add={media.onAdd}
      disabled={busy}
      onError={media.onError}
    >
      <View style={styles.composer}>
        <FormTextInput
          size="md"
          initialValue={value}
          resetKey={resetKey}
          onChangeText={onChangeText}
          onSubmitEditing={onSend ? submit : undefined}
          onPasteImages={media.supported ? media.onPasteNative : undefined}
          onPasteError={media.supported ? media.onError : undefined}
          editable={canAnswer}
          autoFocus={autoFocus}
          onKeyPress={onCancel ? cancelOnEscape : undefined}
          maxLength={maxLength}
          placeholder={placeholder}
          accessibilityLabel={label}
          testID={testID}
        />
        {media.supported ? (
          <DraftAnswerMediaStrip
            attachments={media.attachments}
            disabled={busy}
            onRemove={media.onRemove}
            testIDPrefix={`${testID}-media`}
          />
        ) : null}
        <AnswerComposerFooter
          media={media}
          attachDisabled={attachDisabled}
          onSend={onSend ? submit : undefined}
          onCancel={onCancel}
          ready={ready}
          pending={pending}
          sendLabel={sendLabel}
          testID={testID}
        />
      </View>
    </QuestionAnswerMediaInput>
  );
}

interface ComposerState {
  composer: DraftComposer;
  /** True only in the card that opened the box. */
  autoFocus: boolean;
  text: string;
  resetKey: string;
  canAnswer: boolean;
  pending: boolean;
  onChangeText: (value: string) => void;
  onClose: () => void;
  media: ComposerMediaProps;
}

function OptionAnswer({
  serverId,
  question,
  canAnswer,
  pending,
  onAnswer,
  canDismiss = false,
  dismissing = false,
  onRequestDismiss,
  shorthand,
  testIDPrefix,
}: ControlsProps) {
  const input = question.input;
  const options = useMemo(() => questionOptions(input), [input]);
  const slides = useMemo(() => collectQuestionGallerySlides(question), [question]);
  const httpBase = usePreviewsHttpBase(serverId ?? "");
  const [galleryIndex, setGalleryIndex] = useState<number | null>(null);
  const openOptionMedia = useCallback(
    (optionId: string) => {
      const idx = slides.findIndex((slide) => slide.optionId === optionId);
      setGalleryIndex(idx >= 0 ? idx : 0);
    },
    [slides],
  );
  const closeGallery = useCallback(() => setGalleryIndex(null), []);
  const recommended = useMemo(
    () => new Set(question.recommendedOptionIds ?? []),
    [question.recommendedOptionIds],
  );
  const multi = input?.kind === "multi";
  // Answers with pictures are tiles: a tap selects, and the button under the grid sends.
  const grid = questionUsesMediaGrid(input?.kind, options);
  const mediaSupported = useQuestionAnswerMediaSupported(serverId, question.askedBy);
  const draftKey = questionDraftKey(serverId, question);
  const draft = useQuestionDraft(draftKey, question.recommendedDefault);
  const {
    setSelected,
    setComposer,
    setComposerText,
    attachments,
    addAttachments,
    removeAttachment,
  } = draft;
  const photos = useDraftAnswerPhotos({
    draftKey,
    enabled: mediaSupported,
    disabled: !canAnswer || pending,
    attachments,
    addAttachments,
  });
  // A box for an option the agent has since removed is treated as closed.
  const composer = useMemo<DraftComposer>(() => {
    const open = draft.composer;
    if (open?.kind === "note" && !options.some((option) => option.id === open.optionId))
      return null;
    return open;
  }, [draft.composer, options]);
  const selected = useMemo(() => draft.selected ?? [...recommended], [draft.selected, recommended]);
  const text = draft.composerText;

  const toggleComposer = useCallback(
    (next: Exclude<DraftComposer, null>) =>
      setComposer((current) => {
        if (sameComposer(current, next)) {
          photos.invalidate();
          return null;
        }
        return next;
      }),
    [photos, setComposer],
  );
  const closeComposer = useCallback(() => {
    photos.invalidate();
    setComposer(() => null);
  }, [photos, setComposer]);
  const openNote = useCallback(
    (optionId: string) => toggleComposer({ kind: "note", optionId }),
    [toggleComposer],
  );
  // Typed words and attached photos are never dropped by a tap. Anything in an open box goes with
  // whichever answer is sent: its Send, the answer button itself, another one-tap answer, or
  // Select in the picture view. An answer that needs words opens its box instead, taking any
  // typed words or photos with it.
  const choose = useCallback(
    (id: string) => {
      if (photos.processing) return;
      const option = options.find((item) => item.id === id);
      if (!option) return;
      const { words, attachments: attached } = openBoxContent(
        composer,
        text,
        attachments,
        NOTE_MAX_LENGTH,
      );
      const ownBox = composer?.kind === "note" && composer.optionId === id;
      if (option.needsNote && !(ownBox && (words.trim() || attached.length > 0))) {
        setComposer(() => ({ kind: "note", optionId: id }));
        return;
      }
      onAnswer(composeOptionAnswer(question, [id], words, attached));
    },
    [attachments, composer, onAnswer, options, photos.processing, question, setComposer, text],
  );
  const sendNote = useCallback(() => {
    if (composer?.kind === "note") choose(composer.optionId);
  }, [choose, composer]);
  const toggle = useCallback(
    (id: string) =>
      setSelected((current) => {
        const base = current ?? [...recommended];
        return base.includes(id) ? base.filter((item) => item !== id) : [...base, id];
      }),
    [recommended, setSelected],
  );
  // A picture question with one answer: the tile is a radio button, so tapping it replaces the
  // selection, and an answer that needs words opens its box when it is sent.
  const pick = useCallback((id: string) => setSelected(() => [id]), [setSelected]);
  const picked =
    !multi && grid ? selected.find((id) => options.some((o) => o.id === id)) : undefined;
  const sendPicked = useCallback(() => {
    if (picked) choose(picked);
  }, [choose, picked]);
  const openPickedNote = useCallback(() => {
    if (picked) openNote(picked);
  }, [openNote, picked]);
  const submitMulti = useCallback(() => {
    if (photos.processing) return;
    // Words or photos in any open box, Other included, go with the selection.
    const box = openBoxContent(composer, text, attachments, NOTE_MAX_LENGTH);
    onAnswer(composeOptionAnswer(question, selected, box.words, box.attachments));
  }, [attachments, composer, onAnswer, photos.processing, question, selected, text]);
  const sendOther = useCallback(() => {
    if (photos.processing) return;
    const composed = composeTextAnswer(question, text, attachments);
    if (composed.answer) onAnswer(composed);
  }, [attachments, onAnswer, photos.processing, question, text]);
  const openOther = useCallback(() => toggleComposer({ kind: "other" }), [toggleComposer]);
  const openSelectionNote = useCallback(
    () => toggleComposer({ kind: "selection" }),
    [toggleComposer],
  );

  const disabled = !canAnswer || pending || photos.processing;
  const media = useMemo<ComposerMediaProps>(
    () => ({
      supported: mediaSupported,
      attachments,
      processing: photos.processing,
      onPick: photos.pickPhotos,
      onAdd: photos.addPickedPhotos,
      onPasteNative: photos.pasteNativeImages,
      onRemove: removeAttachment,
      onError: photos.reportError,
    }),
    [
      attachments,
      mediaSupported,
      photos.addPickedPhotos,
      photos.pasteNativeImages,
      photos.pickPhotos,
      photos.processing,
      photos.reportError,
      removeAttachment,
    ],
  );
  const composerState = useMemo<ComposerState>(
    () => ({
      composer,
      autoFocus: draft.composerOpenedHere,
      text,
      resetKey: draft.composerResetKey,
      canAnswer,
      pending,
      onChangeText: setComposerText,
      onClose: closeComposer,
      media,
    }),
    [
      canAnswer,
      closeComposer,
      composer,
      draft.composerOpenedHere,
      draft.composerResetKey,
      media,
      pending,
      setComposerText,
      text,
    ],
  );

  return (
    <View style={styles.stack}>
      {grid ? (
        <MediaOptionGrid
          question={question}
          options={options}
          multi={multi}
          recommended={recommended}
          selected={selected}
          disabled={disabled}
          httpBase={httpBase}
          onToggle={multi ? toggle : pick}
          onOpenMedia={openOptionMedia}
          shorthand={shorthand}
          testIDPrefix={testIDPrefix}
        />
      ) : (
        <OptionList
          question={question}
          options={options}
          recommended={recommended}
          selected={selected}
          disabled={disabled}
          composerState={composerState}
          onChoose={choose}
          onOpenNote={openNote}
          onSendNote={sendNote}
          onToggle={toggle}
          shorthand={shorthand}
          testIDPrefix={testIDPrefix}
        />
      )}
      {galleryIndex !== null && slides.length > 0 ? (
        <QuestionMediaGalleryModal
          question={question}
          slides={slides}
          initialIndex={galleryIndex}
          httpBase={httpBase}
          canAnswer={canAnswer}
          pending={pending}
          selectedOptionIds={selected}
          onSelectOption={choose}
          onToggleMultiOption={toggle}
          onClose={closeGallery}
        />
      ) : null}
      {multi ? (
        <SelectionActions
          question={question}
          optionCount={options.length}
          selected={selected}
          disabled={disabled}
          composerState={composerState}
          onSubmit={submitMulti}
          onOpenNote={openSelectionNote}
          testIDPrefix={testIDPrefix}
        />
      ) : null}
      {grid && !multi ? (
        <PickedAnswerActions
          question={question}
          option={options.find((option) => option.id === picked)}
          disabled={disabled}
          composerState={composerState}
          onSend={sendPicked}
          onOpenNote={openPickedNote}
          onSendNote={sendNote}
          testIDPrefix={testIDPrefix}
        />
      ) : null}
      <OtherAnswerFooter
        question={question}
        disabled={disabled}
        canDismiss={canDismiss}
        dismissing={dismissing}
        onRequestDismiss={onRequestDismiss}
        composerState={composerState}
        onOpenOther={openOther}
        onSendOther={sendOther}
        testIDPrefix={testIDPrefix}
      />
    </View>
  );
}

/** A tick-box question's Send, with the one note that goes with the whole selection beside it. */
function SelectionActions({
  question,
  optionCount,
  selected,
  disabled,
  composerState,
  onSubmit,
  onOpenNote,
  testIDPrefix,
}: {
  question: AgentQuestion;
  optionCount: number;
  selected: readonly string[];
  disabled: boolean;
  composerState: ComposerState;
  onSubmit: () => void;
  onOpenNote: () => void;
  testIDPrefix: string;
}) {
  const range = multiRange(question.input, optionCount);
  const fits = selected.length >= range.min && selected.length <= range.max;
  const open = composerState.composer?.kind === "selection";
  return (
    <>
      <View style={styles.actions}>
        <Button
          variant="default"
          size="md"
          disabled={disabled || !fits}
          loading={composerState.pending}
          onPress={onSubmit}
          testID={`${testIDPrefix}-submit-${question.id}`}
        >
          Send selection
        </Button>
        <NoteButton
          label="your selection"
          open={open}
          disabled={!composerState.canAnswer}
          supportsMedia={composerState.media.supported}
          onPress={onOpenNote}
          testID={`${testIDPrefix}-add-note-${question.id}`}
        />
        {fits ? null : <Text style={styles.description}>{rangeHint(range)}</Text>}
      </View>
      {open ? (
        <AnswerComposer
          label="Note on your selection"
          placeholder="Sent with your selection"
          value={composerState.text}
          resetKey={composerState.resetKey}
          required={false}
          autoFocus={composerState.autoFocus}
          canAnswer={composerState.canAnswer}
          pending={composerState.pending}
          onChangeText={composerState.onChangeText}
          media={composerState.media}
          testID={`${testIDPrefix}-note-${question.id}`}
        />
      ) : null}
    </>
  );
}

/** A picture question's Send for the one tile picked, with that answer's note beside it. */
function PickedAnswerActions({
  question,
  option,
  disabled,
  composerState,
  onSend,
  onOpenNote,
  onSendNote,
  testIDPrefix,
}: {
  question: AgentQuestion;
  option: QuestionOption | undefined;
  disabled: boolean;
  composerState: ComposerState;
  onSend: () => void;
  onOpenNote: () => void;
  onSendNote: () => void;
  testIDPrefix: string;
}) {
  const { composer } = composerState;
  const noteOpen = Boolean(option) && composer?.kind === "note" && composer.optionId === option?.id;
  return (
    <>
      <View style={styles.actions}>
        <Button
          variant="default"
          size="md"
          // One filled button per card: an open box's Send takes over.
          disabled={disabled || !option || composer !== null}
          loading={composerState.pending}
          onPress={onSend}
          testID={`${testIDPrefix}-submit-${question.id}`}
        >
          Send answer
        </Button>
        {option && !option.needsNote ? (
          <NoteButton
            label={answerName(option)}
            open={noteOpen}
            disabled={!composerState.canAnswer}
            supportsMedia={composerState.media.supported}
            onPress={onOpenNote}
            testID={`${testIDPrefix}-add-note-${question.id}`}
          />
        ) : null}
        {option ? null : <Text style={styles.description}>Choose one.</Text>}
      </View>
      {option ? (
        <OptionNoteBox
          question={question}
          option={option}
          composerState={composerState}
          onSendNote={onSendNote}
          testIDPrefix={testIDPrefix}
        />
      ) : null}
    </>
  );
}

/** Other answer opens its own box in place; the delete control sits at the far end. */
function OtherAnswerFooter({
  question,
  disabled,
  canDismiss,
  dismissing,
  onRequestDismiss,
  composerState,
  onOpenOther,
  onSendOther,
  testIDPrefix,
}: {
  question: AgentQuestion;
  disabled: boolean;
  canDismiss: boolean;
  dismissing: boolean;
  onRequestDismiss?: () => void;
  composerState: ComposerState;
  onOpenOther: () => void;
  onSendOther: () => void;
  testIDPrefix: string;
}) {
  const otherOpen = composerState.composer?.kind === "other";
  const otherState = useMemo(
    () => ({ disabled: !composerState.canAnswer, expanded: otherOpen }),
    [composerState.canAnswer, otherOpen],
  );
  return (
    <>
      <View style={styles.footerActions}>
        {questionAllowsOther(question.input) ? (
          <Button
            variant="ghost"
            size="md"
            onPress={onOpenOther}
            disabled={!composerState.canAnswer}
            accessibilityState={otherState}
            testID={`${testIDPrefix}-other-${question.id}`}
          >
            Other answer
          </Button>
        ) : null}
        {onRequestDismiss ? (
          <DeleteQuestionButton
            questionId={question.id}
            disabled={!canDismiss || disabled || dismissing}
            onPress={onRequestDismiss}
            testIDPrefix={testIDPrefix}
          />
        ) : null}
      </View>
      {composerState.composer?.kind === "other" ? (
        <AnswerComposer
          label={`Other answer: ${question.question}`}
          placeholder="Your own answer"
          value={composerState.text}
          resetKey={composerState.resetKey}
          required
          maxLength={ANSWER_MAX_LENGTH}
          autoFocus={composerState.autoFocus}
          canAnswer={composerState.canAnswer}
          pending={composerState.pending}
          onChangeText={composerState.onChangeText}
          onSend={onSendOther}
          onCancel={composerState.onClose}
          media={composerState.media}
          testID={`${testIDPrefix}-other-answer-${question.id}`}
        />
      ) : null}
    </>
  );
}

/** One answer button with its note button, and its box when open. */
function OptionWithNote({
  question,
  option,
  recommended,
  disabled,
  composerState,
  onChoose,
  onOpenNote,
  testIDPrefix,
}: {
  question: AgentQuestion;
  option: QuestionOption;
  recommended: boolean;
  disabled: boolean;
  composerState: ComposerState;
  onChoose: (id: string) => void;
  onOpenNote: (id: string) => void;
  testIDPrefix: string;
}) {
  const { composer } = composerState;
  const open = composer?.kind === "note" && composer.optionId === option.id;
  const anyOpen = composer !== null;
  const openNote = useCallback(() => onOpenNote(option.id), [onOpenNote, option.id]);
  return (
    <View style={styles.optionWithNote}>
      <OptionButton
        option={option}
        // One filled button per card: an open box's Send takes over from the recommendation.
        recommended={recommended}
        filled={recommended && !anyOpen}
        chosen={open}
        disabled={disabled}
        onChoose={onChoose}
        testID={`${testIDPrefix}-option-${question.id}-${option.id}`}
      />
      {option.needsNote ? null : (
        <NoteButton
          label={answerName(option)}
          open={open}
          disabled={!composerState.canAnswer}
          supportsMedia={composerState.media.supported}
          onPress={openNote}
          testID={`${testIDPrefix}-add-note-${question.id}-${option.id}`}
        />
      )}
    </View>
  );
}

function OptionNoteBox({
  question,
  option,
  composerState,
  onSendNote,
  testIDPrefix,
}: {
  question: AgentQuestion;
  option: QuestionOption;
  composerState: ComposerState;
  onSendNote: () => void;
  testIDPrefix: string;
}) {
  const { composer } = composerState;
  if (composer?.kind !== "note" || composer.optionId !== option.id) return null;
  return (
    <AnswerComposer
      label={`Note for ${answerName(option)}`}
      placeholder={
        option.needsNote ? `Say what ${answerName(option)} means here` : "Optional words"
      }
      sendLabel={`Send ${answerName(option)}`}
      value={composerState.text}
      resetKey={composerState.resetKey}
      required={option.needsNote === true}
      autoFocus={composerState.autoFocus}
      canAnswer={composerState.canAnswer}
      pending={composerState.pending}
      onChangeText={composerState.onChangeText}
      onSend={onSendNote}
      onCancel={composerState.onClose}
      media={composerState.media}
      testID={`${testIDPrefix}-note-${question.id}-${option.id}`}
    />
  );
}

function OptionList({
  question,
  options,
  recommended,
  selected,
  disabled,
  composerState,
  onChoose,
  onOpenNote,
  onSendNote,
  onToggle,
  shorthand,
  testIDPrefix,
}: {
  question: AgentQuestion;
  options: QuestionOption[];
  recommended: ReadonlySet<string>;
  selected: readonly string[];
  disabled: boolean;
  composerState: ComposerState;
  onChoose: (id: string) => void;
  onOpenNote: (id: string) => void;
  onSendNote: () => void;
  onToggle: (id: string) => void;
  shorthand?: ForgeShorthand | null;
  testIDPrefix: string;
}) {
  const kind = question.input?.kind;
  const onSidebarSurface = useIsOnSidebarSurface();
  const optionHoverStyle = onSidebarSurface
    ? styles.optionRowSidebarHoverable
    : styles.optionRowRaisedHoverable;
  if (kind === "confirm")
    return (
      <View style={styles.stack}>
        <View style={styles.actions}>
          {options.map((option) => (
            <OptionWithNote
              key={option.id}
              question={question}
              option={option}
              recommended={recommended.has(option.id)}
              disabled={disabled}
              composerState={composerState}
              onChoose={onChoose}
              onOpenNote={onOpenNote}
              testIDPrefix={testIDPrefix}
            />
          ))}
        </View>
        {options.map((option) => (
          <OptionNoteBox
            key={option.id}
            question={question}
            option={option}
            composerState={composerState}
            onSendNote={onSendNote}
            testIDPrefix={testIDPrefix}
          />
        ))}
      </View>
    );
  if (kind === "choice")
    return (
      <View style={styles.optionList}>
        {options.map((option) => (
          <View
            key={option.id}
            style={[styles.choice, optionHoverStyle]}
            testID={`${testIDPrefix}-choice-row-${question.id}-${option.id}`}
          >
            <View style={styles.optionRow}>
              <OptionWithNote
                question={question}
                option={option}
                recommended={recommended.has(option.id)}
                disabled={disabled}
                composerState={composerState}
                onChoose={onChoose}
                onOpenNote={onOpenNote}
                testIDPrefix={testIDPrefix}
              />
            </View>
            {option.description ? (
              <LinkedText
                selectable={isNative || undefined}
                style={styles.description}
                shorthand={shorthand}
              >
                {option.description}
              </LinkedText>
            ) : null}
            <OptionNoteBox
              question={question}
              option={option}
              composerState={composerState}
              onSendNote={onSendNote}
              testIDPrefix={testIDPrefix}
            />
          </View>
        ))}
      </View>
    );
  return (
    <View style={styles.optionList}>
      {options.map((option) => (
        <View
          key={option.id}
          style={[styles.multiOptionRow, optionHoverStyle]}
          testID={`${testIDPrefix}-multi-row-${question.id}-${option.id}`}
        >
          <View style={styles.optionCheckWrap}>
            <CheckRow
              option={option}
              checked={selected.includes(option.id)}
              recommended={recommended.has(option.id)}
              disabled={disabled}
              onToggle={onToggle}
              testID={`${testIDPrefix}-option-${question.id}-${option.id}`}
            />
            {option.description ? (
              <LinkedText
                selectable={isNative || undefined}
                style={[styles.description, styles.checkDescription]}
                shorthand={shorthand}
              >
                {option.description}
              </LinkedText>
            ) : null}
          </View>
        </View>
      ))}
    </View>
  );
}

function OptionButton({
  option,
  recommended,
  filled,
  chosen,
  disabled,
  onChoose,
  testID,
}: {
  option: QuestionOption;
  recommended: boolean;
  filled: boolean;
  chosen: boolean;
  disabled: boolean;
  onChoose: (id: string) => void;
  testID: string;
}) {
  const press = useCallback(() => onChoose(option.id), [onChoose, option.id]);
  const label = optionButtonLabel(option);
  const accessibilityState = useMemo(
    () => ({ disabled, ...(option.needsNote ? { expanded: chosen } : {}) }),
    [chosen, disabled, option.needsNote],
  );
  return (
    <Button
      variant={filled ? "default" : "secondary"}
      size="md"
      leftIcon={recommended ? Sparkles : undefined}
      disabled={disabled}
      onPress={press}
      // Long labels wrap instead of pushing the note button off the card.
      style={styles.optionButton}
      accessibilityLabel={recommended ? `${label}, recommended` : label}
      accessibilityState={accessibilityState}
      testID={testID}
    >
      {label}
    </Button>
  );
}

function CheckRow({
  option,
  checked,
  recommended,
  disabled,
  onToggle,
  testID,
}: {
  option: QuestionOption;
  checked: boolean;
  recommended: boolean;
  disabled: boolean;
  onToggle: (id: string) => void;
  testID: string;
}) {
  const press = useCallback(() => onToggle(option.id), [onToggle, option.id]);
  const accessibilityState = useMemo(() => ({ checked, disabled }), [checked, disabled]);
  const Icon = checked ? CheckSquare : Square;
  return (
    <PressHighlight
      accessibilityRole="checkbox"
      accessibilityLabel={recommended ? `${option.label}, recommended` : option.label}
      accessibilityState={accessibilityState}
      aria-checked={checked}
      disabled={disabled}
      onPress={press}
      style={styles.checkRow}
      testID={testID}
    >
      <Icon size={18} color={styles.label.color} />
      <View style={styles.checkText}>
        <Text style={styles.label}>
          {option.label}
          {recommended ? <Text style={styles.recommendedTag}> · Recommended</Text> : null}
        </Text>
      </View>
    </PressHighlight>
  );
}

function multiRange(input: AgentQuestion["input"], total: number): { min: number; max: number } {
  if (input?.kind !== "multi") return { min: 0, max: total };
  return { min: input.min ?? 0, max: Math.min(input.max ?? total, total) };
}

function rangeHint({ min, max }: { min: number; max: number }): string {
  if (min === max) return `Choose ${min}.`;
  return `Choose ${min} to ${max}.`;
}

const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing[2], width: "100%" },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  footerActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
    width: "100%",
  },
  deleteButton: {
    marginLeft: "auto",
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    ...(isWeb ? { userSelect: "none" as const } : {}),
    _web: { color: theme.colors.foregroundMuted },
  },
  deleteButtonDesktop: { width: 32, height: 32 },
  deleteButtonTouch: { width: 44, height: 44 },
  deleteButtonHoverable: hoverStyle({
    backgroundColor: theme.colors.interactionHighlight,
    color: theme.colors.statusDanger,
  }),
  deleteButtonSidebarHoverable: hoverStyle({
    backgroundColor: theme.colors.surfaceSidebarHover,
    color: theme.colors.statusDanger,
  }),
  deleteButtonDisabled: { opacity: 0.45 },
  attachPhotoButton: {
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    ...(isWeb ? { userSelect: "none" as const } : {}),
    _web: { color: theme.colors.foregroundMuted },
  },
  attachPhotoButtonDesktop: { width: 32, height: 32 },
  attachPhotoButtonTouch: { width: 44, height: 44 },
  attachPhotoButtonHoverable: hoverStyle({
    backgroundColor: theme.colors.interactionHighlight,
    color: theme.colors.foreground,
  }),
  attachPhotoButtonSidebarHoverable: hoverStyle({
    backgroundColor: theme.colors.surfaceSidebarHover,
    color: theme.colors.foreground,
  }),
  optionList: { gap: theme.spacing[0.5] },
  // Non-clickable hover container that visually groups each option button, its preview thumbnail,
  // and its description as one clear row without making empty space a click target.
  choice: {
    gap: theme.spacing[1.5],
    marginHorizontal: -theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  optionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    width: "100%",
  },
  multiOptionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    marginHorizontal: -theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  optionRowSidebarHoverable: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  optionRowRaisedHoverable: hoverStyle({ backgroundColor: theme.colors.interactionHighlight }),
  optionWithNote: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
    minWidth: 0,
    // Room between a one-tap answer and its note button, so a near miss does not send.
    gap: theme.spacing[3],
  },
  optionButton: { flexShrink: 1 },
  composer: { gap: theme.spacing[2], width: "100%" },
  composerActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  composerLeading: {
    marginRight: "auto",
  },
  composerAttachOnly: {
    flexDirection: "row",
    alignItems: "center",
  },
  optionCheckWrap: { flex: 1, minWidth: 0, gap: theme.spacing[0.5] },
  checkRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
    ...(isWeb ? { userSelect: "none" as const } : {}),
  },
  checkDescription: { paddingLeft: 18 + theme.spacing[2] },
  checkText: { flex: 1, minWidth: 0, gap: theme.spacing[0.5] },
  label: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  recommendedTag: { color: theme.colors.foregroundMuted },
  description: {
    // Reading text keeps a comfortable line in a wide view; controls use the full width.
    maxWidth: 760,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
}));
