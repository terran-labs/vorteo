import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AgentStreamEvent } from "../agent/agent-sdk-types.js";
import { classifyQueueAcceptance } from "./evidence.js";
import {
  QueueAcceptedMessageSchema,
  QueueIdSchema as IdSchema,
  QueueSnapshotSchema as SnapshotSchema,
  QueueOperationSchema as OperationSchema,
  QUEUE_EDIT_HOLD_EXPIRED_CODE,
  QUEUE_PICKUP_RECEIPT_LIMIT,
  type QueueEditHoldOperation,
  type QueueOperation,
  type QueueSnapshot,
  type QueueItem,
  type QueueAttachment,
} from "@getpaseo/protocol/message-queue";

const RestartContinuationSchema = z.object({
  requestId: IdSchema,
  owner: z.string().uuid(),
  phase: z.enum(["held", "ready", "cancelled"]),
  abandoned: z.boolean().optional(),
});

const RecordSchema = z.object({
  restartContinuation: RestartContinuationSchema.optional(),
  /** The waiting switch in the snapshot came from an agent, not the owner. */
  switchAskedByAgent: z.boolean().optional(),
  snapshot: SnapshotSchema,
  messageIds: z.array(IdSchema),
  receipts: z.array(
    z.object({ operationId: IdSchema, fingerprint: z.string(), revision: z.number() }),
  ),
  accepted: z.array(
    z.object({ messageId: IdSchema, attemptId: IdSchema, turnId: z.string().nullable() }),
  ),
  submissions: z.array(
    QueueAcceptedMessageSchema.extend({
      restoreMissing: z.boolean().optional(),
      clientMessageId: z.string().optional(),
      /** Taken by the agent mid-turn: the provider holds no echo of it to join. */
      takenInTurn: z.boolean().optional(),
    }),
  ),
  providerMessageIds: z.array(z.object({ messageId: IdSchema, providerMessageId: z.string() })),
  dispatchClientMessageIds: z
    .array(
      z.object({
        messageId: IdSchema,
        clientMessageId: z.string(),
        retryCount: z.number().int().nonnegative(),
      }),
    )
    .optional(),
  /** Messages deleted before any delivery whose sender still has to be told. */
  removed: z.array(z.object({ messageId: IdSchema, removedAt: z.string() })).optional(),
  /**
   * Messages whose failed or unconfirmed attempt the owner retried or discarded. Such a message
   * may have reached its thread, so its later absence is never read as "deleted before delivery".
   */
  resolved: z.array(IdSchema).optional(),
});
const OutcomeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("accepted"), turnId: z.string().nullable() }),
  z.object({ status: z.literal("failed"), reason: z.string().max(4000) }),
  z.object({ status: z.literal("uncertain"), reason: z.string().max(4000) }),
]);
export type QueueSettlementOutcome = z.infer<typeof OutcomeSchema>;
interface Settlement {
  agentId: string;
  messageId: string;
  attemptId: string;
  outcome: QueueSettlementOutcome;
}
type QueueRecord = z.infer<typeof RecordSchema>;
type RestartContinuation = z.infer<typeof RestartContinuationSchema>;

export type QueueMessageState =
  | { kind: "pending"; item: QueueItem }
  | { kind: "accepted" }
  | { kind: "absent" };

export class QueueStoreError extends Error {
  constructor(
    readonly code:
      | "operation_conflict"
      | "message_conflict"
      | "revision_conflict"
      | "missing"
      | "delivery_conflict"
      | typeof QUEUE_EDIT_HOLD_EXPIRED_CODE
      | "full",
    message: string,
  ) {
    super(message);
    this.name = "QueueStoreError";
  }
}

interface RestartContinuationRelease {
  requestId: string;
  owner: string;
  outcome: "ready" | "cancelled";
  keepContinuation: boolean;
}

export interface QueueMutationOptions {
  /** Place an enqueued item ahead of ordinary queued messages while preserving in-flight and Send now items. */
  insertAtFront?: boolean;
  /** Runs in the queue lane after a new mutation is saved and before delivery can read it. */
  afterCommit?: () => void;
  /**
   * For a delete: record the removal, so the message's sender can act on it. The ID stays used
   * until the sender calls `clearRemovedMessage`, so nothing can queue the deleted message again
   * in between.
   */
  recordRemoval?: boolean;
  /**
   * For an enqueue: start the item's revision at the queue's revision, which only grows. An ID
   * that is used again then never matches a saved operation on its earlier message.
   */
  revisionFromQueue?: boolean;
  /** The owner's app wrote this enqueue or edit. Review shows only what stays the owner's words. */
  composed?: boolean;
  /** The account the thread runs on now; turning queue review on ties it to this account. */
  reviewScope?: QueueReviewScope;
}

/** The account queue review is tied to. */
export interface QueueReviewScope {
  provider: string;
  profileId?: string;
}

/** What a review or pickup is checked against: the thread's account now and its running turn. */
export interface QueueReviewGate extends QueueReviewScope {
  turnId: string | null;
}

/** The most excerpts one review returns, and the most characters of each message it shows. */
export const REVIEW_EXCERPT_LIMIT = 20;
export const REVIEW_EXCERPT_CHARS = 400;
/**
 * The longest message the agent may take, in UTF-8 bytes. A provider may cut a longer tool result,
 * and the message would count as received though the agent saw only part. The smallest known limit
 * is Codex's 10,000 tokens, about 40,000 bytes; this stays far below it for the ones not published.
 */
export const PICKUP_BYTE_LIMIT = 8000;
const TOO_LONG_TO_TAKE =
  "Too long to take into a turn. It stays queued and is sent whole in its turn.";

export interface QueueReviewExcerpt {
  id: string;
  /** One-based place in the queue, counting every waiting message. */
  position: number;
  createdAt: string;
  excerpt: string;
  /** Characters in the whole message; more than the excerpt when it was cut. */
  length: number;
  /** Why this message can be read here but not taken. */
  notTakeable?: string;
}

export type QueueReviewResult =
  | { available: false; reason: string }
  | {
      available: true;
      messages: QueueReviewExcerpt[];
      /** Reviewable messages beyond the ones shown. */
      more: number;
      /** Waiting messages that review does not show. */
      withheld: number;
      /** Set when showing an excerpt changed the saved queue. */
      snapshot: QueueSnapshot | null;
    };

/** Why the queue as a whole cannot be reviewed now, or null when it can. */
export function reviewUnavailable(
  record: Pick<QueueRecord, "snapshot" | "restartContinuation">,
  gate: QueueReviewGate,
): string | null {
  const { snapshot } = record;
  const review = snapshot.review;
  if (!review?.enabled) return "Queue review is off for this thread.";
  if (review.provider !== gate.provider || (review.profileId ?? null) !== (gate.profileId ?? null))
    return "Queue review was turned on for a different account. The owner must turn it on again for this one.";
  if (record.restartContinuation?.phase === "held")
    return "The queue is held for an installation restart.";
  if (snapshot.pendingProfileSwitch)
    return "A profile switch is waiting, so queued messages stay for the next account.";
  if (snapshot.paused) return "The owner paused the queue.";
  // Send now stops the running turn to start its own.
  if (snapshot.items.some((item) => item.sendNow))
    return "The owner is sending a message now, which ends this turn.";
  if (gate.turnId === null)
    return "No turn is running. Queued messages are delivered in order when the thread is idle.";
  return null;
}

