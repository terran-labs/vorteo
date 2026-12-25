import type {
  ProviderResetResult,
  ProviderResetOutcome,
  ProviderResetView,
} from "@getpaseo/protocol/provider-reset";

/** A reset/configuration refresh invalidates the read that authorized this review. */
export async function prepareResetForView(
  viewed: ProviderResetView,
  readCurrent: () => ProviderResetView | undefined,
  prepare: () => Promise<{ view: ProviderResetView }>,
): Promise<ProviderResetView | null> {
  const result = await prepare();
  return readCurrent() === viewed ? result.view : null;
}

const outcomeCopy: Record<ProviderResetOutcome, string> = {
  reset: "Reset applied.",
  alreadyRedeemed: "This operation was already redeemed. No additional credit was spent.",
  noCredit: "The provider reports no available reset credit.",
  nothingToReset: "The provider reports nothing to reset. No reset was applied.",
};

/** What the reset did to the threads the account held. Hosts that do not say get no claim. */
function threadsNotice({ threads }: ProviderResetResult): string | null {
  if (!threads) return null;
  const { waiting, continuing } = threads;
  if (waiting === 0) return "No threads were waiting on this account.";
  const subject = waiting === 1 ? "1 waiting thread" : `${waiting} waiting threads`;
  if (continuing >= waiting)
    return `${subject} will continue on ${waiting === 1 ? "its" : "their"} own.`;
  if (continuing === 0)
    return `${subject} ${waiting === 1 ? "is" : "are"} unlocked. Resume when you are ready.`;
  return `${subject} unlocked: ${continuing} will continue without you, ${waiting - continuing} when you resume.`;
}

/** The known result. Numbers that are still on their way never make a finished reset look failed. */
export function resetResultNotice(result: ProviderResetResult): string {
  return [
    outcomeCopy[result.outcome],
    result.balancesPending ? "Exact usage numbers will follow shortly." : null,
    result.refreshError ?? threadsNotice(result),
  ]
    .filter(Boolean)
    .join(" ");
}
