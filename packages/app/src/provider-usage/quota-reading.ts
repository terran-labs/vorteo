import { formatAmount, formatPct, formatResetIn } from "./format";
import type {
  ProviderUsage,
  ProviderUsageBalance,
  ProviderUsageView,
  ProviderUsageWindow,
} from "./types";

/** How long a fetched reading stays fresh for React Query before a mount refetches it. */
export const PROVIDER_USAGE_STALE_TIME_MS = 5 * 60 * 1000;
/**
 * When a reading is labeled "Last known usage". Longer than the daemon cache plus one poll, so
 * a healthy cached reading never crosses it between refreshes.
 */
export const PROVIDER_USAGE_DISPLAY_STALE_MS = 10 * 60 * 1000;
/** Marks a window the daemon derived from the account's last usage-limit message. */
export const LIMIT_OBSERVATION_DETAIL_ID = "claude-limit-observation";

type ReadableWindow = ProviderUsageWindow & { remainingPct: number };

export interface NextReset {
  window: ReadableWindow;
  resetsAt: string;
}

function resetTime(window: ProviderUsageWindow): number | null {
  const time = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  return Number.isFinite(time) ? time : null;
}

/** Match the daemon's antigravityTargetGroup. An ambiguous model still considers both pools. */
function antigravityGroup(model?: string | null): ProviderUsageWindow["antigravityModelGroup"] {
  const id = model?.trim().toLowerCase();
  if (!id || /\borchestrator\b/.test(id)) return undefined;
  if (/^gemini(?:[-_./]|$)/.test(id)) return "gemini";
  if (/^(?:claude|gpt|o[134])(?:[-_./]|$)/.test(id)) return "third_party";
  return undefined;
}

/**
 * Which pool can stop work? Only explicit provider tags separate pools.
 *
 * Provider            Account summary              Model reading
 * Google              Gemini + shared              Selected pool + shared
 * Direct Claude       Shared, then family fallback Shared + selected family
 * Codex               Exclude code review          Same
 * Other providers     Ordinary windows             Same
 *
 * Without a shared Claude limit, familyOnlyAccountWindow selects the fallback family.
 * An unrecognized model keeps both Google pools. With no model, use Gemini alone plus shared.
 */
export function poolApplies(
  window: Pick<ProviderUsageWindow, "id" | "antigravityModelGroup" | "claudeModelFamily">,
  model?: string | null,
  fallbackFamily?: ClaudeModelFamily | null,
): boolean {
  if (window.id === "code_review") return false;
  if (window.claudeModelFamily && fallbackFamily !== undefined) {
    return window.claudeModelFamily === fallbackFamily;
  }
  if (!window.antigravityModelGroup) return true;
  const group = model?.trim() ? antigravityGroup(model) : "gemini";
  return !group || window.antigravityModelGroup === group;
}

/** Code review has a separate allowance and must not limit ordinary agent work. */
function readableWindows(
  usage: ProviderUsage | undefined,
  model?: string | null,
): ReadableWindow[] {
  if (!usage || usage.authRecovery || usage.status !== "available") return [];
  return usage.windows.filter(
    (window): window is ReadableWindow =>
      poolApplies(window, model) &&
      typeof window.remainingPct === "number" &&
      Number.isFinite(window.remainingPct) &&
      window.remainingPct >= 0 &&
      window.remainingPct <= 100,
  );
}

/** Earliest known reset first; a window without a reset time sorts last. */
function compareResets(left: ProviderUsageWindow, right: ProviderUsageWindow): number {
  const leftTime = resetTime(left) ?? Infinity;
  const rightTime = resetTime(right) ?? Infinity;
  if (leftTime === rightTime) return 0;
  return leftTime < rightTime ? -1 : 1;
}

function compareRemaining(left: ReadableWindow, right: ReadableWindow): number {
  return left.remainingPct - right.remainingPct || compareResets(left, right);
}

/** The window with the least left. On a tie, the one that resets soonest. */
export function limitingWindow(usage: ProviderUsage | undefined) {
  return readableWindows(usage).sort(compareRemaining)[0] ?? null;
}

export type ClaudeModelFamily = NonNullable<ProviderUsageWindow["claudeModelFamily"]>;