/**
 * Whether review may show this message. Only plain text the owner typed qualifies: a message
 * with files or context cannot be handed over as text, and one from another source has no
 * record of who wrote it. A provider runs a slash command only when it is sent as a message.
 */
export function reviewable(item: QueueItem, now: number): boolean {
  return (
    item.review?.composed === true &&
    item.review.private !== true &&
    item.delivery.status === "queued" &&
    !item.sendNow &&
    !activeEditHold(item, now) &&
    item.attachments.length === 0 &&
    (item.context?.length ?? 0) === 0 &&
    item.text.trim().length > 0 &&
    !item.text.trimStart().startsWith("/")
  );
}

function tooLongToTake(item: QueueItem): boolean {
  return Buffer.byteLength(item.text, "utf8") > PICKUP_BYTE_LIMIT;
}

function excerptOf(text: string): string {
  const flat = text.trim();
  return flat.length > REVIEW_EXCERPT_CHARS ? `${flat.slice(0, REVIEW_EXCERPT_CHARS - 1)}…` : flat;
}

// The daemon is the single writer. Each task's read/modify/commit belongs in this
// lane, including reads, so no caller can observe an uncommitted mutation.
/** Shown when more than one provider message could be this delivery: it may already have arrived. */
export const AMBIGUOUS_DELIVERY_REASON =
  "Delivery could not be confirmed: this message appears more than once in the thread's history, so the host cannot tell which copy is this delivery. Check the thread before retrying, because a retry may send it again; otherwise discard it.";

/**
 * Shown on an uncertain message that its history never confirmed. It may have been received
 * without evidence the host can match, so the text says unconfirmed, not failed, and warns
 * that a retry may send it twice.
 */
export const UNCONFIRMED_DELIVERY_REASON =
  "Delivery could not be confirmed: this message is not in the thread's history. It may not have reached the agent, or it may have arrived without a record the host can match. Check the thread before retrying, because a retry may send it again; otherwise discard it.";

/** An edit hold lasts this long after its last renewal, so a closed or silent editor cannot block delivery. */
export const EDIT_HOLD_MS = 2 * 60 * 1000;

/** Shown when another editor holds the message, so its edit is never lost. */
export const EDIT_HELD_MESSAGE = "This message is being edited in another window.";

/** A backward daemon clock step this small leaves a fresh hold active. */
const EDIT_HOLD_CLOCK_SLACK_MS = 10_000;

/** Renewals stop this long after a holder first held the message, so an abandoned edit still sends. */
export const EDIT_HOLD_MAX_MS = 30 * 60 * 1000;

/** Shown when renewal reaches the cap; the message sends as written once the current hold ends. */
export const EDIT_HOLD_EXPIRED_MESSAGE =
  "This message has been held for editing for 30 minutes, so it will send as written in about 2 minutes. Save your edit now to change it.";

/**
 * The item's hold while it is unexpired. An expired hold counts as absent everywhere, and so
 * does one ending further ahead than a fresh hold could, which bounds a backward clock step or
 * a corrupted queue file to one hold period.
 */
export function activeEditHold(item: QueueItem, now: number): QueueItem["editHold"] | undefined {
  const hold = item.editHold;
  if (!hold) return undefined;
  const expiresAt = Date.parse(hold.expiresAt);
  return expiresAt > now && expiresAt <= now + EDIT_HOLD_MS + EDIT_HOLD_CLOCK_SLACK_MS
    ? hold
    : undefined;
}

/**
 * When this holder first held the item. The start survives a renewal gap or reload shorter than
 * one hold period; a hold lapsed longer than that left the message free to deliver, so holding it
 * again starts fresh. An unreadable or future time counts as now.
 */
function editHeldSince(item: QueueItem, holderId: string, now: number): number {
  const hold = item.editHold;
  if (hold?.holderId !== holderId || !hold.heldSince) return now;
  if (!(Date.parse(hold.expiresAt) > now - EDIT_HOLD_MS)) return now;
  const since = Date.parse(hold.heldSince);
  return Number.isFinite(since) && since <= now ? since : now;
}

/** Gives a message's next delivery attempt a client ID that no earlier attempt used. */
function useNextDispatchId(record: QueueRecord, messageId: string): void {
  const entries = (record.dispatchClientMessageIds ??= []);
  const existing = entries.find((entry) => entry.messageId === messageId);
  const retryCount = (existing?.retryCount ?? 0) + 1;
  const clientMessageId = `${messageId}:retry:${retryCount}`;
  if (existing) Object.assign(existing, { retryCount, clientMessageId });
  else entries.push({ messageId, clientMessageId, retryCount });
}

export class MessageQueueStore {
  private readonly tails = new Map<string, Promise<void>>();
  /**
   * The restart record in each queue file, so a restart never rereads every closed thread's
   * queue. The first full read fills it, which finds records an earlier Host process left, and
   * every commit keeps it current. The files stay authoritative and keep their form.
   */
  private readonly restartRecords = new Map<string, RestartContinuation | undefined>();
  private restartRecordsComplete = false;
  /** Called after an acceptance commits, whether by delivery, steering or history repair. */
  onAccepted?: (agentId: string, item: QueueItem) => void;
  /** Called after recovery commits without the switch an agent had asked to wait for its turn. */
  onSwitchDropped?: (agentId: string) => void;
  constructor(
    private readonly root: string,
    private readonly now: () => number = Date.now,
  ) {}

  private notifyAccepted(agentId: string, items: readonly QueueItem[]): void {
    for (const item of items) this.onAccepted?.(agentId, item);
  }

  /** Absent messages whose receipts did not prove a delete; the receipts never change. */
  private readonly unprovenRemovals = new Set<string>();

  private serial<T>(agentId: string, action: () => Promise<T>): Promise<T> {
    IdSchema.parse(agentId);
    const previous = this.tails.get(agentId) ?? Promise.resolve();
    const result = previous.then(action);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(agentId, tail);
    void tail.then(() => {
      if (this.tails.get(agentId) === tail) this.tails.delete(agentId);
      return undefined;
    });
    return result;
  }

  private path(agentId: string): string {
    return join(this.root, `${createHash("sha256").update(agentId).digest("hex")}.json`);
  }

  private async load(agentId: string): Promise<QueueRecord> {
    let text: string;
    try {
      text = await readFile(this.path(agentId), "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      return {
        snapshot: { agentId, revision: 0, paused: false, items: [] },
        messageIds: [],
        receipts: [],
        accepted: [],
        submissions: [],
        providerMessageIds: [],
      };
    }
    const record = RecordSchema.parse(JSON.parse(text));
    if (record.snapshot.agentId !== agentId) throw new Error("Queue identity mismatch");
    return record;
  }

