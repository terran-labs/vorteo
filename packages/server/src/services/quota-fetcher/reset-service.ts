import type { Logger } from "pino";
import type {
  ProviderResetResult,
  ProviderResetSnapshot,
  ProviderResetView,
} from "@getpaseo/protocol/provider-reset";
import type {
  AgentClient,
  ProviderResetCreditSession,
  ResetClears,
} from "../../server/agent/agent-sdk-types.js";
import { resetTimeMs, type ResetCreditStore } from "./reset-store.js";

export const DEFAULT_RESET_READ_CACHE_TTL_MS = 60_000;
export const DEFAULT_RESET_READ_STALE_TTL_MS = 5 * 60_000;

interface ResetServiceOptions {
  store: ResetCreditStore;
  getClient(providerId: string): Pick<AgentClient, "openResetCreditSession"> | null;
  /** Shows the reset and reads the account's new balances. A failed read is not reported. */
  refreshUsage(providerId: string, clears: ResetClears | null): Promise<void>;
  /** Releases the threads the reset lets continue, and says how many the account held. */
  onResetApplied?(
    providerId: string,
    resetAt: string,
    clears: ResetClears | null,
  ): Promise<ProviderResetResult["threads"] | void>;
  logger: Logger;
  readCacheTtlMs?: number;
  readStaleTtlMs?: number;
  now?: () => number;
}

export class ProviderResetServiceError extends Error {
  constructor(
    readonly code: "unavailable" | "account_changed" | "no_credit",
    message: string,
  ) {
    super(message);
    this.name = "ProviderResetServiceError";
  }
}

type AvailableSnapshot = Extract<ProviderResetSnapshot, { status: "available" }>;

function canBeSpent(
  credit: NonNullable<AvailableSnapshot["credits"]>[number] | undefined,
): boolean {
  if (credit?.status !== "available") return false;
  return credit.expiresAt === null || credit.expiresAt > Date.now() / 1000;
}

/** The account as last read, less the credit the reset used. */
function withoutSpentCredit(
  snapshot: AvailableSnapshot,
  creditId: string | undefined,
): AvailableSnapshot {
  return {
    ...snapshot,
    availableCount: Math.max(0, snapshot.availableCount - 1),
    credits:
      snapshot.credits?.map((credit) =>
        credit.id === creditId ? { ...credit, status: "unavailable" } : credit,
      ) ?? null,
  };
}

/** Human-facing account operations only. This service never resumes agent work. */
export class ProviderResetService {
  private readonly readCache = new Map<string, { view: ProviderResetView; cachedAt: number }>();
  private readonly inFlightReads = new Map<string, Promise<ProviderResetView>>();
  private readonly readCacheGeneration = new Map<string, number>();

  constructor(private readonly options: ResetServiceOptions) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private get readCacheTtlMs(): number {
    return this.options.readCacheTtlMs ?? DEFAULT_RESET_READ_CACHE_TTL_MS;
  }

  private get readStaleTtlMs(): number {
    return Math.max(
      this.readCacheTtlMs,
      this.options.readStaleTtlMs ?? DEFAULT_RESET_READ_STALE_TTL_MS,
    );
  }

  private generationFor(providerId: string): number {
    return this.readCacheGeneration.get(providerId) ?? 0;
  }

  private bumpGeneration(providerId: string): number {
    const next = this.generationFor(providerId) + 1;
    this.readCacheGeneration.set(providerId, next);
    return next;
  }

  invalidateReadCache(providerId?: string): void {
    if (providerId === undefined) {
      const providers = new Set([
        ...this.readCache.keys(),
        ...this.inFlightReads.keys(),
        ...this.readCacheGeneration.keys(),
      ]);
      for (const id of providers) this.bumpGeneration(id);
      this.readCache.clear();
      this.inFlightReads.clear();
      return;
    }
    this.bumpGeneration(providerId);
    this.readCache.delete(providerId);
    this.inFlightReads.delete(providerId);
  }

  private writeCachedRead(
    providerId: string,
    view: ProviderResetView | null,
    expectedGeneration: number,
  ): void {
    if (!view || this.readCacheTtlMs <= 0) return;
    if (this.generationFor(providerId) !== expectedGeneration) return;
    this.readCache.set(providerId, { view, cachedAt: this.now() });
  }

