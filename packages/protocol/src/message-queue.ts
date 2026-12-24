import { z } from "zod";
import { ContextAttachmentWireSchema } from "./agent-attachments.js";

export const QueueIdSchema = z.string().min(1).max(200);
export const QueueDeliverySchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("queued") }),
  z.object({ status: z.literal("dispatching"), attemptId: QueueIdSchema, startedAt: z.string() }),
  z.object({
    status: z.literal("uncertain"),
    attemptId: QueueIdSchema,
    startedAt: z.string(),
    reason: z.string(),
  }),
  z.object({ status: z.literal("failed"), attemptId: QueueIdSchema, reason: z.string() }),
]);
export const QueueAttachmentSchema = z.object({
  kind: z.enum(["image", "file"]).optional(),
  id: QueueIdSchema,
  fileName: z.string().max(500),
  mimeType: z.string().max(200),
  size: z
    .number()
    .int()
    .nonnegative()
    .max(25 * 1024 * 1024),
});
export const QueueContentSchema = z.object({
  text: z.string().max(200_000),
  context: z.array(ContextAttachmentWireSchema).max(32).optional(),
  attachments: z.array(QueueAttachmentSchema).max(32),
});
// COMPAT(messageQueueReview): added 2026-12-23, retain until the client floor includes it.
/** Where a queued message stands with queue review. Absent on a message that cannot be reviewed. */
export const QueueItemReviewSchema = z.object({
  /** The owner wrote this message in the app's composer. Only such messages can be reviewed. */
  composed: z.boolean().optional(),
  /** The owner keeps this message out of review; the agent sees it only when it is delivered. */
  private: z.boolean().optional(),
  /** The item revision whose excerpt the agent was last shown. */
  previewedRevision: z.number().int().nonnegative().optional(),
});
/** One message the agent took into its running turn through queue review. */
export const QueuePickupReceiptSchema = z.object({
  messageId: QueueIdSchema,
  excerpt: z.string().max(400),
  reason: z.string().max(500),
  acceptedAt: z.string(),
  turnId: z.string().nullable(),
});
/** How many pickup receipts a snapshot keeps. */
export const QUEUE_PICKUP_RECEIPT_LIMIT = 20;
export const QueueItemSchema = QueueContentSchema.extend({
  id: QueueIdSchema,
  revision: z.number().int().nonnegative(),
  createdAt: z.string(),
  delivery: QueueDeliverySchema,
  sendNow: z.object({ expectedTurnId: z.string().nullable() }).optional(),
  // COMPAT(messageQueueEditHold): added 2026-11-27, retain until the client floor includes it.
  // An editor holds the item from delivery until expiresAt; an expired hold is absent.
  // heldSince marks the holder's first hold; the daemon stops renewing 30 minutes after it.
  editHold: z
    .object({ holderId: QueueIdSchema, expiresAt: z.string(), heldSince: z.string().optional() })
    .optional(),
  // COMPAT(messageQueueReview): added 2026-12-23, retain until the client floor includes it.
  review: QueueItemReviewSchema.optional(),
});
export const QueueSnapshotSchema = z.object({
  agentId: QueueIdSchema,
  revision: z.number().int().nonnegative(),
  paused: z.boolean(),
  pendingProfileSwitch: z
    .object({ id: QueueIdSchema, provider: z.string(), profileId: z.string().optional() })
    .optional(),
  items: z.array(QueueItemSchema).max(100),
  deliveryError: z.string().max(4000).optional(),
  // COMPAT(messageQueueReview): added 2026-12-23, retain until the client floor includes it.
  // Queue review is off unless the owner turned it on for this thread. It is tied to the
  // account that was running then, and stops applying once the thread runs on another.
  review: z
    .object({
      enabled: z.boolean(),
      provider: z.string().optional(),
      profileId: z.string().optional(),
      pickups: z.array(QueuePickupReceiptSchema).max(QUEUE_PICKUP_RECEIPT_LIMIT).optional(),
    })
    .optional(),
});
/** Operations that change queued content or order; the app's outbox persists only these. */
export const QueueChangeOperationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("send_now"),
    operationId: QueueIdSchema,
    messageId: QueueIdSchema,
    expectedRevision: z.number().int().nonnegative(),
    expectedTurnId: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("reorder"),
    operationId: QueueIdSchema,
    messageIds: z.array(QueueIdSchema).max(100),
    expectedRevision: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("resolve"),
    operationId: QueueIdSchema,
    messageId: QueueIdSchema,
    expectedRevision: z.number().int().nonnegative(),
    action: z.enum(["retry", "discard"]),
  }),
  QueueContentSchema.extend({
    kind: z.literal("enqueue"),
    operationId: QueueIdSchema,
    messageId: QueueIdSchema,
  }),
  QueueContentSchema.extend({
    kind: z.literal("edit"),
    operationId: QueueIdSchema,
    messageId: QueueIdSchema,
    expectedRevision: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("delete"),
    operationId: QueueIdSchema,
    messageId: QueueIdSchema,
    expectedRevision: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("pause"),
    operationId: QueueIdSchema,
    paused: z.boolean(),
    expectedRevision: z.number().int().nonnegative(),
  }),
]);
// COMPAT(messageQueueEditHold): added 2026-11-27, remove gate after 2027-05-27. Send only to
// daemons advertising features.messageQueueEditHold; older daemons reject these kinds.
/**
 * Queue mutation error code for a renewal refused because the holder has held the message for
 * the daemon's maximum. COMPAT(messageQueueEditHold): added 2026-11-27 with the feature.
 */