  private async commit(record: QueueRecord): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const destination = this.path(record.snapshot.agentId);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(record));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, destination);
      this.restartRecords.set(record.snapshot.agentId, record.restartContinuation);
      // Windows does not support opening directories for fsync. File content is
      // flushed above; POSIX also flushes the renamed directory entry.
      if (process.platform !== "win32") {
        const directory = await open(this.root, "r");
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }

  read(agentId: string): Promise<QueueSnapshot> {
    return this.serial(agentId, async () => (await this.load(agentId)).snapshot);
  }

  restartContinuation(agentId: string) {
    return this.serial(agentId, async () => (await this.load(agentId)).restartContinuation);
  }

  captureRestartContinuation(agentId: string, requestId: string, owner: string): Promise<void> {
    IdSchema.parse(requestId);
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const retained = record.restartContinuation;
      // One daemon lifetime owns a store at a time. A replacement accepts the same held
      // cause without rewriting its owner, which keeps proof that the capturing lifetime ended.
      if (retained?.requestId === requestId) return;
      if (retained?.phase === "held")
        throw new Error("Another restart owns this task's continuation");
      record.restartContinuation = { requestId, owner, phase: "held" };
      await this.commit(record);
    });
  }

  abandonRestartContinuation(agentId: string): Promise<void> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const retained = record.restartContinuation;
      if (!retained) return;
      const id = `restart-${retained.requestId}-${agentId}`;
      record.restartContinuation = { ...retained, abandoned: true };
      record.snapshot.items = record.snapshot.items.filter(
        (item) => item.id !== id || item.delivery.status !== "queued",
      );
      record.snapshot.revision += 1;
      await this.commit(record);
    });
  }

  releaseRestartContinuation(agentId: string, input: RestartContinuationRelease): Promise<void> {
    const { requestId, owner, outcome, keepContinuation } = input;
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const retained = record.restartContinuation;
      if (retained?.requestId !== requestId || retained.phase !== "held") return;
      record.restartContinuation = { ...retained, phase: outcome };
      // A cancellation within the capturing lifetime interrupted nothing. Its nudge would
      // start a spurious turn unless the agent was asked to stop and save its work.
      if (outcome === "cancelled" && retained.owner === owner && !keepContinuation) {
        const id = `restart-${requestId}-${agentId}`;
        record.snapshot.items = record.snapshot.items.filter(
          (item) => item.id !== id || item.delivery.status !== "queued",
        );
        record.snapshot.revision += 1;
      }
      await this.commit(record);
    });
  }

  /** Reserve ordinary automatic work only while no user queue operation can interleave. */
  withIdleQueue<T>(agentId: string, operation: () => Promise<T>): Promise<T | null> {
    return this.serial(agentId, async () => {
      const { snapshot, restartContinuation } = await this.load(agentId);
      if (restartContinuation?.phase === "held") return null;
      if (
        snapshot.pendingProfileSwitch ||
        snapshot.paused ||
        snapshot.items.length ||
        snapshot.deliveryError
      )
        return null;
      return operation();
    });
  }

  attachment(input: {
    agentId: string;
    messageId: string;
    attachmentId: string;
  }): Promise<QueueAttachment | null> {
    return this.serial(input.agentId, async () => {
      const record = await this.load(input.agentId);
      const queued = record.snapshot.items.find((item) => item.id === input.messageId);
      const accepted = record.submissions.find((repair) => repair.item.id === input.messageId);
      const item = queued ?? accepted?.item;
      return item?.attachments.find((attachment) => attachment.id === input.attachmentId) ?? null;
    });
  }

  // The marker survives a crash so recovery never dispatches to the old account.
  // The permission to switch is tied to the current process and is never replayed.
  setProfileSwitch(
    agentId: string,
    pending: QueueSnapshot["pendingProfileSwitch"],
    options: { failure?: string; askedByAgent?: boolean } = {},
  ): Promise<QueueSnapshot> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const snapshot = record.snapshot;
      snapshot.pendingProfileSwitch = pending;
      record.switchAskedByAgent = pending && options.askedByAgent ? true : undefined;
      if (options.failure) holdFailedSwitch(snapshot, options.failure);
      snapshot.revision += 1;
      await this.commit(record);
      return snapshot;
    });
  }

  pause(agentId: string): Promise<QueueSnapshot> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      if (record.snapshot.paused && !record.snapshot.items.some((item) => item.sendNow))
        return record.snapshot;
      record.snapshot.paused = true;
      clearImmediateRequests(record.snapshot);
      record.snapshot.revision += 1;
      await this.commit(record);
      return record.snapshot;
    });
  }

  async listAgentIds(): Promise<string[]> {
    let files: string[];
    try {
      files = await readdir(this.root);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      files = [];
    }
    const ids: string[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const record = RecordSchema.parse(JSON.parse(await readFile(join(this.root, file), "utf8")));
      if (this.path(record.snapshot.agentId) !== join(this.root, file))
        throw new Error("Queue filename does not match its task identity");
      ids.push(record.snapshot.agentId);
      // A commit during this read is newer than the text just parsed.
      if (!this.restartRecords.has(record.snapshot.agentId))
        this.restartRecords.set(record.snapshot.agentId, record.restartContinuation);
    }
    this.restartRecordsComplete = true;
    return ids;
  }

  /** The tasks whose latest restart record belongs to this request, whichever process saved it. */
  async restartContinuations(
    requestId: string,
  ): Promise<{ agentId: string; phase: RestartContinuation["phase"] }[]> {
    if (!this.restartRecordsComplete) await this.listAgentIds();
    return [...this.restartRecords].flatMap(([agentId, retained]) =>
      retained?.requestId === requestId ? [{ agentId, phase: retained.phase }] : [],
    );
  }

  setDeliveryError(agentId: string, error: string | undefined): Promise<QueueSnapshot | null> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const reason = error?.slice(0, 4000);
      if (record.snapshot.deliveryError === reason) return null;
      record.snapshot.deliveryError = reason;
      record.snapshot.revision += 1;
      await this.commit(record);
      return record.snapshot;
    });
  }

  /** Only an explicit Send now can bypass a pause. */
  claim(agentId: string): Promise<QueueItem | null> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const head = record.snapshot.items[0];
      if (record.restartContinuation?.phase === "held") return null;
      if (record.snapshot.pendingProfileSwitch) return null;
      const paused = record.snapshot.paused && !head?.sendNow;
      if (!head || paused || head.delivery.status !== "queued") return null;
      // A message open for editing waits, and so does everything behind it, until the hold ends.
      if (activeEditHold(head, this.now())) return null;
      delete head.editHold;
      head.delivery = {
        status: "dispatching",
        attemptId: randomUUID(),
        startedAt: new Date().toISOString(),
      };
      head.revision += 1;
      record.snapshot.revision += 1;
      await this.commit(record);
      return head;
    });
  }

  /**
   * Claim one named item for the turn that is already running. Only the item at the front
   * qualifies, so an answer never overtakes a message queued before it. Refused whenever
   * another delivery could be under way.
   */
  claimForRunningTurn(agentId: string, messageId: string): Promise<QueueItem | null> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const { snapshot } = record;
      if (record.restartContinuation?.phase === "held") return null;
      if (snapshot.pendingProfileSwitch || snapshot.paused || snapshot.deliveryError) return null;
      if (snapshot.items.some((entry) => entry.delivery.status !== "queued" || entry.sendNow))
        return null;
      const item = snapshot.items[0];
      if (item?.id !== messageId || activeEditHold(item, this.now())) return null;
      delete item.editHold;
      item.delivery = {
        status: "dispatching",
        attemptId: randomUUID(),
        startedAt: new Date().toISOString(),
      };
      item.revision += 1;
      snapshot.revision += 1;
      await this.commit(record);
      return item;
    });
  }

  /** Whether a pause, a restart hold or a profile switch saved since the claim now forbids it. */
  canStillDeliver(agentId: string): Promise<boolean> {
    return this.serial(agentId, async () => {
      const { snapshot, restartContinuation } = await this.load(agentId);
      return !(
        restartContinuation?.phase === "held" ||
        snapshot.pendingProfileSwitch ||
        snapshot.paused ||
        snapshot.deliveryError
      );
    });
  }

  // Only the admission owner may release an attempt, and only before invoking
  // the provider. Recovery never calls this method.
  release(agentId: string, claimed: QueueItem): Promise<QueueSnapshot> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const item = record.snapshot.items.find((candidate) => candidate.id === claimed.id);
      const isCurrent =
        item?.delivery.status === "dispatching" &&
        claimed.delivery.status === "dispatching" &&
        item.delivery.attemptId === claimed.delivery.attemptId;
      if (!item || !isCurrent)
        throw new QueueStoreError("delivery_conflict", "The delivery claim is no longer current.");
      item.delivery = { status: "queued" };
      item.revision += 1;
      record.snapshot.revision += 1;
      await this.commit(record);
      return record.snapshot;
    });
  }

  /**
   * Removes an obsolete queued or claimed item that must not start a turn, without recording an
   * acceptance receipt. Null when the item already changed or left the queue.
   */
  drop(agentId: string, target: QueueItem): Promise<QueueSnapshot | null> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const item = record.snapshot.items.find((candidate) => candidate.id === target.id);
      if (!item) return null;
      const matchesQueued =
        target.delivery.status === "queued" &&
        item.delivery.status === "queued" &&
        item.revision === target.revision;
      const matchesClaimed =
        target.delivery.status === "dispatching" &&
        item.delivery.status === "dispatching" &&
        item.delivery.attemptId === target.delivery.attemptId;
      if (!matchesQueued && !matchesClaimed) return null;
      record.snapshot.items = record.snapshot.items.filter((candidate) => candidate.id !== item.id);
      record.snapshot.revision += 1;
      await this.commit(record);
      return record.snapshot;
    });
  }

  /**
   * Shows the agent bounded excerpts of the messages it may take into its running turn, and
   * records which revision of each it saw. Nothing is delivered or reordered.
   */
  reviewQueue(agentId: string, gate: QueueReviewGate): Promise<QueueReviewResult> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const reason = reviewUnavailable(record, gate);
      if (reason) return { available: false, reason };
      const now = this.now();
      const messages: QueueReviewExcerpt[] = [];
      let eligible = 0;
      let changed = false;
      record.snapshot.items.forEach((item, index) => {
        if (!reviewable(item, now)) return;
        eligible += 1;
        if (messages.length >= REVIEW_EXCERPT_LIMIT) return;
        messages.push({
          id: item.id,
          position: index + 1,
          createdAt: item.createdAt,
          excerpt: excerptOf(item.text),
          length: item.text.length,
          ...(tooLongToTake(item) ? { notTakeable: TOO_LONG_TO_TAKE } : {}),
        });
        if (item.review?.previewedRevision !== item.revision) {
          item.review = { ...item.review, previewedRevision: item.revision };
          changed = true;
        }
      });
      // Like an edit hold, a preview changes no content, so no revision moves.
      if (changed) await this.commit(record);
      return {
        available: true,
        messages,
        more: eligible - messages.length,
        withheld: record.snapshot.items.length - eligible,
        snapshot: changed ? record.snapshot : null,
      };
    });
  }

  /**
   * Takes one reviewed message out of the queue into the running turn and records it as
   * received, with the agent's reason. Every other message keeps its place. The message must
   * be the revision the agent was last shown, so an edit made since is never taken unseen.
   */
  pickup(
    agentId: string,
    input: { messageId: string; reason: string; gate: QueueReviewGate; heldBack?: () => boolean },
  ): Promise<{ item: QueueItem; snapshot: QueueSnapshot }> {
    const reason = input.reason.trim().slice(0, 500);
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const unavailable = reviewUnavailable(record, input.gate);
      if (unavailable) throw new QueueStoreError("delivery_conflict", unavailable);
      // Checked last, because a Stop can begin while this waits its turn. A message taken then
      // would leave with a turn that never handles it.
      if (input.heldBack?.())
        throw new QueueStoreError(
          "delivery_conflict",
          "This turn is ending or the queue is being changed. The message stays in the queue.",
        );
      if (!reason)
        throw new QueueStoreError("missing", "Give the reason this message belongs in this turn.");
      const item = record.snapshot.items.find((candidate) => candidate.id === input.messageId);
      if (!item) throw new QueueStoreError("missing", "The queued message no longer exists.");
      if (!reviewable(item, this.now()))
        throw new QueueStoreError(
          "delivery_conflict",
          "This message is not open to queue review. It stays in the queue.",
        );
      if (tooLongToTake(item)) throw new QueueStoreError("delivery_conflict", TOO_LONG_TO_TAKE);
      if (item.review?.previewedRevision !== item.revision)
        throw new QueueStoreError(
          "revision_conflict",
          "The queued message changed since it was reviewed. Review the queue again.",
        );
      const acceptedAt = new Date(this.now()).toISOString();
      const taken: QueueItem = { ...item };
      delete taken.editHold;
      record.accepted.push({
        messageId: item.id,
        attemptId: `pickup-${randomUUID()}`,
        turnId: input.gate.turnId,
      });
      record.submissions.push({
        item: taken,
        turnId: input.gate.turnId,
        acceptedAt,
        takenInTurn: true,
      });
      record.snapshot.items = record.snapshot.items.filter((entry) => entry.id !== item.id);
      const review = record.snapshot.review ?? { enabled: true };
      record.snapshot.review = {
        ...review,
        pickups: [
          ...(review.pickups ?? []),
          {
            messageId: item.id,
            excerpt: excerptOf(item.text),
            reason,
            acceptedAt,
            turnId: input.gate.turnId,
          },
        ].slice(-QUEUE_PICKUP_RECEIPT_LIMIT),
      };
      record.snapshot.revision += 1;
      await this.commit(record);
      this.notifyAccepted(agentId, [taken]);
      return { item: taken, snapshot: record.snapshot };
    });
  }

  /**
   * Returns a claimed message the provider gave back unread to the queue, in place. Unlike
   * `release` this also takes an attempt already marked uncertain, since the provider's own
   * word that it withdrew the message settles the doubt. Null when the attempt is not current.
   */
  requeueWithdrawn(input: {
    agentId: string;
    messageId: string;
    attemptId: string;
  }): Promise<QueueSnapshot | null> {
    return this.serial(input.agentId, async () => {
      const record = await this.load(input.agentId);
      const item = record.snapshot.items.find((candidate) => candidate.id === input.messageId);
      if (!item) return null;
      const { delivery } = item;
      if (delivery.status !== "dispatching" && delivery.status !== "uncertain") return null;
      if (delivery.attemptId !== input.attemptId) return null;
      // The withdrawn attempt keeps its timeline row, so the next one, which may carry an edited
      // or newly given answer, needs a row of its own.
      useNextDispatchId(record, input.messageId);
      item.delivery = { status: "queued" };
      item.revision += 1;
      record.snapshot.revision += 1;
      await this.commit(record);
      return record.snapshot;
    });
  }

  /**
   * When a message was deleted before any delivery, if it was. A file written before removals
   * were recorded holds no such note: there, a message whose ID is used but that is neither
   * queued nor accepted counts as deleted only when its saved operation receipts prove a plain
   * delete and no retry or discard. That removal is saved before it is reported, so its time
   * never moves. Anything less certain reports nothing: a question left answered is better
   * than an answer erased after its thread acted on it.
   */
  removedMessage(agentId: string, messageId: string): Promise<{ removedAt: string } | null> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const recorded = record.removed?.find((entry) => entry.messageId === messageId);
      if (recorded) return { removedAt: recorded.removedAt };
      const key = `${agentId}\n${messageId}`;
      if (this.unprovenRemovals.has(key)) return null;
      const gone =
        record.messageIds.includes(messageId) &&
        !record.snapshot.items.some((item) => item.id === messageId) &&
        !record.accepted.some((receipt) => receipt.messageId === messageId);
      if (!gone) return null;
      if (!provesPlainDelete(record, messageId)) {
        this.unprovenRemovals.add(key);
        return null;
      }
      const removedAt = new Date(this.now()).toISOString();
      record.removed = [...(record.removed ?? []), { messageId, removedAt }];
      await this.commit(record);
      return { removedAt };
    });
  }

  /** The sender has acted on the removal; the ID is free for a replacement. */
  clearRemovedMessage(agentId: string, messageId: string): Promise<void> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      if (record.snapshot.items.some((item) => item.id === messageId)) return;
      if (record.accepted.some((receipt) => receipt.messageId === messageId)) return;
      const recorded = record.removed?.some((entry) => entry.messageId === messageId);
      if (!recorded) return;
      forgetMessage(record, messageId);
      const remaining = record.removed?.filter((entry) => entry.messageId !== messageId);
      if (remaining?.length) record.removed = remaining;
      else delete record.removed;
      await this.commit(record);
    });
  }

  acceptedHistory(agentId: string): Promise<QueueRecord["submissions"]> {
    return this.serial(agentId, async () => (await this.load(agentId)).submissions);
  }

  /**
   * Reads one message's state across pending items and accepted history in a single serialized
   * store operation, so a concurrent `requeueQuotaRejected` cannot slip between two separate reads.
   */
  messageState(agentId: string, messageId: string): Promise<QueueMessageState> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const item = record.snapshot.items.find((candidate) => candidate.id === messageId);
      if (item) return { kind: "pending", item };
      if (
        record.accepted.some((receipt) => receipt.messageId === messageId) ||
        record.submissions.some((entry) => entry.item.id === messageId)
      ) {
        return { kind: "accepted" };
      }
      return { kind: "absent" };
    });
  }

  suppressHistoryRestoration(agentId: string, messageIds: readonly string[]): Promise<void> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const ids = new Set(messageIds);
      let changed = false;
      for (const submission of record.submissions) {
        if (
          submission.restoreMissing !== false &&
          (ids.has(submission.item.id) ||
            (!!submission.providerMessageId && ids.has(submission.providerMessageId)))
        ) {
          submission.restoreMissing = false;
          changed = true;
        }
      }
      // Keep acceptance receipts and captured bytes. Rewinding must never make
      // an old enqueue retry eligible for delivery again.
      if (changed) await this.commit(record);
    });
  }

  /**
   * Accepts uncertain items that the agent's history shows were received. With `unconfirmedBefore`,
   * an uncertain item whose attempt started earlier and that this complete history read does not
   * show is marked failed with an honest reason, so it stops prompting history reads and the owner
   * decides whether to retry or discard it. Nothing is delivered or dropped.
   */
  reconcileHistory(
    agentId: string,
    history: readonly AgentStreamEvent[],
    options?: { unconfirmedBefore?: number },
  ): Promise<{ snapshot: QueueSnapshot; changed: boolean }> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const accepted: QueueItem[] = [];
      let unconfirmed = false;
      for (const item of record.snapshot.items) {
        if (item.delivery.status !== "uncertain") continue;
        const nativeId = record.providerMessageIds.find(
          (entry) => entry.messageId === item.id,
        )?.providerMessageId;
        const expectedClientMessageId = record.dispatchClientMessageIds?.find(
          (entry) => entry.messageId === item.id,
        )?.clientMessageId;
        const acceptance = classifyQueueAcceptance(
          item,
          nativeId,
          history,
          expectedClientMessageId,
        );
        if (acceptance.kind !== "accepted") {
          const startedAt = Date.parse(item.delivery.startedAt);
          if (
            options?.unconfirmedBefore !== undefined &&
            Number.isFinite(startedAt) &&
            startedAt < options.unconfirmedBefore
          ) {
            item.delivery = {
              status: "failed",
              attemptId: item.delivery.attemptId,
              reason:
                acceptance.kind === "ambiguous"
                  ? AMBIGUOUS_DELIVERY_REASON
                  : UNCONFIRMED_DELIVERY_REASON,
            };
            unconfirmed = true;
          }
          continue;
        }
        const { evidence } = acceptance;
        record.accepted.push({
          messageId: item.id,
          attemptId: item.delivery.attemptId,
          turnId: evidence.turnId,
        });
        record.submissions.push({
          item,
          ...evidence,
          ...(expectedClientMessageId && expectedClientMessageId !== item.id
            ? { clientMessageId: expectedClientMessageId }
            : {}),
        });
        accepted.push(item);
      }
      const changed = accepted.length > 0 || unconfirmed;
      if (changed) {
        const ids = new Set(accepted.map((item) => item.id));
        record.snapshot.items = record.snapshot.items.filter((entry) => !ids.has(entry.id));
        record.snapshot.revision += 1;
        await this.commit(record);
        if (accepted.length > 0) this.notifyAccepted(agentId, accepted);
      }
      return { snapshot: record.snapshot, changed };
    });
  }

  dispatchClientMessageId(agentId: string, messageId: string): Promise<string> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      return (
        record.dispatchClientMessageIds?.find((entry) => entry.messageId === messageId)
          ?.clientMessageId ?? messageId
      );
    });
  }

  /**
   * Returns a freshly-accepted prompt back to the head of the queue when the provider
   * immediately stops at `quota_exhausted` without making progress, allocating a fresh
   * retry clientMessageId so subsequent reconciliation never collides with the rejected attempt.
   */
  requeueQuotaRejected(input: {
    agentId: string;
    messageId: string;
    attemptId: string;
  }): Promise<QueueSnapshot | null> {
    return this.serial(input.agentId, async () => {
      const record = await this.load(input.agentId);
      const acceptedIndex = record.accepted.findIndex(
        (receipt) => receipt.messageId === input.messageId && receipt.attemptId === input.attemptId,
      );
      if (acceptedIndex < 0) return null;
      const submissionIndex = record.submissions.findIndex(
        (entry) => entry.item.id === input.messageId,
      );
      if (submissionIndex < 0) return null;
      const submission = record.submissions[submissionIndex];
      const restItems = record.snapshot.items.filter(
        (candidate) => candidate.id !== submission.item.id,
      );
      if (restItems.length >= 100) return null;
      record.submissions.splice(submissionIndex, 1);
      record.accepted.splice(acceptedIndex, 1);
      record.providerMessageIds = record.providerMessageIds.filter(
        (entry) => entry.messageId !== input.messageId,
      );
      useNextDispatchId(record, input.messageId);
      const restored: QueueItem = { ...submission.item };
      delete restored.sendNow;
      restored.delivery = { status: "queued" };
      restored.revision = submission.item.revision + 1;
      record.snapshot.items = [restored, ...restItems];
      record.snapshot.revision += 1;
      await this.commit(record);
      return record.snapshot;
    });
  }

  recordProviderMessageId(input: {
    agentId: string;
    messageId: string;
    providerMessageId: string;
  }): Promise<void> {
    return this.serial(input.agentId, async () => {
      const record = await this.load(input.agentId);
      const resolvedId =
        record.dispatchClientMessageIds?.find((entry) => entry.clientMessageId === input.messageId)
          ?.messageId ?? input.messageId;
      if (!record.messageIds.includes(resolvedId)) return;
      const existing = record.providerMessageIds.find((entry) => entry.messageId === resolvedId);
      if (existing?.providerMessageId === input.providerMessageId) return;
      if (existing) existing.providerMessageId = input.providerMessageId;
      else
        record.providerMessageIds.push({
          messageId: resolvedId,
          providerMessageId: input.providerMessageId,
        });
      const submission = record.submissions.find((entry) => entry.item.id === resolvedId);
      if (submission) submission.providerMessageId = input.providerMessageId;
      await this.commit(record);
    });
  }

  settle(input: Settlement): Promise<QueueSnapshot> {
    const outcome = OutcomeSchema.parse(input.outcome);
    return this.serial(input.agentId, async () => {
      const record = await this.load(input.agentId);
      const accepted = record.accepted.find((receipt) => receipt.messageId === input.messageId);
      if (accepted) {
        const matches =
          accepted.attemptId === input.attemptId &&
          outcome.status === "accepted" &&
          accepted.turnId === outcome.turnId;
        if (!matches)
          throw new QueueStoreError(
            "delivery_conflict",
            "The delivery result conflicts with an accepted attempt.",
          );
        return record.snapshot;
      }
      const item = record.snapshot.items.find((candidate) => candidate.id === input.messageId);
      if (
        !item ||
        item.delivery.status === "queued" ||
        item.delivery.attemptId !== input.attemptId
      ) {
        throw new QueueStoreError(
          "delivery_conflict",
          "The delivery attempt is no longer current.",
        );
      }
      if (outcome.status === "accepted") {
        record.accepted.push({
          messageId: item.id,
          attemptId: input.attemptId,
          turnId: outcome.turnId,
        });
        const providerMessageId = record.providerMessageIds.find(
          (entry) => entry.messageId === item.id,
        )?.providerMessageId;
        const dispatchClientMessageId = record.dispatchClientMessageIds?.find(
          (entry) => entry.messageId === item.id,
        )?.clientMessageId;
        record.submissions.push({
          item,
          turnId: outcome.turnId,
          acceptedAt: new Date().toISOString(),
          ...(providerMessageId ? { providerMessageId } : {}),
          ...(dispatchClientMessageId && dispatchClientMessageId !== item.id
            ? { clientMessageId: dispatchClientMessageId }
            : {}),
        });
        record.snapshot.items = record.snapshot.items.filter(
          (candidate) => candidate.id !== item.id,
        );
      } else {
        const startedAt =
          "startedAt" in item.delivery ? item.delivery.startedAt : new Date().toISOString();
        if (outcome.status === "uncertain") {
          item.delivery = { ...outcome, attemptId: input.attemptId, startedAt };
        } else {
          item.delivery = { ...outcome, attemptId: input.attemptId };
        }
        item.revision += 1;
      }
      record.snapshot.revision += 1;
      await this.commit(record);
      if (outcome.status === "accepted") this.notifyAccepted(input.agentId, [item]);
      return record.snapshot;
    });
  }

  // Bootstrap calls recovery before enabling dispatch. A persisted attempt is
  // evidence of intent, not evidence that the provider rejected the prompt.
  recover(agentId: string): Promise<QueueSnapshot> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      let changed = false;
      const droppedSwitch = Boolean(
        record.snapshot.pendingProfileSwitch && record.switchAskedByAgent,
      );
      if (record.snapshot.pendingProfileSwitch) {
        // The owner decides about their own switch. An unattended thread keeps working instead.
        if (record.switchAskedByAgent) delete record.snapshot.pendingProfileSwitch;
        else
          holdFailedSwitch(
            record.snapshot,
            "The Host restarted during a scheduled switch. Check the account before resuming.",
          );
        delete record.switchAskedByAgent;
        changed = true;
      }
      for (const item of record.snapshot.items) {
        if (item.delivery.status !== "dispatching") continue;
        item.delivery = {
          ...item.delivery,
          status: "uncertain",
          reason: "The daemon restarted before delivery was confirmed.",
        };
        item.revision += 1;
        changed = true;
      }
      if (changed) {
        record.snapshot.revision += 1;
        await this.commit(record);
      }
      if (droppedSwitch) this.onSwitchDropped?.(agentId);
      return record.snapshot;
    });
  }

  mutate(
    agentId: string,
    input: QueueOperation,
    beforeCommit?: () => Promise<void>,
    options?: QueueMutationOptions,
  ): Promise<QueueSnapshot> {
    const operation = OperationSchema.parse(input);
    if (JSON.stringify(operation).length > 1_000_000)
      throw new QueueStoreError("full", "The queued message exceeds the content limit.");
    if (operation.kind === "hold_edit" || operation.kind === "release_edit")
      return this.changeEditHold(agentId, operation);
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const fingerprint = createHash("sha256").update(JSON.stringify(operation)).digest("hex");
      const receipt = record.receipts.find((item) => item.operationId === operation.operationId);
      if (receipt) {
        if (receipt.fingerprint !== fingerprint)
          throw new QueueStoreError(
            "operation_conflict",
            "Operation ID was reused with different content.",
          );
        // Return current authoritative state, never roll a replica back to the
        // snapshot that existed when this operation originally committed.
        return record.snapshot;
      }
      const restart = record.restartContinuation;
      const restartMessage =
        operation.kind === "enqueue" &&
        restart &&
        operation.messageId === `restart-${restart.requestId}-${agentId}`;
      if (
        restartMessage &&
        (restart.phase !== "held" || restart.abandoned || record.snapshot.paused)
      )
        return record.snapshot;
      apply(record, operation, this.now(), options);
      record.snapshot.revision += 1;
      record.receipts.push({
        operationId: operation.operationId,
        fingerprint,
        revision: record.snapshot.revision,
      });
      // Retain authenticated ingress evidence after validation but before this
      // operation can become visible to delivery. Replays keep original evidence.
      await beforeCommit?.();
      await this.commit(record);
      options?.afterCommit?.();
      return record.snapshot;
    });
  }

  /**
   * Holds keep no operation receipt and record no ingress evidence: they change no content,
   * renewing is idempotent, and a renewal every 30 seconds would otherwise grow both without bound.
   * Neither the item nor the snapshot revision changes: the editor's eventual edit still matches
   * the item, and pause or reorder from another client is not refused while an editor is open.
   * Clients accept a snapshot at an equal revision, so the new hold still reaches them.
   */
  private changeEditHold(
    agentId: string,
    operation: QueueEditHoldOperation,
  ): Promise<QueueSnapshot> {
    return this.serial(agentId, async () => {
      const record = await this.load(agentId);
      const item = record.snapshot.items.find((candidate) => candidate.id === operation.messageId);
      if (operation.kind === "release_edit") {
        if (item?.editHold?.holderId !== operation.holderId) return record.snapshot;
        delete item.editHold;
      } else {
        if (!item) throw new QueueStoreError("missing", "The queued message no longer exists.");
        if (item.revision !== operation.expectedRevision)
          throw new QueueStoreError(
            "revision_conflict",
            "The queued message changed. Review the current version.",
          );
        if (item.delivery.status !== "queued")
          throw new QueueStoreError(
            "delivery_conflict",
            "Delivery has already been attempted. Resolve its outcome before changing the message.",
          );
        const now = this.now();
        const held = activeEditHold(item, now);
        if (held && held.holderId !== operation.holderId)
          throw new QueueStoreError("delivery_conflict", EDIT_HELD_MESSAGE);
        const heldSince = editHeldSince(item, operation.holderId, now);
        if (now - heldSince >= EDIT_HOLD_MAX_MS)
          throw new QueueStoreError(QUEUE_EDIT_HOLD_EXPIRED_CODE, EDIT_HOLD_EXPIRED_MESSAGE);
        item.editHold = {
          holderId: operation.holderId,
          heldSince: new Date(heldSince).toISOString(),
          expiresAt: new Date(now + EDIT_HOLD_MS).toISOString(),
        };
      }
      await this.commit(record);
      return record.snapshot;
    });
  }
}

