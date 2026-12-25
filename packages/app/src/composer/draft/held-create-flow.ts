import { useCallback, useEffect, useRef } from "react";
import type { ComposerAttachment } from "@/attachments/types";
import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import { userAttachmentsOnly } from "@/attachments/workspace-attachment-utils";
import { splitComposerAttachmentsForSubmit } from "@/composer/attachments/submit";
import type { MessagePayload } from "@/composer/types";
import { useDraftAgentCreateFlow } from "./create-flow";
import { useSubmitWhenReady } from "./submit-when-ready";

type DraftMessage = Pick<MessagePayload, "text" | "goal" | "cwd"> & {
  attachments: ComposerAttachment[];
};

type CreateFlowOptions<TDraftAgent, TCreateResult> = Omit<
  Parameters<typeof useDraftAgentCreateFlow<TDraftAgent, TCreateResult>>[0],
  "formInputsKey"
>;

/**
 * The draft create flow, holding a message sent before the models load. The environment and folder
 * can change while it is held, so it starts in the folder selected when it is released.
 */
export function useHeldDraftCreateFlow<TDraftAgent, TCreateResult>({
  mustWait,
  ready,
  selectionKey,
  workingDir,
  attachmentCount,
  ...createOptions
}: CreateFlowOptions<TDraftAgent, TCreateResult> & {
  mustWait: boolean;
  ready: boolean;
  /** Identifies the environment, folder, account, model and profile a message would start with. */
  selectionKey: string;
  workingDir: string;
  attachmentCount: number;
}) {
  const createRef = useRef<((message: DraftMessage) => Promise<void>) | null>(null);
  const submit = useCallback(
    async (message: DraftMessage) => createRef.current?.({ ...message, cwd: workingDir }),
    [workingDir],
  );
  const { submitWhenReady, held } = useSubmitWhenReady({ mustWait, ready, selectionKey, submit });
  // The composer empties its attachments on Send and puts them back on a refusal. Counting the held
  // ones keeps the reason on screen, since a validation error clears when the form inputs change.
  const formAttachments = held ? userAttachmentsOnly(held.attachments).length : attachmentCount;
  const flow = useDraftAgentCreateFlow<TDraftAgent, TCreateResult>({
    ...createOptions,
    formInputsKey: `${selectionKey}|${formAttachments}`,
  });
  const { handleCreateFromInput } = flow;
  useEffect(() => {
    createRef.current = handleCreateFromInput;
  }, [handleCreateFromInput]);
  // Send empties the draft, which starts a cleanup of images no draft refers to. Keep this
  // message's images until it has started, or the composer has put them back in the draft.
  const submitKeepingImages = useCallback(
    async (message: DraftMessage) => {
      const { images } = splitComposerAttachmentsForSubmit(message.attachments);
      const releases = images.map(({ id }) => retainAttachmentForGarbageCollection(id));
      try {
        await submitWhenReady(message);
      } finally {
        setTimeout(() => releases.forEach((release) => release()), 0);
      }
    },
    [submitWhenReady],
  );
  return { ...flow, submitWhenReady: submitKeepingImages, isWaiting: held !== null };
}
