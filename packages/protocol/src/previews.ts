import { z } from "zod";

/**
 * Previews gallery: artifacts agents publish while they work, the owner's ratings,
 * variant picks and annotations on them. Every version is an immutable snapshot, so
 * feedback always refers to what the owner actually saw.
 */

/** Unguessable version token. It doubles as the capability in snapshot and viewer URLs. */
export const PreviewVersionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

// COMPAT(previewModels): "model" (.glb/.gltf) added 2027-01-01; gated on CLIENT_CAPS.previewModels.
export const PreviewKindSchema = z.enum(["web", "deck", "image", "pdf", "url", "model"]);
export type PreviewKind = z.infer<typeof PreviewKindSchema>;

const RectSchema = z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() });
const SizeSchema = z.object({ w: z.number(), h: z.number() });

/**
 * Where on the page an annotation points. Reported by the previewed page, which is
 * agent-authored, so every field is untrusted display data.
 */
export const PreviewSelectionSchema = z.object({
  kind: z.enum(["element", "region", "page"]),
  selector: z.string().max(300).optional(),
  text: z.string().max(500).optional(),
  tag: z.string().max(40).optional(),
  rect: RectSchema.optional(),
  viewport: SizeSchema.optional(),
  scroll: z.object({ x: z.number(), y: z.number() }).optional(),
  url: z.string().max(2000).optional(),
  devicePixelRatio: z.number().optional(),
});
export type PreviewSelection = z.infer<typeof PreviewSelectionSchema>;

export const PreviewAnnotationSchema = z.object({
  id: z.string().uuid(),
  createdAt: z.string().datetime(),
  comment: z.string().max(4000),
  rating: z.number().int().min(1).max(5).optional(),
  selection: PreviewSelectionSchema.optional(),
  /** queued: handed to the authoring thread's durable queue. stored: kept with the version only. */
  delivery: z.enum(["queued", "stored"]),
});
export type PreviewAnnotation = z.infer<typeof PreviewAnnotationSchema>;

export const PreviewVersionSchema = z.object({
  id: PreviewVersionIdSchema,
  lineage: z.string().min(1).max(120),
  number: z.number().int().positive(),
  title: z.string().min(1).max(200),
  // COMPAT(artifactsV2): added December 2026; optional short summary for artifacts and live preview rows.
  description: z.string().max(500).optional(),
  kind: PreviewKindSchema,
  createdAt: z.string().datetime(),
  note: z.string().max(2000).optional(),
  agentId: z.string(),
  agentTitle: z.string().max(200).optional(),
  workspaceId: z.string().optional(),
  /** Entry file inside the frozen snapshot. Absent for url versions. */
  entry: z.string().max(500).optional(),
  /** Present for url versions: a live page, not a frozen copy. */
  liveUrl: z.string().max(2000).optional(),
  sizeBytes: z.number().int().nonnegative(),
  hasThumbnail: z.boolean(),
  variantSetId: z.string().max(160).optional(),
  variantLabel: z.string().max(80).optional(),
  rating: z.number().int().min(1).max(5).nullable(),
  approved: z.boolean(),
  annotations: z.array(PreviewAnnotationSchema),
  // COMPAT(artifactsArchive): added 2027-01-01; non-destructive archive timestamp; older apps ignore it.
  archivedAt: z.string().datetime().optional(),
});
export type PreviewVersion = z.infer<typeof PreviewVersionSchema>;

export const PreviewVariantSetSchema = z.object({
  id: z.string().max(160),
  title: z.string().max(200),
  versionIds: z.array(PreviewVersionIdSchema),
  winnerVersionId: PreviewVersionIdSchema.nullable(),
  reason: z.string().max(2000).nullable(),
  pickedAt: z.string().datetime().nullable(),
});
export type PreviewVariantSet = z.infer<typeof PreviewVariantSetSchema>;

export const PreviewGallerySchema = z.object({
  /** Increases on every change, so clients can skip stale refreshes. */
  revision: z.number().int().nonnegative(),
  versions: z.array(PreviewVersionSchema),
  variantSets: z.array(PreviewVariantSetSchema),
});
export type PreviewGallery = z.infer<typeof PreviewGallerySchema>;

// ---- Agent tools -----------------------------------------------------------------------