function holdFailedSwitch(snapshot: QueueSnapshot, reason: string): void {
  delete snapshot.pendingProfileSwitch;
  snapshot.paused = true;
  clearImmediateRequests(snapshot);
  snapshot.deliveryError = reason.slice(0, 4000);
}

function apply(
  record: QueueRecord,
  operation: Exclude<QueueOperation, QueueEditHoldOperation>,
  now: number,
  options?: QueueMutationOptions,
): void {
  const snapshot = record.snapshot;
  if (operation.kind === "reorder") {
    reorder(snapshot, operation);
    return;
  }
  if (operation.kind === "enqueue") {
    enqueue(record, operation, options);
    return;
  }
  if (operation.kind === "pause") {
    if (snapshot.revision !== operation.expectedRevision)
      throw new QueueStoreError(
        "revision_conflict",
        "The queue changed. Refresh before changing its pause state.",
      );
    snapshot.paused = operation.paused;
    if (operation.paused) clearImmediateRequests(snapshot);
    return;
  }
  if (operation.kind === "set_review") {
    setReview(snapshot, operation, options?.reviewScope);
    return;
  }
  const item = snapshot.items.find((candidate) => candidate.id === operation.messageId);
  if (!item) throw new QueueStoreError("missing", "The queued message no longer exists.");
  if (item.revision !== operation.expectedRevision)
    throw new QueueStoreError(
      "revision_conflict",
      "The queued message changed. Review the current version.",
    );
  if (operation.kind === "resolve") {
    resolveAttempt(record, item, operation.action);
    return;
  }
  if (item.delivery.status !== "queued")
    throw new QueueStoreError(
      "delivery_conflict",
      "Delivery has already been attempted. Resolve its outcome before changing the message.",
    );
  if (operation.kind === "delete") {
    removeQueued(record, item, now, options?.recordRemoval === true);
    return;
  }
  if (operation.kind === "set_private") {
    // The revision moves, so an excerpt the agent already saw no longer lets it take the message.
    item.review = { ...item.review, private: operation.private };
    delete item.review.previewedRevision;
    item.revision += 1;
    return;
  }
  if (operation.kind === "send_now") {
    // Sending the unedited text would lose the edit. The editor saves first, which releases it.
    if (activeEditHold(item, now))
      throw new QueueStoreError("delivery_conflict", EDIT_HELD_MESSAGE);
    if (snapshot.items.some((entry) => entry.delivery.status !== "queued" || entry.sendNow))
      throw new QueueStoreError(
        "delivery_conflict",
        "Resolve pending delivery before sending another message now.",
      );
    item.sendNow = { expectedTurnId: operation.expectedTurnId };
    item.revision += 1;
    snapshot.items = [item, ...snapshot.items.filter((entry) => entry.id !== item.id)];
    return;
  }
  editContent(item, operation, options?.composed === true);
}

