import type { QueueAcceptedMessage } from "@getpaseo/protocol/message-queue";
import type { AgentStreamEvent, AgentProvider } from "../agent/agent-sdk-types.js";

type AcceptedSubmission = QueueAcceptedMessage & {
  restoreMissing?: boolean;
  clientMessageId?: string;
  takenInTurn?: boolean;
};

type UserMessageTimelineEvent = AgentStreamEvent & {
  type: "timeline";
  item: {
    type: "user_message";
    text: string;
    messageId?: string;
    clientMessageId?: string;
  };
};

function isUserMessageEvent(event: AgentStreamEvent): event is UserMessageTimelineEvent {
  return event.type === "timeline" && event.item.type === "user_message";
}

/**
 * True when a replayed user_message carries no provider-durable identity (for example ACP
 * `session/load` replays plain `user_message_chunk` text with synthetic chunk IDs and no
 * `turnId`, `clientMessageId`, or `timestamp`).
 */
function isUnidentifiedReplayUserMessage(
  event: AgentStreamEvent,
): event is UserMessageTimelineEvent {
  if (!isUserMessageEvent(event)) return false;
  if (event.turnId || event.item.clientMessageId) return false;
  if (!event.item.messageId) return true;
  return event.item.messageId.startsWith("user_message_chunk:") && !event.timestamp;
}

function normalizePromptText(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function hasUntimestampedReplayTail(events: readonly AgentStreamEvent[]): boolean {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const entry = events[index];
    if (entry.type !== "timeline") continue;
    return !entry.timestamp;
  }
  return false;
}

function findByIdentity(
  events: readonly AgentStreamEvent[],
  submission: AcceptedSubmission,
  claimed: ReadonlySet<number>,
): number {
  const expectedClientId = submission.clientMessageId ?? submission.item.id;
  const direct = events.findIndex(
    (event, index) =>
      !claimed.has(index) &&
      isUserMessageEvent(event) &&
      (event.item.clientMessageId === expectedClientId ||
        event.item.messageId === expectedClientId ||
        (!!submission.providerMessageId && event.item.messageId === submission.providerMessageId)),
  );
  if (direct >= 0) return direct;
  // A message the agent took mid-turn shares its turn with the prompt that started it, so a
  // lone prompt in that turn is never its echo.
  if (!submission.turnId || submission.takenInTurn) return -1;
  const candidates = events.flatMap((event, position) =>
    !claimed.has(position) && isUserMessageEvent(event) && event.turnId === submission.turnId
      ? [position]
      : [],
  );
  return candidates.length === 1 ? candidates[0] : -1;
}

function findByUnidentifiedReplayText(
  events: readonly AgentStreamEvent[],
  submission: AcceptedSubmission,
  claimed: ReadonlySet<number>,
  minIndex: number,
): number {
  const expectedText = normalizePromptText(submission.item.text);
  if (!expectedText) return -1;
  for (let index = minIndex; index < events.length; index += 1) {
    if (claimed.has(index)) continue;
    const event = events[index];
    if (!isUnidentifiedReplayUserMessage(event)) continue;
    if (normalizePromptText(event.item.text) === expectedText) return index;
  }
  return -1;
}

function buildMergedEvent(
  submission: AcceptedSubmission,
  existing: AgentStreamEvent | null,
  provider: AgentProvider,
): AgentStreamEvent {
  const nativeMessageId =
    existing && isUserMessageEvent(existing)
      ? existing.item.messageId
      : submission.providerMessageId;
  return {
    type: "timeline",
    provider,
    timestamp:
      existing?.type === "timeline"
        ? (existing.timestamp ?? submission.acceptedAt)
        : submission.acceptedAt,
    ...(submission.turnId ? { turnId: submission.turnId } : {}),
    item: {
      type: "user_message",
      text: submission.item.text,
      clientMessageId: submission.item.id,
      messageId: nativeMessageId ?? submission.item.id,
      queue: {
        attachments: submission.item.attachments,
        ...(submission.item.context ? { context: submission.item.context } : {}),
      },
    },
  };
}

/** Provider history owns ordering. Identity or an unambiguous turn joins a captured prompt
 * to its echo; for ID-less untimestamped replays (such as ACP `session/load`), unmatched
 * submissions reconcile chronologically in place by text and are never appended past an
 * untimestamped replay tail. */
export function mergeQueueHistory(
  history: AgentStreamEvent[],
  accepted: AcceptedSubmission[],
  provider: AgentProvider,
): AgentStreamEvent[] {
  const events = [...history];
  const untimestampedTail = hasUntimestampedReplayTail(history);
  const claimed = new Set<number>();
  const matchedAt = new Map<number, number>();

  // Pass 1: exact identity or unambiguous turn match.
  for (let sIdx = 0; sIdx < accepted.length; sIdx += 1) {
    const submission = accepted[sIdx];
    const index = findByIdentity(events, submission, claimed);
    if (index < 0) continue;
    claimed.add(index);
    matchedAt.set(sIdx, index);
    events[index] = buildMergedEvent(submission, events[index], provider);
  }

  // Pass 2: chronological in-place match against ID-less/synthetic-chunk replayed user messages.
  let minEventIndex = 0;
  for (let sIdx = 0; sIdx < accepted.length; sIdx += 1) {
    const existingMatch = matchedAt.get(sIdx);
    if (existingMatch !== undefined) {
      minEventIndex = Math.max(minEventIndex, existingMatch + 1);
      continue;
    }
    const submission = accepted[sIdx];
    const index = findByUnidentifiedReplayText(events, submission, claimed, minEventIndex);
    if (index < 0) continue;
    claimed.add(index);
    matchedAt.set(sIdx, index);
    minEventIndex = index + 1;
    events[index] = buildMergedEvent(submission, events[index], provider);
  }

  // A provider may replay only undated output, with no prompt echoes at all.
  // Keep the accepted prompts in receipt order before that output. Never infer
  // missing prompts from a partially replayed conversation with user rows.
  const outputOnly =
    untimestampedTail &&
    !history.some(
      (entry) =>
        entry.type === "timeline" && (entry.timestamp || entry.item.type === "user_message"),
    );
  let beforeOutput = 0;
  // Pass 3: restore genuinely missing submissions without appending past untimestamped tails.
  for (let sIdx = 0; sIdx < accepted.length; sIdx += 1) {
    if (matchedAt.has(sIdx)) continue;
    const submission = accepted[sIdx];
    // Rewind intent is persisted before calling the provider. If its response
    // is lost, native history decides whether the prompt still exists.
    if (submission.restoreMissing === false) continue;
    const event = buildMergedEvent(submission, null, provider);
    const after = events.findIndex(
      (entry) =>
        entry.type === "timeline" && entry.timestamp && entry.timestamp > submission.acceptedAt,
    );
    if (after >= 0) {
      events.splice(after, 0, event);
    } else if (outputOnly) {
      events.splice(beforeOutput++, 0, event);
    } else if (!untimestampedTail) {
      events.push(event);
    }
  }

  return events;
}
