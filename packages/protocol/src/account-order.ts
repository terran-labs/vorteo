import { z } from "zod";

/**
 * The owner's account order: the accounts that threads move along, first to last, when the
 * account they run on is about to run out. A thread moves only to rows of its own provider.
 *
 * There is one order for the installation: Settings > Accounts orders provider families and the
 * accounts within each, and each daemon reads it from its accounts' projected `order`. Whether
 * threads move comes from the shared `accountOrderMoves` setting. The order is never stored or
 * sent on its own; this shape is what the move rule judges.
 */

export const ACCOUNT_ORDER_VERSION = 1;

/** An installation has a handful of accounts; the account quota policy allows the same count. */
export const ACCOUNT_ORDER_MAX_ROWS = 64;

/**
 * What happens when no row in the order has room. COMPAT(accountOrderMoves): both values stay
 * readable, because an earlier build stored "ask"; this release waits in either case and never
 * rewrites a stored value.
 */
export const ACCOUNT_ORDER_AFTER_LAST_CHOICES = ["ask", "wait"] as const;
export type AccountOrderAfterLastChoice = (typeof ACCOUNT_ORDER_AFTER_LAST_CHOICES)[number];

export interface AccountOrder {
  version: typeof ACCOUNT_ORDER_VERSION;
  /** The "Move threads in order" switch. Off keeps the order but moves nothing. */
  enabled: boolean;
  /** Local provider ids, first to last. */
  rows: Array<{ account: string }>;
  afterLast: AccountOrderAfterLastChoice;
}

/*
 * COMPAT(accountOrderStatus): added 2026-12-09, retain until 2027-06-09. What the move rule
 * sees for each row of the order right now. Only daemons advertising `accountOrderStatus`
 * answer; older clients never send it, and a client facing an older daemon estimates instead.
 */

/**
 * Why a row can or cannot take a moved thread now, in the move rule's own terms. Clients show
 * an unknown later reason as "not eligible" rather than refusing the reply.
 * - room: measured subscription headroom for the model; a moved thread can arrive.
 * - low / out: the window that limits the model has 1% or less left, or is used up.
 * - floor: the window that limits the model is at or below the floor the owner set for this
 *   connection, so automatic work leaves it and nothing is placed on it; usage is still left.
 * - resets-soon: limited, but its own reset is within 15 minutes, so threads on it wait there.
 * - unmeasured: no fresh, complete reading for the model, or the reading shows no plan.
 * - model: the account does not offer this exact model.
 * - route: the reading shows a plan other than Pro or Max, or extra usage on.
 * - not-ready: disabled, signed out, or not available on this host.
 * - unsupported: the mover never moves threads onto this kind of account: another family, a
 *   setup-token sign-in, a custom command or an address other than Anthropic's.
 * - missing: the reference names no account on this host.
 */
export const ACCOUNT_ORDER_ROW_REASONS = [
  "room",
  "low",
  "out",
  "floor",
  "resets-soon",
  "unmeasured",
  "model",
  "route",
  "not-ready",
  "unsupported",
  "missing",
] as const;
export type AccountOrderRowReason = (typeof ACCOUNT_ORDER_ROW_REASONS)[number];

export const AccountOrderRowStatusSchema = z.object({
  account: z.string(),
  /** This host's provider for the reference, or null when it names none here. */
  providerId: z.string().nullable(),
  /** The mover acts on this kind of account at all. */
  movable: z.boolean(),
  /** A thread could move onto this row now for the model judged. */
  eligible: z.boolean(),
  reason: z.string(),
  /**
   * COMPAT(accountOrderStatus): added 2026-12-12, optional. For `route`, what the judged usage
   * sample shows: `plan` (a plan other than Pro or Max) or `extra-usage` (extra usage on).
   * Absent from older daemons; clients then name no cause.
   */
  routeCause: z.string().optional(),
  /**
   * COMPAT(accountOrderFloor): added 2026-12-24, optional. The owner's floor for this connection,
   * in percent left, when one is set. Absent from older daemons and for a connection without one.
   */
  floorPct: z.number().int().min(0).max(100).optional(),
  /** The limiting window's remaining percent, when measured. */
  remainingPct: z.number().nullable(),
  /** When the limiting window or recorded stop resets, when known. */
  resetsAt: z.string().nullable(),
  /** Loaded ordinary threads on this account. */
  threads: z.number().int().nonnegative(),
  /** Of those elsewhere, threads that moved off this account and may not return before its reset. */
  heldOff: z.number().int().nonnegative(),
});
export type AccountOrderRowStatus = z.infer<typeof AccountOrderRowStatusSchema>;

export const AccountOrderStatusRequestSchema = z.object({
  type: z.literal("usage.account_order.status.request"),
  requestId: z.string(),
  /** The model to judge rows for; the daemon picks one when omitted. */
  model: z.string().optional(),
});

export const AccountOrderStatusResponseSchema = z.object({
  type: z.literal("usage.account_order.status.response"),
  payload: z.object({
    requestId: z.string(),
    /** False when no usable order is stored or it is switched off; rows are still described. */
    enabled: z.boolean(),
    /** The model the rows were judged for, or null when none could be chosen. */
    model: z.string().nullable(),
    rows: z.array(AccountOrderRowStatusSchema),
    /** The first row threads stay on: room, or limited with its reset within 15 minutes. */
    now: z.string().nullable(),
    /** Where a thread on `now` would move when it runs low: the first other eligible row. */
    next: z.string().nullable(),
  }),
});
export type AccountOrderStatus = Omit<
  z.infer<typeof AccountOrderStatusResponseSchema>["payload"],
  "requestId"
>;