function editContent(
  item: QueueItem,
  operation: Extract<QueueOperation, { kind: "edit" }>,
  byOwner: boolean,
): void {
  assertContent(operation);
  item.text = operation.text;
  item.attachments = operation.attachments;
  item.context = operation.context;
  // Words another client wrote are no longer the owner's own.
  if (item.review && !byOwner) delete item.review.composed;
  // Submitting the edit releases its hold in the same commit.
  delete item.editHold;
  item.revision += 1;
}

/** The owner's Retry or Discard on a failed or unconfirmed attempt. */
function resolveAttempt(record: QueueRecord, item: QueueItem, action: "retry" | "discard"): void {
  const resolvable = item.delivery.status === "uncertain" || item.delivery.status === "failed";
  if (!resolvable)
    throw new QueueStoreError(
      "delivery_conflict",
      "Only failed or uncertain attempts can be resolved.",
    );
  if (!record.resolved?.includes(item.id)) record.resolved = [...(record.resolved ?? []), item.id];
  if (action === "discard") {
    record.snapshot.items = record.snapshot.items.filter((candidate) => candidate.id !== item.id);
    return;
  }
  item.delivery = { status: "queued" };
  delete item.sendNow;
  item.revision += 1;
}

function removeQueued(record: QueueRecord, item: QueueItem, now: number, note: boolean): void {
  record.snapshot.items = record.snapshot.items.filter((candidate) => candidate.id !== item.id);
  // After a retry the message may already be with its thread, so this is not a clean removal.
  if (!note || record.resolved?.includes(item.id)) return;
  record.removed = [
    ...(record.removed ?? []).filter((entry) => entry.messageId !== item.id),
    { messageId: item.id, removedAt: new Date(now).toISOString() },
  ];
}

