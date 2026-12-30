import type { NativeSessionRefusal } from "@getpaseo/protocol/messages";
import { NativeSessionRefusalSchema } from "@getpaseo/protocol/validation/client";
import { i18n } from "@/i18n/i18next";
import { generateMessageId } from "@/types/stream";
import { isConnectionError, toErrorMessage } from "@/utils/error-messages";

export type AgentInputSubmitResult = "noop" | "queued" | "submitted" | "failed";

export interface AgentInputSubmitActionInput<TAttachment> {
  message: string;
  /** Raw editor text to restore after a failed send, including an owner-command escape. */
  draftText?: string;
  attachments: TAttachment[];
  hasExternalContent?: boolean;
  allowEmptySubmit?: boolean;
  submitBehavior?: "clear" | "preserve-and-lock";
  forceSend?: boolean;
  isAgentRunning: boolean;
  canSubmit: boolean;
  queueMessage: (input: { message: string; attachments: TAttachment[] }) => void | Promise<void>;
  queueHeldMessage?: (input: { message: string; attachments: TAttachment[] }) => Promise<void>;
  /** When true, plain-text messages with queueOfflineMessage skip live RPC and queue directly. */
  isHostOffline?: boolean;
  /** Persists a plain-text message in the offline outbox when the host connection is down. */
  queueOfflineMessage?: (input: {
    message: string;
    clientMessageId: string;
    directSendAttempted: boolean;
  }) => void | Promise<void>;
  submitMessage: (input: {
    message: string;
    attachments: TAttachment[];
    clientMessageId?: string;
  }) => Promise<void | "deferred">;
  clearDraft: (lifecycle: "sent" | "abandoned") => void;
  setUserInput: (text: string) => void;
  setAttachments: (attachments: TAttachment[]) => void;
  /** Reads what the user typed while the submit was in flight, so a failure keeps it. */
  getUserInput?: () => string;
  getAttachments?: () => TAttachment[];
  /** A host rejection, with the refusal behind it when the host named one. */
  setSendError: (message: string | null, refusal?: NativeSessionRefusal) => void;
  /** Reports a send that failed because the connection dropped; it leaves no inline error. */
  reportConnectionError: (error: unknown) => void;
  setIsProcessing: (isProcessing: boolean) => void;
  onSubmitError?: (error: unknown) => void;
  failedToSendMessage?: string;
}

export async function submitAgentInput<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
): Promise<AgentInputSubmitResult> {
  const trimmedMessage = input.message.trim();
  const attachments = input.attachments;
  const shouldClearOnSubmit = input.submitBehavior !== "preserve-and-lock";

  if (
    !trimmedMessage &&
    attachments.length === 0 &&
    !input.hasExternalContent &&
    !input.allowEmptySubmit
  ) {
    return "noop";
  }

  if (!input.canSubmit) {
    return "noop";
  }

  if (input.isAgentRunning && !input.forceSend) {
    return queueAgentInput(input, trimmedMessage);
  }

  // Clear immediately so the submitted timeline row and composer state stay in sync.
  if (shouldClearOnSubmit) {
    input.setUserInput("");
    input.setAttachments([]);
  }
  input.setSendError(null);
  input.setIsProcessing(true);

  try {
    const result = await sendOrQueueHeldMessage(input, trimmedMessage);
    if (result === "submitted") input.clearDraft("sent");
    input.setIsProcessing(false);
    return result;
  } catch (error) {
    input.onSubmitError?.(error);
    if (shouldClearOnSubmit) {
      restoreFailedDraft(input, trimmedMessage);
    }
    reportSendFailure(input, error);
    input.setIsProcessing(false);
    return "failed";
  }
}

function restoreFailedDraft<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
  trimmedMessage: string,
): void {
  // The composer was cleared on submit. Put the failed text above any newer draft.
  const draft = input.getUserInput?.() ?? "";
  const failedDraft = input.draftText?.trim() ? input.draftText : trimmedMessage;
  input.setUserInput(
    draft.trim() && failedDraft ? `${failedDraft}\n\n${draft}` : failedDraft || draft,
  );
  input.setAttachments([...input.attachments, ...(input.getAttachments?.() ?? [])]);
}

function isDroppedConnectionFailure(error: unknown): boolean {
  return isConnectionError(error) || (error instanceof Error && isConnectionError(error.cause));
}