export const PublishPreviewSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().max(500).optional(),
    kind: PreviewKindSchema,
    lineage: z.string().trim().min(1).max(120),
    path: z.string().max(4000).optional(),
    entry: z.string().max(500).optional(),
    url: z.string().max(2000).optional(),
    thumbnailPath: z.string().max(4000).optional(),
    note: z.string().max(2000).optional(),
    variantSet: z
      .object({
        key: z.string().trim().min(1).max(120),
        title: z.string().trim().min(1).max(200).optional(),
        label: z.string().trim().min(1).max(80),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PublishPreviewInput = z.infer<typeof PublishPreviewSchema>;

export const GetPreviewFeedbackSchema = z
  .object({
    lineage: z.string().trim().min(1).max(120).optional(),
    versionId: PreviewVersionIdSchema.optional(),
  })
  .strict();
export type GetPreviewFeedbackInput = z.infer<typeof GetPreviewFeedbackSchema>;

export const RemoveArtifactSchema = z
  .object({
    versionId: PreviewVersionIdSchema.optional().describe("Remove one specific version."),
    lineage: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe("Remove every version of an artifact by its lineage key."),
    url: z
      .string()
      .trim()
      .max(2000)
      .optional()
      .describe("Remove a live preview entry matching this URL or origin."),
  })
  .strict();
export type RemoveArtifactInput = z.infer<typeof RemoveArtifactSchema>;

export const ClearArtifactsSchema = z
  .object({
    scope: z
      .enum(["thread", "workspace"])
      .optional()
      .describe("Whether to clear artifacts from this thread (default) or the whole workspace."),
    olderThanHours: z
      .number()
      .nonnegative()
      .optional()
      .describe("Only remove artifacts older than this many hours."),
    includeLiveUrls: z
      .boolean()
      .optional()
      .describe("Also remove live preview URL entries (default false)."),
  })
  .strict();
export type ClearArtifactsInput = z.infer<typeof ClearArtifactsSchema>;

// ---- Client requests -------------------------------------------------------------------

// COMPAT(previewRetire): added December 2026; optional capacity summary published by the broker.
export const PreviewBrokerCapacitySchema = z.object({
  active: z.number().int().nonnegative(),
  activeLimit: z.number().int().positive(),
  stopped: z.number().int().nonnegative(),
  stoppedLimit: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type PreviewBrokerCapacity = z.infer<typeof PreviewBrokerCapacitySchema>;

// COMPAT(previewRetire): added December 2026; broker reservations whose workspace is archived or absent.
export const OrphanedPreviewReservationSchema = z.object({
  workspaceId: z.string(),
  service: z.string(),
  origin: z.string().nullable().optional(),
  state: z.string(),
  stopReason: z.string().nullable().optional(),
  stoppedAt: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
});
export type OrphanedPreviewReservation = z.infer<typeof OrphanedPreviewReservationSchema>;

export const PreviewsListRequestSchema = z.object({
  type: z.literal("previews.list.request"),
  requestId: z.string(),
  /**
   * The thread whose card is asking. The daemon returns only previews published in that
   * thread's workspace. Without it the daemon returns nothing unless scope is "globalLiveUrls".
   */
  agentId: z.string().optional(),
  // COMPAT(artifactsV2): added December 2026; sent only when server advertises artifactsV2.
  scope: z.enum(["workspace", "globalLiveUrls"]).optional(),
});

export const PreviewsListResponseSchema = z.object({
  type: z.literal("previews.list.response"),
  payload: z.object({
    requestId: z.string(),
    gallery: PreviewGallerySchema.nullable(),
    // COMPAT(previewRetire): added December 2026; optional broker capability, slot counts and orphaned reservations.
    brokerSupportsRetire: z.boolean().optional(),
    brokerCapacity: PreviewBrokerCapacitySchema.optional(),
    orphanedReservations: z.array(OrphanedPreviewReservationSchema).optional(),
    error: z.string().nullable(),
  }),
});

export const PreviewsActionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("rate"),
    versionId: PreviewVersionIdSchema,
    rating: z.number().int().min(1).max(5).nullable(),
  }),
  z.object({
    kind: z.literal("approve"),
    versionId: PreviewVersionIdSchema,
    approved: z.boolean(),
  }),
  z.object({
    kind: z.literal("pick"),
    variantSetId: z.string().max(160),
    winnerVersionId: PreviewVersionIdSchema.nullable(),
    reason: z.string().max(2000).optional(),
  }),
  z.object({ kind: z.literal("remove"), versionId: PreviewVersionIdSchema }),
  // COMPAT(artifactsV2): added December 2026; sent only when server advertises artifactsV2.
  // COMPAT(previewsGlobalDelete): optional versionId disambiguates global lineage deletion across workspaces.
  z.object({
    kind: z.literal("removeLineage"),
    lineage: z.string().min(1).max(120),
    versionId: PreviewVersionIdSchema.optional(),
  }),
  z.object({
    kind: z.literal("clear"),
    scope: z.enum(["thread", "workspace"]),
    olderThanHours: z.number().nonnegative().optional(),
    includeLiveUrls: z.boolean().optional(),
  }),
  // COMPAT(artifactsArchive): added 2027-01-01; sent only when server advertises artifactsArchive.
  z.object({
    kind: z.literal("archive"),
    scope: z.enum(["thread", "workspace", "lineage", "version"]),
    lineage: z.string().min(1).max(120).optional(),
    versionId: PreviewVersionIdSchema.optional(),
    archived: z.boolean(),
    includeLiveUrls: z.boolean().optional(),
  }),
  /** Mint a one-time ticket that pairs the owner's browser with the review frame. */
  z.object({ kind: z.literal("ticket") }),
]);
export type PreviewsAction = z.infer<typeof PreviewsActionSchema>;

export const PreviewsActionRequestSchema = z.object({
  type: z.literal("previews.action.request"),
  requestId: z.string(),
  /** The thread whose card is acting. Omitted only for global owner deletes (`scope: "global"`). */
  agentId: z.string().optional(),
  // COMPAT(previewsGlobalDelete): added December 2026; sent only when server advertises previewsGlobalDelete.
  scope: z.enum(["workspace", "global"]).optional(),
  action: PreviewsActionSchema,
});

export const PreviewsActionResponseSchema = z.object({
  type: z.literal("previews.action.response"),
  payload: z.object({
    requestId: z.string(),
    gallery: PreviewGallerySchema.nullable(),
    /** Present only for the ticket action. Single use, short lived. */
    ticket: z.string().optional(),
    error: z.string().nullable(),
  }),
});

/**
 * Sent when the gallery changes: to sockets that subscribed to the `previews.changed` session
 * event, and implicitly to clients without owned subscriptions.
 */
export const PreviewsChangedSchema = z.object({
  type: z.literal("previews.changed"),
  payload: z.object({
    revision: z.number().int().nonnegative(),
    subscriptionId: z.string().optional(),
  }),
});