const CLAUDE_MODEL_FAMILIES: readonly ClaudeModelFamily[] = [
  "opus",
  "sonnet",
  "haiku",
  "fable",
  "mythos",
];

/** What the model-limit rule needs to know about a window, whatever its shape. */
export interface ModelLimitFacts {
  family: ClaudeModelFamily | null | undefined;
  /** Percent left. */
  left: number;
  resetsAt: string | null | undefined;
}

export interface ModelLimitSplit<Window> {
  /** The windows that limit the whole account: those without a model, else all of them. */
  accountWide: Window[];
  /** Each model's own window that is strictly below the account's least left, least left first. */
  modelLimits: Window[];
  /** True when the account reports only per-model windows, so nothing stands for the whole. */
  perModelOnly: boolean;
}

function compareTimes(left: number, right: number): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * The one rule for a Claude account's per-model limits, for any window shape. Pass only windows
 * that limit ordinary work and state a percent left. A model's window counts against the whole
 * account only when the account reports nothing account-wide; otherwise it is that model's own
 * limit, worth showing only while it is below the account's.
 */
export function splitModelLimits<Window>(
  windows: readonly Window[],
  read: (window: Window) => ModelLimitFacts,
): ModelLimitSplit<Window> {
  const wide = windows.filter((window) => !read(window).family);
  if (wide.length === 0) {
    return { accountWide: [...windows], modelLimits: [], perModelOnly: windows.length > 0 };
  }
  const floor = Math.min(...wide.map((window) => read(window).left));
  const resetOf = (window: Window) => {
    const { resetsAt } = read(window);
    const time = resetsAt ? Date.parse(resetsAt) : NaN;
    return Number.isFinite(time) ? time : Infinity;
  };
  const modelLimits = windows
    .filter((window) => read(window).family && read(window).left < floor)
    .sort(
      (left, right) =>
        read(left).left - read(right).left || compareTimes(resetOf(left), resetOf(right)),
    );
  return { accountWide: wide, modelLimits, perModelOnly: false };
}

/**
 * The Claude model family a model id belongs to, such as "fable" for `claude-fable-5-2` or the
 * bare alias `opus`. Null for other providers' models and for ids that name no family.
 */
export function claudeModelFamilyOf(model: string | null | undefined): ClaudeModelFamily | null {
  const words = model?.toLowerCase().split(/[^a-z]+/) ?? [];
  return CLAUDE_MODEL_FAMILIES.find((family) => words.includes(family)) ?? null;
}

export interface ModelAwareLimits {
  /** The window that limits this model: the account's, or the model's own when that is lower. */
  window: ReadableWindow | null;
  /** The account's own limit, ignoring any one model's limit. */
  accountWindow: ReadableWindow | null;
  /** The selected family's window when it determines the reading. */
  modelLimit: ReadableWindow | null;
  /** Family windows below the account limit, or all family windows if no account limit is known. */
  modelLimits: ReadableWindow[];
  /** The selected family's own limit at any level, for showing beside the account's limit. */
  modelWindow: ReadableWindow | null;
}

function familyOnlyAccountWindow(
  usage: ProviderUsage | undefined,
  windows: ReadableWindow[],
): ReadableWindow | null {
  const families = new Set<ClaudeModelFamily>();
  for (const window of windows) {
    const family = window.claudeModelFamily;
    if (!family || families.has(family)) continue;
    // The sorted first window for a family determines whether that family still has room.
    families.add(family);
    if (window.remainingPct > 0) return window;
  }
  // A reading from a limit message names only the family that stopped; the others are unknown.
  const unknownFamily =
    isLimitObservation(usage) ||
    usage?.windows.some(
      (window) => window.claudeModelFamily && !families.has(window.claudeModelFamily),
    );
  return unknownFamily ? null : (windows[0] ?? null);
}

/**
 * Claude accounts report some limits per model family ("Weekly · Fable"). One model running out
 * leaves the account's other models working, so it must not read as the whole account running
 * out. With a model, the reading is that model's: the account's limits and its own family's.
 * Without a model or a shared window, read the lowest family that still has usage left.
 * An account with only family windows shows zero once every reported family is exhausted.
 * A named model can only fall back to a shared account-wide window.
 */