const OPERATION_PROOF_LIMIT = 500_000;

/**
 * Whether the saved receipts prove that `messageId` left the queue by a plain delete, with no
 * retry or discard of an attempt before it. A receipt keeps only its operation's hash, so each
 * candidate operation is rebuilt and compared. Only receipts after the message's own enqueue can
 * name it. Too many candidates proves nothing.
 */
function provesPlainDelete(record: QueueRecord, messageId: string): boolean {
  if (record.resolved?.includes(messageId)) return false;
  // An answer is queued under its own message ID; without that receipt, every one is searched.
  const queuedAt = record.receipts.findIndex((receipt) => receipt.operationId === messageId);
  const receipts = record.receipts.slice(queuedAt + 1);
  // An operation names a message revision below the queue revision its receipt recorded.
  const candidates = receipts.reduce((sum, receipt) => sum + receipt.revision * 3, 0);
  if (candidates > OPERATION_PROOF_LIMIT) return false;
  const hash = (operation: QueueOperation) =>
    createHash("sha256")
      .update(JSON.stringify(OperationSchema.parse(operation)))
      .digest("hex");
  let deleted = false;
  for (const { operationId, fingerprint, revision } of receipts) {
    for (let expectedRevision = 0; expectedRevision < revision; expectedRevision += 1) {
      const target = { operationId, messageId, expectedRevision };
      if (hash({ kind: "resolve", ...target, action: "retry" }) === fingerprint) return false;
      if (hash({ kind: "resolve", ...target, action: "discard" }) === fingerprint) return false;
      if (hash({ kind: "delete", ...target }) === fingerprint) deleted = true;
    }
  }
  return deleted;
}

