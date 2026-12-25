import { claudeHostSignedIn } from "../../execution-installation/accounts/claude-oauth-recovery.js";
import {
  PROVIDER_LOGIN_OWNER_APP_REQUIRED,
  type ProviderLoginRequester,
  type ProviderLoginService,
} from "../../../services/provider-login/service.js";
import type pino from "pino";
import { createHash } from "node:crypto";
import { getErrorMessage } from "@getpaseo/protocol/error-utils";
import { compactProviderSnapshot } from "@getpaseo/protocol/provider-snapshot-codec";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import type { AutomaticPrimary, ProviderUsage } from "@getpaseo/protocol/messages";
import {
  isFoundSignInAwaitingCheck,
  isGlobalProviderSnapshotKey,
  resolveSnapshotCwd,
  sameSnapshotRecords,
  type ProviderSnapshotManager,
  type ProviderSnapshot,
  type ProviderSnapshotTransition,
} from "../../agent/provider-snapshot-manager.js";
import {
  filterSelectableAgentModels,
  type AgentFeature,
  type AgentProvider,
  type AgentSessionConfig,
  type ProviderSnapshotEntry,
} from "../../agent/agent-sdk-types.js";
import type { ProviderAvailability } from "../../agent/agent-manager.js";
import {
  DEFAULT_PROVIDER_USAGE_CACHE_TTL_MS,
  type ProviderUsageService,
} from "../../../services/quota-fetcher/service.js";
import type { ProviderQuotaObservationService } from "../../../services/quota-fetcher/governor-service.js";
import { QuotaObservationSchema, type QuotaObservation } from "@getpaseo/protocol/quota-governor";
import {
  ProviderResetServiceError,
  type ProviderResetService,
} from "../../../services/quota-fetcher/reset-service.js";
import { ResetCreditStoreError } from "../../../services/quota-fetcher/reset-store.js";
import { expandTilde } from "../../../utils/path.js";

// COMPAT(customModeIcons): the only mode icons known to clients before v0.1.84. Any
// other icon name is downgraded to "ShieldCheck" for those clients.
const LEGACY_MODE_ICONS = new Set<string>([
  "ShieldCheck",
  "ShieldAlert",
  "ShieldOff",
  "ShieldQuestionMark",
]);

/**
 * The collaborators a provider-catalog request reaches that are NOT part of the
 * provider domain. Two are CLIENT-COMPAT predicates the Session shell owns because
 * agent-lifecycle shares the visibility gate: both read client state (appVersion /
 * capabilities) LIVE, mutated post-construction via updateAppVersion /
 * updateClientCapabilities. The two agent-control reads expose provider availability
 * and draft features the AgentManager owns.
 */
export interface ProviderCatalogSessionHost {
  /** Who sends the current request; a CLI's default login is open only to the owner's app. */
  loginRequester?(): ProviderLoginRequester;
  emit(msg: SessionOutboundMessage): void;
  // COMPAT(providersSnapshot): visibility gating for older clients lives on the shell
  // (agent-lifecycle shares it). Reads appVersion live.
  isProviderVisibleToClient(provider: string): boolean;
  // COMPAT(customModeIcons): reads clientCapabilities live.
  supportsCustomModeIcons(): boolean;
  supportsCompactProviderSnapshots(): boolean;
  supportsProviderSnapshotReferences(): boolean;
  publishSnapshot(project: () => SessionOutboundMessage | null): void;
  listProviderAvailability(): Promise<ProviderAvailability[]>;
  listDraftFeatures(config: AgentSessionConfig): Promise<AgentFeature[]>;
  listRunningWorkerCounts?(): Record<string, number>;
  /** The account Automatic picks now; undefined where Automatic does not apply. */
  previewAutomaticPrimary?(
    usage: readonly ProviderUsage[],
  ): Promise<AutomaticPrimary | null | undefined>;
}

interface HostSignInCheck {
  attemptedAt: number;
  confirmedAt?: number;
  pending?: Promise<boolean | undefined>;
}