export function modelAwareLimits(
  usage: ProviderUsage | undefined,
  model?: string | null,
): ModelAwareLimits {
  const windows = readableWindows(usage, model).sort(compareRemaining);
  const accountWindow = windows.find((window) => !window.claudeModelFamily) ?? null;
  const modelLimits = windows.filter(
    (window) =>
      window.claudeModelFamily &&
      (!accountWindow || window.remainingPct < accountWindow.remainingPct),
  );
  const family = claudeModelFamilyOf(model);
  const familyWindow = family
    ? (windows.find((window) => window.claudeModelFamily === family) ?? null)
    : null;
  const modelLimit =
    familyWindow && (!accountWindow || compareRemaining(familyWindow, accountWindow) < 0)
      ? familyWindow
      : null;
  const fallback = model?.trim() || accountWindow ? null : familyOnlyAccountWindow(usage, windows);
  return {
    window: modelLimit ?? accountWindow ?? fallback,
    accountWindow,
    modelLimit,
    modelLimits,
    modelWindow: familyWindow,
  };
}

export function familyName(family: ClaudeModelFamily): string {
  return family.charAt(0).toUpperCase() + family.slice(1);
}

/** "Fable out · back in 3 days", or "Fable 4% left · resets in 3 days", for an account's row. */
function modelLimitNote(window: ProviderUsageWindow): string {
  const name = window.claudeModelFamily ? familyName(window.claudeModelFamily) : window.label;
  const left = window.remainingPct ?? 0;
  const when = formatResetIn(window.resetsAt);
  if (left <= 0) return when ? `${name} out · back ${when}` : `${name} out`;
  const own = `${name} ${formatPct(left)} left`;
  return when ? `${own} · resets ${when}` : own;
}

/**
 * The line under a usage reading, led by a model's own limit: the shown model's when that is what
 * limits it, otherwise the first model whose limit is below the account's, then `rest`.
 */
export function withModelNote(
  reading: Pick<ModelAwareLimits, "modelLimit" | "modelLimits">,
  rest: string | null,
): string | null {
  if (reading.modelLimit) return modelLimitNote(reading.modelLimit);
  const other = reading.modelLimits[0];
  return other ? [modelLimitNote(other), rest].filter(Boolean).join(" · ") : rest;
}

/** The earliest known reset across applicable windows, excluding code review. */
export function nextReset(
  usage: ProviderUsage | undefined,
  model?: string | null,
): NextReset | null {
  const family = claudeModelFamilyOf(model);
  const includeAllFamilies = !model?.trim();
  const [window] = readableWindows(usage, model)
    .filter(
      (entry) =>
        includeAllFamilies || !entry.claudeModelFamily || entry.claudeModelFamily === family,
    )
    .filter((entry) => resetTime(entry) !== null)
    .sort(compareResets);
  return window?.resetsAt ? { window, resetsAt: window.resetsAt } : null;
}

/** Claude's 5-hour window has no reset time until the first request starts it. */
function isUnstartedSession(window: ReadableWindow): boolean {
  return window.id === "five_hour" && window.remainingPct === 100 && resetTime(window) === null;
}

/** "Session resets in 3h"; the window name keeps a short session reset from reading as weekly. */
function namedReset(window: ReadableWindow, when: string): string {
  const name = window.label.trim();
  if (!name) return when === "now" ? "Resetting now" : `Resets ${when}`;
  return when === "now" ? `${name} resetting now` : `${name} resets ${when}`;
}

/** When the limiting window resets, falling back to the account's next known reset. */
export function resetDescription(
  usage: ProviderUsage | undefined,
  window: ReadableWindow,
  model?: string | null,
): string {
  const own = formatResetIn(window.resetsAt);
  if (own) return namedReset(window, own);
  const next = nextReset(usage, model);
  const other = next ? formatResetIn(next.resetsAt) : null;
  if (next && other) return namedReset(next.window, other);
  if (isUnstartedSession(window)) return "Session not started";
  return "Reset time unavailable";
}

