import { z } from "zod";

/**
 * Installation delivery mode. `reliable` serves the published static interface; `live` serves
 * the Expo web dev server from the Host's live checkout to the owner's browser. See
 * docs/live-dev-mode.md.
 */
export const LiveDevModeSchema = z.enum(["reliable", "live"]);
export type LiveDevMode = z.infer<typeof LiveDevModeSchema>;

export const LiveDevServerStateSchema = z.enum(["stopped", "starting", "ready", "failed"]);
export type LiveDevServerState = z.infer<typeof LiveDevServerStateSchema>;

/**
 * One thing live mode needs before the owner sees the live interface. The list is ordered: the
 * first requirement that is not met is the reason live mode is not serving. `id` is open, so a
 * newer coordinator can add requirements; clients show `label` and `detail` as given.
 */
export const LiveDevRequirementSchema = z.object({
  id: z.string(),
  label: z.string(),
  met: z.boolean(),
  /** Why it is not met and what would fix it; null when met or nothing more is known. */
  detail: z.string().nullable(),
});
export type LiveDevRequirement = z.infer<typeof LiveDevRequirementSchema>;

/** Owner-only status. Fields may be added; clients must ignore unknown ones. */
export const LiveDevStatusSchema = z.object({
  /** False when this installation cannot run live mode; `reason` says why. */
  available: z.boolean(),
  reason: z.string().nullable(),
  mode: LiveDevModeSchema,
  /** Opaque token for compare-and-set changes. */
  revision: z.string(),
  changedAt: z.string().datetime().nullable(),
  server: z.object({
    state: LiveDevServerStateSchema,
    detail: z.string().nullable(),
  }),
  checkout: z
    .object({
      path: z.string(),
      branch: z.string().nullable(),
      head: z.string().nullable(),
    })
    .nullable(),
  /** Absent from coordinators that predate the readiness list. */
  requirements: z.array(LiveDevRequirementSchema).optional(),
});
export type LiveDevStatus = z.infer<typeof LiveDevStatusSchema>;

export const LiveDevChangeSchema = z.strictObject({
  expectedRevision: z.string(),
  mode: LiveDevModeSchema,
});
export type LiveDevChange = z.infer<typeof LiveDevChangeSchema>;