// Entries are shared across sessions and replaced by readiness refreshes.
const hostSignInChecks = new WeakMap<ProviderSnapshotEntry, HostSignInCheck>();
const supersededHostErrors = new WeakSet<ProviderSnapshotEntry>();

function recentHostSignIn(check: HostSignInCheck): true | undefined {
  if (
    check.confirmedAt !== undefined &&
    Date.now() - check.confirmedAt < DEFAULT_PROVIDER_USAGE_CACHE_TTL_MS
  )
    return true;
}

function snapshotEntry(
  snapshot: ProviderSnapshot | undefined,
  providerId: AgentProvider,
): ProviderSnapshotEntry | undefined {
  return snapshot?.records.find((record) => record.entry.provider === providerId)?.entry;
}

export interface ProviderCatalogSessionOptions {
  hostSignedIn?: (providerId: string) => Promise<boolean | undefined>;
  host: ProviderCatalogSessionHost;
  providerSnapshotManager: ProviderSnapshotManager;
  providerUsageService: ProviderUsageService;
  providerQuotaObservationService?: Pick<ProviderQuotaObservationService, "read">;
  providerResetService?: ProviderResetService;
  providerLoginService?: ProviderLoginService;
  logger: pino.Logger;
}

/**
 * A client's provider catalog surface: model / mode / feature listing, the providers
 * snapshot push + pull, and provider diagnostics. The snapshot PUSH (start) and
 * every PULL handler gate visibility and downgrade mode icons through the SAME predicates,
 * so an older client sees one consistent provider set across both paths — the COMPAT
 * invariant the shell could only enforce by code proximity before this carve.
 */
export class ProviderCatalogSession {
  private readonly hostSignedIn: (providerId: string) => Promise<boolean | undefined>;
  private readonly host: ProviderCatalogSessionHost;
  private readonly providerSnapshotManager: ProviderSnapshotManager;
  private readonly providerUsageService: ProviderUsageService;
  private readonly providerQuotaObservationService:
    | Pick<ProviderQuotaObservationService, "read">
    | undefined;
  private readonly providerLoginService: ProviderLoginService | undefined;
  private readonly providerResetService: ProviderResetService | undefined;
  private readonly logger: pino.Logger;
  private unsubscribeSnapshotEvents: (() => void) | null = null;

  constructor(options: ProviderCatalogSessionOptions) {
    this.hostSignedIn = options.hostSignedIn ?? claudeHostSignedIn;
    this.host = options.host;
    this.providerSnapshotManager = options.providerSnapshotManager;
    this.providerUsageService = options.providerUsageService;
    this.providerQuotaObservationService = options.providerQuotaObservationService;
    this.providerResetService = options.providerResetService;
    this.providerLoginService = options.providerLoginService;
    this.logger = options.logger;
  }

  get isObserving(): boolean {
    return this.unsubscribeSnapshotEvents !== null;
  }

  start(): void {
    if (this.unsubscribeSnapshotEvents) return;
    const handleProviderSnapshotChange = (transition: ProviderSnapshotTransition) => {
      this.host.publishSnapshot(() => {
        const previous = this.visibleSnapshot(transition.previous);
        const current = this.visibleSnapshot(transition.current);
        if (sameSnapshotRecords(previous.records, current.records)) return null;
        return { type: "providers_snapshot_update", payload: this.snapshotPayload(current) };
      });
    };
    this.providerSnapshotManager.on("change", handleProviderSnapshotChange);
    this.unsubscribeSnapshotEvents = () => {
      this.providerSnapshotManager.off("change", handleProviderSnapshotChange);
    };
  }

  dispose(): void {
    if (this.unsubscribeSnapshotEvents) {
      this.unsubscribeSnapshotEvents();
      this.unsubscribeSnapshotEvents = null;
    }
  }

  // COMPAT(customModeIcons): rewrite icons unknown to v0.1.83 clients (whose MODE_ICONS
  // map is a closed enum and would render `undefined`, crashing in render). Drop
  // this and the cap gate when floor >= v0.1.84.
  private downgradeModeIconsForClient<T extends { icon?: string }>(
    modes: T[],
    customModeIcons = this.host.supportsCustomModeIcons(),
  ): T[] {
    if (customModeIcons) return modes;
    return modes.map((mode) =>
      mode.icon && !LEGACY_MODE_ICONS.has(mode.icon) ? { ...mode, icon: "ShieldCheck" } : mode,
    );
  }

