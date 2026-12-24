import { AgentManagerShuttingDownError, QuotaLatchError } from "../../agent/agent-manager.js";
import { QuotaReserveAdmissionError } from "../../agent/quota-reserve/admission.js";

/** Refusals that end by themselves: a slot frees up, usage resets or a restart is over. */
const ROOM_CODES: ReadonlySet<string> = new Set([
  "worker-limit",
  "worker-account-unavailable",
  "quota-exhausted",
  "profile-route-hold",
  "account_order_hold",
  "restart_hold",
]);

/** The turn-start check throws this as a plain error, with no code to read. */
const WORKER_LIMIT_MESSAGE = "Worker limit reached.";

/**
 * Whether the daemon refused only for now. A signed-out account is not among these: it waits for
 * the owner, so the step fails and says why.
 */
export function isNoRoomYet(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof AgentManagerShuttingDownError || error instanceof QuotaLatchError) {
    return true;
  }
  if (error instanceof QuotaReserveAdmissionError) {
    return error.reason === "cruise" || error.reason === "usage_unavailable";
  }
  if ("code" in error && typeof error.code === "string" && ROOM_CODES.has(error.code)) return true;
  if (error.message.startsWith(WORKER_LIMIT_MESSAGE)) return true;
  // A turn that could not start reports the refusal as its cause.
  return isNoRoomYet(error.cause);
}
