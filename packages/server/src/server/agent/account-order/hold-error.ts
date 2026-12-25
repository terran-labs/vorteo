/** What a sender is told when the owner's account order holds its turn. */
export const ACCOUNT_ORDER_HELD_MESSAGE =
  "Not sent: the account would bill paid usage and the thread is held.";

/** What a sender is told when the thread's connection is at the floor its owner set. */
export const ACCOUNT_ORDER_FLOOR_MESSAGE =
  "Not sent now: the thread's account is at the floor its owner set, so work Vorteo starts by itself waits there.";

/**
 * The reservation's check refused a turn: the thread is on an account the owner's order chose,
 * and that account's newest reading would bill paid usage; or ("floor") the turn is one the owner
 * did not start, and the thread's connection is at its owner's floor. Every caller turns it into
 * its existing "not now" path; nothing reaches the provider.
 */
export class AccountOrderHoldError extends Error {
  readonly code = "account_order_hold";

  constructor(
    readonly account: string,
    readonly billingCause: "plan" | "extra-usage" | "unknown" | "floor",
  ) {
    super(billingCause === "floor" ? ACCOUNT_ORDER_FLOOR_MESSAGE : ACCOUNT_ORDER_HELD_MESSAGE);
    this.name = "AccountOrderHoldError";
  }
}

export function isAccountOrderHoldError(error: unknown): error is AccountOrderHoldError {
  return error instanceof AccountOrderHoldError;
}
