export class ProviderQuotaExhaustedError extends Error {
  readonly code = "quota_exhausted";
  constructor(message: string) {
    super(message);
    this.name = "ProviderQuotaExhaustedError";
  }
}

/**
 * The conversation row for a turn that stopped at a usage limit, as the daemon records it live:
 * `appendSystemErrorTimelineMessage` over `formatTurnFailedMessage` for a `quota_exhausted`
 * failure. Clients draw this row as the usage-limit line, so a rebuilt stop must match it.
 */
export function usageLimitStopRowText(error: string): string {
  return `[System Error] ${error.trim()}\n\ncode: quota_exhausted`;
}

export function isUsageLimitStopRowText(text: string): boolean {
  return text.startsWith("[System Error]") && /\bcode: quota_exhausted\b/.test(text);
}

/** Inspect terminal provider errors only. Assistant and tool output can quote the same words. */
export function isTransientProviderLimit(code: string | undefined, message: string): boolean {
  if (
    code === "quota_exhausted" ||
    code === "insufficient_quota" ||
    /\b(?:insufficient_quota|exceeded your current quota)\b/i.test(message)
  )
    return false;
  return (
    /^(?:provider_unavailable|429|rate[_ -]?limit(?:ed|[_ -]exceeded|[_ -]error)?|too_many_requests|resource_exhausted)$/i.test(
      code ?? "",
    ) ||
    /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+429|429(?=\s|:|$)|too many requests|rate[_ -]limit(?:ed|[_ -](?:reached|exceeded|error))?|resource_exhausted)\b/i.test(
      message,
    ) ||
    /\b(?:503|unavailable)\b.*\b(?:no capacity|overloaded|capacity exhausted)\b/is.test(message)
  );
}

export function providerStartFailureCode(error: unknown, message: string): string | undefined {
  if (error instanceof ProviderQuotaExhaustedError) return error.code;
  if (typeof error !== "object" || error === null) return undefined;
  const code = "code" in error ? String(error.code) : undefined;
  const status = "status" in error ? String(error.status) : undefined;
  return isTransientProviderLimit(code ?? status, message) ? "provider_unavailable" : undefined;
}

export function providerLimitReviewAt(
  message: string,
  resetsAt: string | undefined,
  now: number,
): string {
  const reset = Date.parse(resetsAt ?? "");
  const header =
    /\bretry-after:[ \t]*(\d{1,9}\b|[A-Z]{3}, \d{2} [A-Z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT)/i.exec(
      message,
    )?.[1];
  let after = now;
  if (header) after = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  return new Date(
    Math.max(now, Number.isFinite(after) ? after : now, Number.isFinite(reset) ? reset : now),
  ).toISOString();
}