  private visibleSnapshot(snapshot: ProviderSnapshot): ProviderSnapshot {
    // COMPAT(providersSnapshot): use the shell's current visibility policy for both sides.
    return {
      ...snapshot,
      records: snapshot.records.filter(({ entry }) =>
        this.host.isProviderVisibleToClient(entry.provider),
      ),
    };
  }

  private snapshotPayload(snapshot: ProviderSnapshot, request?: { ifNoneMatch?: string }) {
    const { records } = snapshot;
    const customModeIcons = this.host.supportsCustomModeIcons();
    const compact = this.host.supportsCompactProviderSnapshots();
    const references = this.host.supportsProviderSnapshotReferences();
    const envelope = {
      ...(!isGlobalProviderSnapshotKey(snapshot.cwd) ? { cwd: snapshot.cwd } : {}),
      generatedAt: new Date().toISOString(),
    };
    const clientEntries = () =>
      records.map(({ entry }) =>
        entry.modes && !customModeIcons
          ? { ...entry, modes: this.downgradeModeIconsForClient(entry.modes, customModeIcons) }
          : entry,
      );
    if (!compact) {
      return { ...envelope, entries: clientEntries() };
    }

    // COMPAT(providerSnapshotReferences): added in v0.7.2, remove legacy full
    // pushes and embedded freshness after 2027-03-06 once the client floor supports references.
    const snapshotHash = createHash("sha256")
      .update(
        JSON.stringify([
          "paseo.providers-snapshot/1",
          references ? "references" : "embedded",
          customModeIcons ? "icons" : "legacy-icons",
          records.map(({ entry, contentHash }) => [
            entry.provider,
            contentHash,
            references ? null : (entry.fetchedAt ?? null),
          ]),
        ]),
      )
      .digest("base64url");
    const fetchedAt = references
      ? Object.fromEntries(
          records.flatMap(({ entry }) =>
            entry.fetchedAt ? [[entry.provider, entry.fetchedAt]] : [],
          ),
        )
      : undefined;
    const identified = { ...envelope, entries: [], snapshotHash, fetchedAt };
    if (request && request.ifNoneMatch === snapshotHash) {
      return { ...identified, notModified: true as const };
    }
    if (!request && references) return identified;

    const entries = clientEntries();
    const content = references
      ? entries.map(({ fetchedAt: _fetchedAt, ...entry }) => entry)
      : entries;
    return { ...identified, compactSnapshot: compactProviderSnapshot(content) };
  }

  private emitProviderDisabledResponse(
    kind: "models" | "modes",
    provider: AgentProvider,
    requestId: string,
    fetchedAt: string,
  ): void {
    const payload = {
      provider,
      error: `Provider ${provider} is disabled`,
      fetchedAt,
      requestId,
    };
    if (kind === "models") {
      this.host.emit({ type: "list_provider_models_response", payload });
    } else {
      this.host.emit({ type: "list_provider_modes_response", payload });
    }
  }

  async handleListProviderModelsRequest(
    msg: Extract<SessionInboundMessage, { type: "list_provider_models_request" }>,
  ): Promise<void> {
    const cwd = resolveCatalogRequestCwd(msg.cwd);
    const fetchedAt = new Date().toISOString();

    const entry = await this.getProviderSnapshotEntryForRead(cwd, msg.provider);

    if (!entry) {
      this.host.emit({
        type: "list_provider_models_response",
        payload: {
          provider: msg.provider,
          error: `Unknown provider: ${msg.provider}`,
          fetchedAt,
          requestId: msg.requestId,
        },
      });
      return;
    }

    if (!entry.enabled) {
      this.emitProviderDisabledResponse("models", msg.provider, msg.requestId, fetchedAt);
      return;
    }

    if (entry.status === "ready") {
      this.host.emit({
        type: "list_provider_models_response",
        payload: {
          provider: msg.provider,
          models: filterSelectableAgentModels(entry.models),
          error: null,
          fetchedAt: entry.fetchedAt ?? fetchedAt,
          requestId: msg.requestId,
        },
      });
      return;
    }

    const errorMessage =
      entry.status === "error"
        ? (entry.error ?? `Failed to list models for ${msg.provider}`)
        : `Provider ${msg.provider} is not available`;

    this.host.emit({
      type: "list_provider_models_response",
      payload: {
        provider: msg.provider,
        error: errorMessage,
        fetchedAt,
        requestId: msg.requestId,
      },
    });
  }