  private fetchAndCacheRead(providerId: string): Promise<ProviderResetView> {
    const existing = this.inFlightReads.get(providerId);
    if (existing) return existing;
    const startedGeneration = this.generationFor(providerId);
    const request = this.withSession(providerId, (session) => this.view(providerId, session))
      .then((view) => {
        this.writeCachedRead(providerId, view, startedGeneration);
        return view;
      })
      .finally(() => {
        if (this.inFlightReads.get(providerId) === request) {
          this.inFlightReads.delete(providerId);
        }
      });
    this.inFlightReads.set(providerId, request);
    return request;
  }

  read(providerId: string): Promise<ProviderResetView> {
    const client = this.options.getClient(providerId);
    if (!client) {
      this.readCache.delete(providerId);
      return this.withSession(providerId, (session) => this.view(providerId, session));
    }
    if (!client.openResetCreditSession) {
      // Unsupported providers are normal in a mixed-provider picker. Their
      // read-only refresh must not turn another account's reset into a warning.
      return Promise.resolve({
        providerId,
        fetchedAt: new Date().toISOString(),
        snapshot: {
          status: "unsupported",
          reason: "This provider does not support reset credits.",
        },
        canRedeem: false,
        operation: null,
      });
    }
    const cached = this.readCache.get(providerId);
    if (cached && this.readCacheTtlMs > 0) {
      const age = this.now() - cached.cachedAt;
      if (age < this.readCacheTtlMs) {
        return Promise.resolve(cached.view);
      }
      if (age < this.readStaleTtlMs) {
        void this.fetchAndCacheRead(providerId).catch(() => undefined);
        return Promise.resolve(cached.view);
      }
    }
    return this.fetchAndCacheRead(providerId);
  }

  prepare(providerId: string, accountId: string, creditId?: string): Promise<ProviderResetView> {
    this.invalidateReadCache(providerId);
    return this.withSession(providerId, async (session) => {
      try {
        const snapshot = await this.requireAccount(session, accountId);
        const existing = await this.options.store.read(accountId);
        if (snapshot.availableCount === 0 && existing?.state !== "pending") {
          throw new ProviderResetServiceError(
            "no_credit",
            "This account has no available reset credits.",
          );
        }
        // An uncertain attempt must keep its original credit and idempotency key.
        if (existing?.state !== "pending") {
          if (creditId && !session.canSelectCredit) {
            throw new ProviderResetServiceError(
              "unavailable",
              "This provider cannot select a reset credit.",
            );
          }
          const credit = creditId
            ? snapshot.credits?.find((entry) => entry.id === creditId)
            : undefined;
          if (creditId && !canBeSpent(credit)) {
            throw new ProviderResetServiceError(
              "no_credit",
              "The selected credit is no longer available. Go back and review the current credits.",
            );
          }
          await this.options.store.prepare({ accountId, providerId, creditId, credit });
        }
        return await this.view(providerId, session, snapshot);
      } finally {
        // Invalidate again once prepare settles (whether it succeeded or threw) so any read
        // started mid-prepare carries an older generation and cannot repopulate stale state,
        // and the next explicit read queries the provider freshly.
        this.invalidateReadCache(providerId);
      }
    });
  }

