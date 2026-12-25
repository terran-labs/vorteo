import type { Logger } from "pino";
import type { ProviderUsageReaderId } from "@getpaseo/protocol/provider-manifest";
import type { ProviderUsage } from "../../server/messages.js";
import type { ClaudeLimitObservationReader } from "../../server/agent/providers/claude/limit-observation.js";

export type ProviderApiFetch = typeof fetch;

export interface ProviderUsageConfig {
  extends?: string;
  label?: string;
  command?: string[];
  env?: Record<string, string>;
  enabled?: boolean;
  removed?: boolean;
}

export type ProviderUsageConfigMap = Record<string, ProviderUsageConfig>;

export interface ProviderUsageFetchOptions {
  /** True only for an explicit user-triggered refresh from a client. */
  userRefresh?: boolean;
}

export interface ProviderUsageFetcher {
  readonly providerId: string;
  readonly displayName: string;
  /** Minimum wait between non-user-initiated refreshes; omitted means every refresh runs. */
  readonly minPollIntervalMs?: number;
  /** Enforces the floor for resolved reads and returns the same object on a cache hit.
   * The service still enforces the floor for rejected requests. */
  readonly cachesPollResults?: boolean;
  /** Until when the provider asked not to be read, in epoch milliseconds; undefined when it did not. */
  retryAtMs?(): number | undefined;
  fetchUsage(options?: ProviderUsageFetchOptions): Promise<ProviderUsage>;
}

export interface ProviderUsageFetcherFactoryOptions {
  logger: Logger;
  fetch?: ProviderApiFetch;
  providers?: ProviderUsageConfigMap;
  /** Last usage-limit stops, shown for Claude accounts whose credential cannot read usage. */
  claudeLimitObservations?: ClaudeLimitObservationReader;
}

export interface ProviderUsageFetcherManifestEntry {
  /** A new built-in reader adds its provider to PROVIDER_USAGE_READER_IDS in the protocol. */
  readonly providerId: ProviderUsageReaderId;
  create(options: ProviderUsageFetcherFactoryOptions): ProviderUsageFetcher;
}