  async handleListProviderModesRequest(
    msg: Extract<SessionInboundMessage, { type: "list_provider_modes_request" }>,
  ): Promise<void> {
    const fetchedAt = new Date().toISOString();
    const cwd = resolveCatalogRequestCwd(msg.cwd);
    const entry = await this.getProviderSnapshotEntryForRead(cwd, msg.provider);

    if (!entry) {
      this.host.emit({
        type: "list_provider_modes_response",
        payload: {
          provider: msg.provider,
          error: `Unknown provider: ${msg.provider}`,
          fetchedAt,
          requestId: msg.requestId,
        },
      });
      return;
    }

    if (!entry.enabled) {
      this.emitProviderDisabledResponse("modes", msg.provider, msg.requestId, fetchedAt);
      return;
    }

    if (entry.status === "ready") {
      this.host.emit({
        type: "list_provider_modes_response",
        payload: {
          provider: msg.provider,
          modes: this.downgradeModeIconsForClient(entry.modes ?? []),
          error: null,
          fetchedAt: entry.fetchedAt ?? fetchedAt,
          requestId: msg.requestId,
        },
      });
      return;
    }

    const errorMessage =
      entry.status === "error"
        ? (entry.error ?? `Failed to list modes for ${msg.provider}`)
        : `Provider ${msg.provider} is not available`;

    this.host.emit({
      type: "list_provider_modes_response",
      payload: {
        provider: msg.provider,
        error: errorMessage,
        fetchedAt,
        requestId: msg.requestId,
      },
    });
  }

  private async getProviderSnapshotEntryForRead(
    cwd: string | undefined,
    provider: AgentProvider,
  ): Promise<ProviderSnapshotEntry | undefined> {
    const manager = this.providerSnapshotManager;
    const findEntry = () =>
      manager.getSnapshot(cwd).records.find(({ entry }) => entry.provider === provider)?.entry;

    let entry = findEntry();
    // A found sign-in nobody chose is off while its first check runs; wait for that check rather
    // than refusing it as switched off.
    if (entry && !entry.enabled && !isFoundSignInAwaitingCheck(entry)) {
      return entry;
    }
    if (!entry || entry.status === "loading") {
      // Awaits the in-flight warmup (deduped per-cwd) so old clients still get
      // a resolved answer rather than a loading placeholder.
      await manager.warmUpSnapshotForCwd({ cwd, providers: [provider] });
      entry = findEntry();
    }
    return entry;
  }

  private buildDraftAgentSessionConfig(draftConfig: {
    provider: AgentProvider;
    cwd: string;
    modeId?: string;
    model?: string;
    thinkingOptionId?: string;
    featureValues?: Record<string, unknown>;
  }): AgentSessionConfig {
    return {
      provider: draftConfig.provider,
      cwd: expandTilde(draftConfig.cwd),
      ...(draftConfig.modeId ? { modeId: draftConfig.modeId } : {}),
      ...(draftConfig.model ? { model: draftConfig.model } : {}),
      ...(draftConfig.thinkingOptionId ? { thinkingOptionId: draftConfig.thinkingOptionId } : {}),
      ...(draftConfig.featureValues ? { featureValues: draftConfig.featureValues } : {}),
    };
  }