  confirm(
    providerId: string,
    accountId: string,
    operationId: string,
  ): Promise<ProviderResetResult> {
    this.invalidateReadCache(providerId);
    return this.withSession(providerId, async (session) => {
      try {
        const snapshot = await this.requireAccount(session, accountId);
        const operation = await this.options.store.read(accountId);
        if (operation?.state === "prepared" && operation.creditId) {
          const credit = snapshot.credits?.find((entry) => entry.id === operation.creditId);
          if (!session.canSelectCredit || !canBeSpent(credit)) {
            throw new ProviderResetServiceError(
              "no_credit",
              "The selected credit is no longer available. Go back and review the current credits.",
            );
          }
        }
        let claimed = false;
        const outcome = await this.options.store.confirm({ accountId, operationId }, (attempt) => {
          claimed = true;
          return session.consume(attempt);
        });
        const applied = outcome === "reset" || outcome === "alreadyRedeemed";
        // Only a reset made just now says what the balances are. A repeated confirmation, or one the
        // provider had already honored, may be long past.
        const credited = session.clears?.(operation?.credit ?? null) ?? null;
        const clears = claimed && outcome === "reset" ? credited : null;
        // The outcome is settled. Failing to read the account afterwards is not a failed reset, so
        // the account as read before it stands in. This comes before unlocking threads, which
        // consults the usage it updates. A claim that reset nothing leaves the usage as it was read.
        if (claimed && applied) {
          await this.options.refreshUsage(providerId, clears).catch(() => {
            this.options.logger.warn("usage could not be read after a provider reset");
          });
        }
        const view = await this.view(providerId, session).catch(() =>
          this.view(
            providerId,
            session,
            claimed && applied ? withoutSpentCredit(snapshot, operation?.creditId) : snapshot,
          ).catch(() => null),
        );
        const unlocked = applied
          ? await this.unlockThreads(providerId, accountId, credited)
          : { refreshError: null };
        return { outcome, view, ...unlocked, ...(clears ? { balancesPending: true } : {}) };
      } finally {
        // Invalidate again once confirm settles (whether it succeeded or threw) so any read
        // started after confirm entry cannot write pre-reset credits back into the cache, and
        // never cache a potentially synthetic post-confirm fallback view.
        this.invalidateReadCache(providerId);
      }
    });
  }

  private async unlockThreads(
    providerId: string,
    accountId: string,
    credited: ResetClears | null,
  ): Promise<Pick<ProviderResetResult, "refreshError" | "threads">> {
    try {
      // Only stops from before the reset end, so a repeated confirmation may pass what the
      // credit clears however long ago that was.
      const completed = await this.options.store.read(accountId);
      const resetAtMs = completed && resetTimeMs(completed);
      if (resetAtMs === null) return { refreshError: null };
      const resetAt = new Date(resetAtMs).toISOString();
      const threads = await this.options.onResetApplied?.(providerId, resetAt, credited);
      return { refreshError: null, ...(threads ? { threads } : {}) };
    } catch {
      return {
        refreshError:
          "The reset succeeded, but threads could not be unlocked. Retry this same reset operation; no additional credit will be spent.",
      };
    }
  }

  private async requireAccount(session: ProviderResetCreditSession, accountId: string) {
    const snapshot = await session.read();
    if (snapshot.status !== "available") {
      throw new ProviderResetServiceError("unavailable", snapshot.reason);
    }
    if (snapshot.accountId !== accountId) {
      throw new ProviderResetServiceError(
        "account_changed",
        "The signed-in account changed. Refresh and confirm the intended account.",
      );
    }
    if (!session.canRedeem) {
      throw new ProviderResetServiceError(
        "unavailable",
        "This provider has not verified support for reset redemption.",
      );
    }
    return snapshot;
  }

  private async view(
    providerId: string,
    session: ProviderResetCreditSession,
    supplied?: ProviderResetSnapshot,
  ): Promise<ProviderResetView> {
    const snapshot = supplied ?? (await session.read());
    const operation =
      snapshot.status === "available" ? await this.options.store.read(snapshot.accountId) : null;
    return {
      providerId,
      fetchedAt: new Date().toISOString(),
      snapshot,
      canRedeem: session.canRedeem && snapshot.status === "available",
      canSelectCredit: session.canSelectCredit === true,
      operation: operation
        ? {
            operationId: operation.idempotencyKey,
            credit: operation.credit ?? null,
            state: operation.state,
            outcome: operation.state === "completed" ? operation.outcome : null,
          }
        : null,
    };
  }

  private async withSession<T>(
    providerId: string,
    action: (session: ProviderResetCreditSession) => Promise<T>,
  ): Promise<T> {
    const client = this.options.getClient(providerId);
    if (!client?.openResetCreditSession) {
      throw new ProviderResetServiceError(
        "unavailable",
        "Reset credits are unavailable for this provider.",
      );
    }
    const session = await client.openResetCreditSession();
    try {
      return await action(session);
    } finally {
      try {
        await session.dispose();
      } catch {
        // Cleanup cannot change a persisted redemption outcome. Do not log account data.
        this.options.logger.warn("provider reset session cleanup failed");
      }
    }
  }
}