export function quotaReading(
  view: ProviderUsageView,
  providerId: string | undefined,
  now: number,
  options: {
    /** The thread's or profile's model, so its own limit is the one read. */
    model?: string | null;
    /** Read every window as the account's, as the Quotas card still does. */
    allModels?: boolean;
  } = {},
) {
  const usage =
    view.kind === "ready"
      ? view.payload.providers.find((entry) => entry.providerId === providerId)
      : undefined;
  const limits = modelAwareLimits(usage, options.model);
  const window = options.allModels ? limitingWindow(usage) : limits.window;
  const statusLabel = readingStatus(view, usage, window, now);
  const remaining = window?.remainingPct ?? null;
  const prepaidLabel = prepaidBalanceLabel(usage, remaining);
  // A family's stop shown only as a model note still names its source.
  const observed = (window !== null || limits.modelLimits.length > 0) && isLimitObservation(usage);
  return {
    prepaidLabel,
    observed,
    usage,
    authRecovery: usage?.authRecovery,
    window,
    remaining,
    accountRemaining: limits.accountWindow?.remainingPct ?? null,
    accountWindow: limits.accountWindow,
    modelLimit: limits.modelLimit,
    modelLimits: limits.modelLimits,
    modelWindow: limits.modelWindow,
    statusLabel,
  };
}

function readingStatus(
  view: ProviderUsageView,
  usage: ProviderUsage | undefined,
  window: ReadableWindow | null,
  now: number,
): string | null {
  if (usage?.authRecovery) return "Account disconnected";
  if (usage?.resetAppliedAt) return "Updating after reset";
  if (!window) return missingUsageLabel(view, usage);
  const issue = view.kind === "ready" ? (view.refreshError ?? usage?.refreshError) : undefined;
  if (issue) return "Last known usage; refresh unavailable";
  const fetchedAt =
    usage?.fetchedAt ?? (view.kind === "ready" ? view.payload.fetchedAt : undefined);
  const age = fetchedAt ? now - Date.parse(fetchedAt) : NaN;
  const stale = !Number.isFinite(age) || age < 0 || age > PROVIDER_USAGE_DISPLAY_STALE_MS;
  return stale ? "Last known usage" : null;
}

function isLimitObservation(usage: ProviderUsage | undefined): boolean {
  return Boolean(usage?.details?.some((detail) => detail.id === LIMIT_OBSERVATION_DETAIL_ID));
}

function missingUsageLabel(view: ProviderUsageView, usage: ProviderUsage | undefined): string {
  if (view.kind === "loading") return "Loading usage";
  if (usage?.details?.some((detail) => detail.id === "claude-setup-token")) {
    return "Usage not provided";
  }
  return "Usage unavailable";
}

function prepaidBalanceLabel(
  usage: ProviderUsage | undefined,
  remaining: number | null,
): string | null {
  if (!usage || remaining !== 0) return null;
  const balance = prepaidBalance(usage);
  if (balance) {
    const unit = displayBalanceUnit(usage.providerId, balance);
    const label = unit === "usd" ? "credit" : unit;
    const amount =
      unit === "tokens"
        ? balance.remaining.toLocaleString()
        : formatAmount(balance.remaining, unit);
    return `${amount} ${label} left`;
  }
  return null;
}

/** A positive balance other than requests, which keeps work going once the plan is spent. */
export function prepaidBalance(
  usage: ProviderUsage | undefined,
): (ProviderUsageBalance & { remaining: number }) | null {
  const balance = usage?.balances?.find(
    (entry): entry is ProviderUsageBalance & { remaining: number } =>
      entry.unit !== "requests" &&
      typeof entry.remaining === "number" &&
      Number.isFinite(entry.remaining) &&
      entry.remaining > 0,
  );
  return balance ?? null;
}

/** The unit to show a balance in, correcting daemons that reported Codex credits as dollars. */
export function displayBalanceUnit(
  providerId: string,
  balance: Pick<ProviderUsageBalance, "id" | "unit">,
): ProviderUsageBalance["unit"] {
  // COMPAT(codexCreditUnit): added in v0.11.0-beta.3.vorteo.165; remove after 2027-04-07 once daemon floor includes the credit-unit correction.
  const legacyCodexCredits =
    (providerId === "codex" || providerId.startsWith("codex-")) &&
    balance.id === "credits" &&
    balance.unit === "usd";
  return legacyCodexCredits ? "credits" : balance.unit;
}