function resolveOfflineQueueHandler<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
  message: string,
): ((clientMessageId: string, directSendAttempted: boolean) => void | Promise<void>) | null {
  const queueOfflineMessage = input.queueOfflineMessage;
  if (!queueOfflineMessage || input.attachments.length > 0 || message.length === 0) return null;
  return (clientMessageId, directSendAttempted) =>
    queueOfflineMessage({ message, clientMessageId, directSendAttempted });
}

async function sendOrQueueHeldMessage<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
  message: string,
): Promise<"submitted" | "queued" | "noop"> {
  const queueOffline = resolveOfflineQueueHandler(input, message);
  const clientMessageId = queueOffline ? generateMessageId() : undefined;
  const payload = clientMessageId
    ? { message, attachments: input.attachments, clientMessageId }
    : { message, attachments: input.attachments };
  if (input.isHostOffline && queueOffline && clientMessageId) {
    await queueOffline(clientMessageId, false);
    return "queued";
  }
  try {
    if ((await input.submitMessage(payload)) === "deferred") return "noop";
    return "submitted";
  } catch (error) {
    if (isDroppedConnectionFailure(error) && queueOffline && clientMessageId) {
      await queueOffline(clientMessageId, true);
      return "queued";
    }
    if (!input.queueHeldMessage || !(error instanceof Error)) throw error;
    const held =
      "code" in error ? error.code === "restart_hold" : isRestartHoldRefusal(error.message);
    if (!held) throw error;
    await input.queueHeldMessage(payload);
    return "queued";
  }
}

async function queueAgentInput<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
  message: string,
): Promise<AgentInputSubmitResult> {
  input.setSendError(null);
  input.setIsProcessing(true);
  try {
    await input.queueMessage({ message, attachments: input.attachments });
    if (input.submitBehavior !== "preserve-and-lock") {
      input.setUserInput("");
      input.setAttachments([]);
    }
    return "queued";
  } catch (error) {
    input.onSubmitError?.(error);
    reportSendFailure(input, error);
    return "failed";
  } finally {
    input.setIsProcessing(false);
  }
}

// A dropped connection is transient, so it becomes a toast while the restored draft waits for
// a retry. The send action wraps an ambiguous drop in its own message with the transport error
// as the cause. Host rejections stay inline until the user edits the draft or reconnects.
function reportSendFailure<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
  error: unknown,
): void {
  const isDroppedConnection =
    isConnectionError(error) || (error instanceof Error && isConnectionError(error.cause));
  if (isDroppedConnection) {
    input.reportConnectionError(error);
    return;
  }
  const message =
    error instanceof Error
      ? toErrorMessage(error)
      : (input.failedToSendMessage ?? i18n.t("composer.errors.failedToSend"));
  const refusal = readSendRefusal(error);
  if (refusal) input.setSendError(message, refusal);
  else input.setSendError(message);
}

/** The structured refusal a host attached to a rejected send, if any. */
export function readSendRefusal(error: unknown): NativeSessionRefusal | undefined {
  if (!error || typeof error !== "object" || !("refusal" in error)) return undefined;
  const parsed = NativeSessionRefusalSchema.safeParse(error.refusal);
  return parsed.success ? parsed.data : undefined;
}

/** Older daemons report a restart hold using only its message. */
export function isRestartHoldRefusal(message: string): boolean {
  return message.startsWith("A restart is waiting for current turns to finish.");
}

/**
 * What the composer tells the owner about a send (#720), so the three outcomes never look alike:
 * queued (accepted; it is sent when the running turn finishes), held (not sent; a tracked restart
 * hold refused it and the draft is kept) and failed (not sent, with its own reason).
 */
export type SendNotice = "queued" | "held" | "failed" | null;

export function sendNotice(input: {
  result: AgentInputSubmitResult | null;
  error: string | null;
  /** A tracked restart or update hold is active for this thread's daemon. */
  holdActive: boolean;
}): SendNotice {
  if (input.error) {
    return input.holdActive && isRestartHoldRefusal(input.error) ? "held" : "failed";
  }
  return input.result === "queued" ? "queued" : null;
}

/** How long the queued confirmation stays under the composer. */
export const QUEUED_NOTICE_MS = 6_000;

/**
 * Milliseconds the queued confirmation still has to show, measured from the queueing itself, so
 * a remount can never revive an expired or older confirmation. Zero means do not show it.
 */
export function queuedNoticeRemainingMs(queuedAt: number | null, now: number): number {
  if (queuedAt === null) return 0;
  // Never longer than the display time, whatever clock the caller read it against.
  return Math.min(QUEUED_NOTICE_MS, Math.max(0, queuedAt + QUEUED_NOTICE_MS - now));
}