/** Only for a message that was never handed to a provider. */
function forgetMessage(record: QueueRecord, messageId: string): void {
  record.messageIds = record.messageIds.filter((id) => id !== messageId);
  record.receipts = record.receipts.filter((receipt) => receipt.operationId !== messageId);
}

function enqueue(
  record: QueueRecord,
  operation: Extract<QueueOperation, { kind: "enqueue" }>,
  options?: QueueMutationOptions,
): void {
  const snapshot = record.snapshot;
  if (record.messageIds.includes(operation.messageId))
    throw new QueueStoreError("message_conflict", "This message ID has already been used.");
  if (snapshot.items.length >= 100) throw new QueueStoreError("full", "The queue is full.");
  assertContent(operation);
  const created: QueueItem = {
    id: operation.messageId,
    text: operation.text,
    attachments: operation.attachments,
    ...(operation.context ? { context: operation.context } : {}),
    revision: options?.revisionFromQueue ? snapshot.revision : 0,
    createdAt: new Date().toISOString(),
    delivery: { status: "queued" },
    ...(options?.composed ? { review: { composed: true } } : {}),
  };
  if (options?.insertAtFront) {
    snapshot.items.splice(frontInsertIndex(snapshot.items), 0, created);
  } else {
    snapshot.items.push(created);
  }
  record.messageIds.push(operation.messageId);
}