  async handleListProviderFeaturesRequest(
    msg: Extract<SessionInboundMessage, { type: "list_provider_features_request" }>,
  ): Promise<void> {
    const fetchedAt = new Date().toISOString();
    try {
      const sessionConfig = this.buildDraftAgentSessionConfig(msg.draftConfig);
      const features = await this.host.listDraftFeatures(sessionConfig);
      this.host.emit({
        type: "list_provider_features_response",
        payload: {
          provider: msg.draftConfig.provider,
          features,
          error: null,
          fetchedAt,
          requestId: msg.requestId,
        },
      });
    } catch (error) {
      this.logger.error(
        { err: error, provider: msg.draftConfig.provider, draftConfig: msg.draftConfig },
        `Failed to list features for ${msg.draftConfig.provider}`,
      );
      this.host.emit({
        type: "list_provider_features_response",
        payload: {
          provider: msg.draftConfig.provider,
          error: getErrorMessage(error),
          fetchedAt,
          requestId: msg.requestId,
        },
      });
    }
  }

  async handleListAvailableProvidersRequest(
    msg: Extract<SessionInboundMessage, { type: "list_available_providers_request" }>,
  ): Promise<void> {
    const fetchedAt = new Date().toISOString();
    try {
      const providers = (await this.host.listProviderAvailability()).filter((provider) =>
        this.host.isProviderVisibleToClient(provider.provider),
      );
      this.host.emit({
        type: "list_available_providers_response",
        payload: {
          providers,
          error: null,
          fetchedAt,
          requestId: msg.requestId,
        },
      });
    } catch (error) {
      this.logger.error({ err: error }, "Failed to list provider availability");
      this.host.emit({
        type: "list_available_providers_response",
        payload: {
          providers: [],
          error: getErrorMessage(error),
          fetchedAt,
          requestId: msg.requestId,
        },
      });
    }
  }

  async handleGetProvidersSnapshotRequest(
    msg: Extract<SessionInboundMessage, { type: "get_providers_snapshot_request" }>,
  ): Promise<void> {
    const cwd = msg.cwd?.trim() ? resolveSnapshotCwd(expandTilde(msg.cwd)) : undefined;
    const snapshot = this.visibleSnapshot(this.providerSnapshotManager.getSnapshot(cwd));
    this.host.emit({
      type: "get_providers_snapshot_response",
      payload: {
        ...this.snapshotPayload(snapshot, { ifNoneMatch: msg.ifNoneMatch }),
        requestId: msg.requestId,
      },
    });
  }

  async handleRefreshProvidersSnapshotRequest(
    msg: Extract<SessionInboundMessage, { type: "refresh_providers_snapshot_request" }>,
  ): Promise<void> {
    if (msg.cwd) {
      await this.providerSnapshotManager.refreshSnapshotForCwd({
        cwd: expandTilde(msg.cwd),
        providers: msg.providers,
      });
    } else {
      await this.providerSnapshotManager.refreshSettingsSnapshot({
        providers: msg.providers,
      });
    }
    this.host.emit({
      type: "refresh_providers_snapshot_response",
      payload: {
        acknowledged: true,
        requestId: msg.requestId,
      },
    });
  }