export const QUEUE_EDIT_HOLD_EXPIRED_CODE = "edit_hold_expired";

export const QueueEditHoldOperationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("hold_edit"),
    operationId: QueueIdSchema,
    messageId: QueueIdSchema,
    expectedRevision: z.number().int().nonnegative(),
    holderId: QueueIdSchema,
  }),
  z.object({
    kind: z.literal("release_edit"),
    operationId: QueueIdSchema,
    messageId: QueueIdSchema,
    holderId: QueueIdSchema,
  }),
]);
// COMPAT(messageQueueReview): added 2026-12-23, remove gate after 2027-06-23. Send only to
// daemons advertising features.messageQueueReview; older daemons reject these kinds.
export const QueueReviewOperationSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("set_review"),
    operationId: QueueIdSchema,
    enabled: z.boolean(),
    expectedRevision: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("set_private"),
    operationId: QueueIdSchema,
    messageId: QueueIdSchema,
    expectedRevision: z.number().int().nonnegative(),
    private: z.boolean(),
  }),
]);
export const QueueOperationSchema = z.discriminatedUnion("kind", [
  ...QueueChangeOperationSchema.options,
  ...QueueEditHoldOperationSchema.options,
  ...QueueReviewOperationSchema.options,
]);

export type QueueChangeOperation = z.infer<typeof QueueChangeOperationSchema>;
export type QueueEditHoldOperation = z.infer<typeof QueueEditHoldOperationSchema>;
export type QueueReviewOperation = z.infer<typeof QueueReviewOperationSchema>;
export type QueuePickupReceipt = z.infer<typeof QueuePickupReceiptSchema>;
export type QueueOperation = z.infer<typeof QueueOperationSchema>;
export type QueueSnapshot = z.infer<typeof QueueSnapshotSchema>;
export type QueueItem = z.infer<typeof QueueItemSchema>;

export const QueueReadRequestSchema = z.object({
  type: z.literal("agent.queue.read.request"),
  agentId: QueueIdSchema,
  requestId: z.string(),
});
export const QueueMutateRequestSchema = z.object({
  type: z.literal("agent.queue.mutate.request"),
  agentId: QueueIdSchema,
  operation: QueueOperationSchema,
  requestId: z.string(),
});
export const QueueSubscribeRequestSchema = z.object({
  type: z.literal("agent.queue.subscribe.request"),
  agentId: QueueIdSchema,
  subscribed: z.boolean(),
  requestId: z.string(),
});
const QueueResultSchema = z.object({
  agentId: QueueIdSchema,
  requestId: z.string(),
  snapshot: QueueSnapshotSchema.nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});
export const QueueReadResponseSchema = z.object({
  type: z.literal("agent.queue.read.response"),
  payload: QueueResultSchema,
});
export const QueueMutateResponseSchema = z.object({
  type: z.literal("agent.queue.mutate.response"),
  payload: QueueResultSchema,
});
export const QueueSubscribeResponseSchema = z.object({
  type: z.literal("agent.queue.subscribe.response"),
  payload: QueueResultSchema,
});
export const QueueChangedSchema = z.object({
  type: z.literal("agent.queue.changed"),
  payload: QueueSnapshotSchema.extend({ subscriptionId: z.string().optional() }),
});

export type QueueAttachment = z.infer<typeof QueueContentSchema>["attachments"][number];

export const QueueAttachmentGetRequestSchema = z.object({
  type: z.literal("agent.queue.attachment.get.request"),
  agentId: QueueIdSchema,
  messageId: QueueIdSchema,
  attachmentId: QueueIdSchema,
  download: z.boolean().optional(),
  requestId: z.string(),
});
export const QueueAttachmentGetResponseSchema = z.object({
  type: z.literal("agent.queue.attachment.get.response"),
  payload: z.object({
    requestId: z.string(),
    file: z
      .object({
        attachment: QueueAttachmentSchema,
        cwd: z.string(),
        path: z.string(),
        downloadToken: z.string().optional(),
      })
      .nullable(),
    error: z.object({ code: z.string(), message: z.string() }).nullable(),
  }),
});

export const QueuePresentationSchema = QueueContentSchema.omit({ text: true });
export type QueuePresentation = z.infer<typeof QueuePresentationSchema>;
export const QueueAcceptedMessageSchema = z.object({
  item: QueueItemSchema,
  turnId: z.string().nullable(),
  acceptedAt: z.string(),
  providerMessageId: z.string().optional(),
});
export type QueueAcceptedMessage = z.infer<typeof QueueAcceptedMessageSchema>;