function setReview(
  snapshot: QueueSnapshot,
  operation: Extract<QueueOperation, { kind: "set_review" }>,
  scope: QueueReviewScope | undefined,
): void {
  if (snapshot.revision !== operation.expectedRevision)
    throw new QueueStoreError(
      "revision_conflict",
      "The queue changed. Refresh before changing queue review.",
    );
  const pickups = snapshot.review?.pickups;
  if (!operation.enabled) {
    snapshot.review = { enabled: false, ...(pickups ? { pickups } : {}) };
    return;
  }
  if (!scope)
    throw new QueueStoreError(
      "delivery_conflict",
      "Open the thread before turning on queue review, so it can be tied to its account.",
    );
  snapshot.review = {
    enabled: true,
    provider: scope.provider,
    ...(scope.profileId ? { profileId: scope.profileId } : {}),
    ...(pickups ? { pickups } : {}),
  };
}

function frontInsertIndex(items: readonly QueueItem[]): number {
  let index = 0;
  while (index < items.length) {
    const existing = items[index]!;
    if (existing.delivery.status === "queued" && !existing.sendNow) break;
    index += 1;
  }
  return index;
}

function clearImmediateRequests(snapshot: QueueSnapshot): void {
  for (const item of snapshot.items) {
    if (item.sendNow) {
      delete item.sendNow;
      item.revision += 1;
    }
  }
}

function reorder(
  snapshot: QueueSnapshot,
  operation: Extract<QueueOperation, { kind: "reorder" }>,
): void {
  if (snapshot.revision !== operation.expectedRevision)
    throw new QueueStoreError("revision_conflict", "The queue changed. Review its current order.");
  if (snapshot.items.some((item) => item.delivery.status !== "queued"))
    throw new QueueStoreError("delivery_conflict", "Resolve pending delivery before reordering.");
  const byId = new Map(snapshot.items.map((item) => [item.id, item]));
  const uniqueIds = new Set(operation.messageIds);
  const sameMembers =
    uniqueIds.size === operation.messageIds.length && uniqueIds.size === byId.size;
  if (!sameMembers)
    throw new QueueStoreError(
      "message_conflict",
      "Reordering must include each queued message once.",
    );
  snapshot.items = operation.messageIds.map((id) => {
    const item = byId.get(id);
    if (!item)
      throw new QueueStoreError("message_conflict", "Reordering contains an unknown message.");
    return item;
  });
}

function assertContent(content: Pick<QueueItem, "text" | "attachments" | "context">): void {
  const hasContent =
    content.text.trim().length > 0 ||
    content.attachments.length > 0 ||
    (content.context?.length ?? 0) > 0;
  if (!hasContent) throw new QueueStoreError("missing", "A message needs text or attachments.");
}