  async handleProviderDiagnosticRequest(
    msg: Extract<SessionInboundMessage, { type: "provider_diagnostic_request" }>,
  ): Promise<void> {
    try {
      const { diagnostic } = await this.providerSnapshotManager.getProviderDiagnostic(msg.provider);
      this.host.emit({
        type: "provider_diagnostic_response",
        payload: {
          provider: msg.provider,
          diagnostic,
          requestId: msg.requestId,
        },
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.error(
        { err, provider: msg.provider },
        `Failed to get provider diagnostic for ${msg.provider}`,
      );
      this.host.emit({
        type: "rpc_error",
        payload: {
          requestId: msg.requestId,
          requestType: msg.type,
          error: `Failed to get provider diagnostic: ${err.message}`,
          code: "provider_diagnostic_failed",
        },
      });
    }
  }

  async handleProviderLoginRequest(
    msg: Extract<
      SessionInboundMessage,
      {
        type:
          | "provider.login.read.request"
          | "provider.login.start.request"
          | "provider.login.cancel.request"
          | "provider.login.submit_code.request";
      }
    >,
  ): Promise<void> {
    const service = this.providerLoginService;
    const requester = this.host.loginRequester?.();
    // A sign-in can save an account for every thread, so only the owner's app may run one.
    if (!requester?.ownerApp) {
      this.host.emit({
        type: "rpc_error",
        payload: {
          requestId: msg.requestId,
          requestType: msg.type,
          code: "owner_app_required",
          error: PROVIDER_LOGIN_OWNER_APP_REQUIRED,
        },
      });
      return;
    }
    if (
      !service ||
      !this.host.isProviderVisibleToClient(msg.providerId) ||
      !service.canAccess(msg.providerId, requester)
    ) {
      this.host.emit({
        type: "rpc_error",
        payload: {
          requestId: msg.requestId,
          requestType: msg.type,
          code: "unavailable",
          error: "Account sign-in is unavailable for this provider.",
        },
      });
      return;
    }
    switch (msg.type) {
      case "provider.login.read.request":
        this.host.emit({
          type: "provider.login.read.response",
          payload: { requestId: msg.requestId, state: service.read(msg.providerId) },
        });
        break;
      case "provider.login.start.request":
        this.host.emit({
          type: "provider.login.start.response",
          payload: { requestId: msg.requestId, state: service.start(msg.providerId, requester) },
        });
        break;
      case "provider.login.submit_code.request":
        this.host.emit({
          type: "provider.login.submit_code.response",
          payload: {
            requestId: msg.requestId,
            state: await service.submitCode(msg.providerId, msg.attemptId, msg.code),
          },
        });
        break;
      case "provider.login.cancel.request":
        this.host.emit({
          type: "provider.login.cancel.response",
          payload: {
            requestId: msg.requestId,
            state: await service.cancel(msg.providerId, msg.attemptId),
          },
        });
        break;
    }
  }

  async handleProviderResetRequest(
    msg: Extract<
      SessionInboundMessage,
      {
        type:
          | "provider.reset.read.request"
          | "provider.reset.prepare.request"
          | "provider.reset.confirm.request";
      }
    >,
  ): Promise<void> {
    try {
      const service = this.providerResetService;
      if (!service || !this.host.isProviderVisibleToClient(msg.providerId)) {
        throw new ProviderResetServiceError(
          "unavailable",
          "Reset management is unavailable for this provider.",
        );
      }
      switch (msg.type) {
        case "provider.reset.read.request":
          this.host.emit({
            type: "provider.reset.read.response",
            payload: { requestId: msg.requestId, view: await service.read(msg.providerId) },
          });
          break;
        case "provider.reset.prepare.request":
          this.host.emit({
            type: "provider.reset.prepare.response",
            payload: {
              requestId: msg.requestId,
              view: await service.prepare(msg.providerId, msg.accountId, msg.creditId),
            },
          });
          break;
        case "provider.reset.confirm.request":
          this.host.emit({
            type: "provider.reset.confirm.response",
            payload: {
              requestId: msg.requestId,
              ...(await service.confirm(msg.providerId, msg.accountId, msg.operationId)),
            },
          });
          break;
      }
    } catch (error) {
      const known =
        error instanceof ProviderResetServiceError || error instanceof ResetCreditStoreError;
      this.host.emit({
        type: "rpc_error",
        payload: {
          requestId: msg.requestId,
          requestType: msg.type,
          code: known ? error.code : "provider_reset_failed",
          error: known
            ? error.message
            : "The account operation could not be verified. Refresh before explicitly retrying the same operation.",
        },
      });
    }
  }

  private retireHostAccessDiagnosis(entry: ProviderSnapshotEntry): void {
    if (supersededHostErrors.has(entry)) return;
    supersededHostErrors.add(entry);
    void this.providerSnapshotManager
      .refreshSettingsSnapshot({ providers: [entry.provider] })
      .catch(() => {
        this.logger.warn(
          { providerId: entry.provider },
          "Claude provider readiness recheck failed",
        );
      });
  }

  private async readHostSignIn(
    entry: ProviderSnapshotEntry,
    forceRefresh: boolean,
  ): Promise<boolean | undefined> {
    const now = Date.now();
    const cached = hostSignInChecks.get(entry);
    if (cached?.pending) {
      if (!forceRefresh) return cached.pending;
      // A check already in flight could have read the account before Disconnect. Forces
      // that arrive during that check share one follow-up started after they arrived.
      const signedIn = await cached.pending;
      if (signedIn === false || supersededHostErrors.has(entry)) return signedIn;
      if (cached.pending) return cached.pending;
    }
    if (!forceRefresh && cached && now - cached.attemptedAt < DEFAULT_PROVIDER_USAGE_CACHE_TTL_MS)
      return recentHostSignIn(cached);

    const check: HostSignInCheck = cached ?? { attemptedAt: now };
    check.attemptedAt = now;
    const result = this.hostSignedIn(entry.provider)
      .then((signedIn) => {
        if (signedIn === true) check.confirmedAt = Date.now();
        else if (signedIn === false) check.confirmedAt = undefined;
        return signedIn ?? recentHostSignIn(check);
      })
      .finally(() => {
        check.pending = undefined;
      });
    check.pending = result;
    hostSignInChecks.set(entry, check);
    return result;
  }

  private async applyHostAccessDiagnosis(input: {
    provider: ProviderUsage;
    fetchedAt: string;
    entry: ProviderSnapshotEntry | undefined;
    forceRefresh: boolean;
  }): Promise<ProviderUsage> {
    const { provider, fetchedAt, entry, forceRefresh } = input;
    if (!entry?.hostCredentialUnavailable || !entry.error || supersededHostErrors.has(entry))
      return provider;
    const expiresAt = entry.hostGrantExpiresAt;
    if (
      expiresAt === undefined ||
      expiresAt <= Date.now() ||
      ((provider.status === "available" || provider.authRecovery) &&
        (!entry.fetchedAt ||
          Date.parse(provider.fetchedAt ?? fetchedAt) >= Date.parse(entry.fetchedAt)))
    ) {
      this.retireHostAccessDiagnosis(entry);
      return provider;
    }
    if (!provider.credentialsMissing || provider.authRecovery) return provider;

    const signedIn = await this.readHostSignIn(entry, forceRefresh);
    const publishedEntry = snapshotEntry(
      this.providerSnapshotManager.getCachedGlobalSnapshot(),
      entry.provider,
    );
    if (publishedEntry !== entry || supersededHostErrors.has(entry)) return provider;
    if (signedIn === false || expiresAt <= Date.now()) {
      this.retireHostAccessDiagnosis(entry);
      return provider;
    }
    if (signedIn === undefined) {
      // A local missing credential does not prove a disconnect while the grant is unexpired.
      return {
        ...provider,
        credentialsMissing: undefined,
        details: provider.details?.filter((detail) => detail.id !== "claude-sign-in"),
      };
    }
    return {
      ...provider,
      status: "error",
      credentialsMissing: undefined,
      details: [
        {
          id: "claude-host-credential-unavailable",
          label: "Subscription",
          value: entry.error,
        },
      ],
    };
  }

  /**
   * The usage rows and Automatic preview for a reply, without any provider switched off while
   * this request awaits. The caller checks the switches once more right before it sends.
   */
  private async switchedOnUsageReply(
    usage: { fetchedAt: string; providers: ProviderUsage[] },
    forceRefresh: boolean,
  ): Promise<{
    providers: ProviderUsage[];
    automaticPrimary: AutomaticPrimary | null | undefined;
  }> {
    const switchedOn = (list: readonly ProviderUsage[]) =>
      this.providerUsageService.withoutSwitchedOff(list);
    const pickGone = (pick: AutomaticPrimary | null | undefined) =>
      pick != null && this.providerUsageService.isSwitchedOff(pick.providerId);
    let previewed = switchedOn(usage.providers);
    let automaticPrimary = await this.host.previewAutomaticPrimary?.(previewed);
    // Claude shares its Host catalogue across targets. With no global snapshot yet, use the
    // plain usage reading instead of starting discovery to find an access diagnosis.
    const snapshot = this.providerSnapshotManager.getCachedGlobalSnapshot();
    const diagnosed = await Promise.all(
      previewed.map((provider) =>
        this.applyHostAccessDiagnosis({
          provider,
          fetchedAt: usage.fetchedAt,
          entry: snapshotEntry(snapshot, provider.providerId),
          forceRefresh,
        }),
      ),
    );
    let providers = switchedOn(diagnosed);
    // Preview again from what is sent while a switch changed under an await. Two passes settle
    // it; a pick still switched off after them is left out rather than sent.
    for (
      let pass = 0;
      pass < 2 && (providers.length !== previewed.length || pickGone(automaticPrimary));
      pass += 1
    ) {
      const sent = new Set(providers.map((provider) => provider.providerId));
      previewed = previewed.filter((provider) => sent.has(provider.providerId));
      automaticPrimary = await this.host.previewAutomaticPrimary?.(previewed);
      providers = switchedOn(providers);
    }
    return {
      providers,
      automaticPrimary: pickGone(automaticPrimary) ? undefined : automaticPrimary,
    };
  }

  async handleProviderUsageListRequest(
    msg: Extract<SessionInboundMessage, { type: "provider.usage.list.request" }>,
  ): Promise<void> {
    try {
      const usage = await this.providerUsageService.listUsage({
        forceRefresh: msg.forceRefresh,
        userRefresh: msg.forceRefresh === true,
      });
      const reply = await this.switchedOnUsageReply(usage, msg.forceRefresh === true);
      // The last Off check, after the last await: nothing runs between it and the send.
      const switchedOn = this.providerUsageService.withoutSwitchedOff(reply.providers);
      // Synchronous, so the Off check above stays the last thing before the send.
      const providers =
        msg.recentHistory === true
          ? this.providerUsageService.withRecentHistory(switchedOn)
          : switchedOn;
      const automaticPrimary =
        reply.automaticPrimary &&
        this.providerUsageService.isSwitchedOff(reply.automaticPrimary.providerId)
          ? undefined
          : reply.automaticPrimary;
      this.host.emit({
        type: "provider.usage.list.response",
        payload: {
          requestId: msg.requestId,
          fetchedAt: usage.fetchedAt,
          providers,
          ...(automaticPrimary === undefined ? {} : { automaticPrimary }),
          ...(this.host.listRunningWorkerCounts
            ? {
                workerActivity: {
                  checkedAt: new Date().toISOString(),
                  runningByProvider: Object.fromEntries(
                    Object.entries(this.host.listRunningWorkerCounts()).filter(([provider]) =>
                      this.host.isProviderVisibleToClient(provider),
                    ),
                  ),
                },
              }
            : {}),
        },
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.error({ err }, "Failed to list provider usage");
      this.host.emit({
        type: "rpc_error",
        payload: {
          requestId: msg.requestId,
          requestType: msg.type,
          error: `Failed to list provider usage: ${err.message}`,
          code: "provider_usage_list_failed",
        },
      });
    }
  }

  async handleProviderQuotaObservationRequest(
    msg: Extract<SessionInboundMessage, { type: "provider.quota.get_observation.request" }>,
  ): Promise<void> {
    let observation: QuotaObservation = { status: "unavailable", reason: "unsupported" };
    if (
      this.host.isProviderVisibleToClient(msg.providerId) &&
      this.providerQuotaObservationService
    ) {
      try {
        const parsed = QuotaObservationSchema.safeParse(
          await this.providerQuotaObservationService.read(msg.providerId),
        );
        observation = parsed.success
          ? parsed.data
          : { status: "unavailable", reason: "invalid_observation" };
      } catch {
        // Provider errors can contain authentication details. Return a typed
        // failure without forwarding raw error bodies to clients or logs.
        observation = { status: "unavailable", reason: "read_failed" };
      }
    }
    if (!this.host.isProviderVisibleToClient(msg.providerId)) {
      observation = { status: "unavailable", reason: "unsupported" };
    }
    this.host.emit({
      type: "provider.quota.get_observation.response",
      payload: { requestId: msg.requestId, providerId: msg.providerId, observation },
    });
  }
}

function resolveCatalogRequestCwd(cwd?: string | null): string | undefined {
  const trimmed = cwd?.trim();
  return trimmed ? expandTilde(trimmed) : undefined;
}
