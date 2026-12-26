import type { CustomDomainStatus } from "@getpaseo/protocol/custom-domain";
import type { LiveDevMode, LiveDevStatus } from "@getpaseo/protocol/live-dev";
import type { BrokerReviewJob } from "./preview-broker-review";
import { brokerActionDisabledReason, type BrokerAction } from "./preview-broker-review";
import type { MaintenanceDelegationStatus } from "@getpaseo/protocol/maintenance-approval";
import type { PreviewMonitorJob } from "@getpaseo/protocol/preview-monitor-maintenance";
import type {
  InstallationEnrollmentStatus,
  InstallationRecoveryAccessStatus,
} from "@getpaseo/protocol/installation-enrollment";
import type {
  MaintenanceServiceQueueStatus,
  MaintenanceServiceView,
} from "@getpaseo/protocol/maintenance-service-status";
import { monitorActionDisabledReason, type MonitorAction } from "./preview-monitor-review";
import type { NativeHelperJob } from "@getpaseo/protocol/native-helper-maintenance";
import type { InstructionRequestQuery } from "@getpaseo/protocol/instruction-requests";
import type { HealthDismissalQueue, HealthDismissals } from "@getpaseo/protocol/health-dismissals";

type InstructionRequest = InstructionRequestQuery["requests"][number];
import { helperActionDisabledReason, type HelperReviewAction } from "./helper-review";
import type {
  SessionHostJob,
  SessionHostOperation,
} from "@getpaseo/protocol/session-host-maintenance";
import {
  sessionHostActionDisabledReason,
  sessionHostFailureResolved,
  sessionHostRequestDisabledReason,
  type SessionHostAction,
  type SessionHostOverview,
} from "./session-host-review";
import type {
  DaemonAutomationPreference,
  MaintenanceService,
  InstallationMaintenanceStatus,
  ProfileSharingStatus,
  RestartJob,
  RestartDecision,
  RestartSummary,
} from "@getpaseo/protocol/execution-installation";
import { OwnerAccessExpired, type InstallationBootStatus, type InstallationClient } from "./client";
import { toErrorMessage } from "@/utils/error-messages";
import { restartOperationView } from "./restart-operations";
import {
  byTarget,
  byTargetAndOperation,
  instructionRequestIsStale,
  recordsNeedingReview,
  withDismissals,
} from "./failure-review";

interface InstallationPanelState {
  serviceQueue: MaintenanceServiceQueueStatus | null;
  serviceQueueError: string | null;
  serviceQueueRefreshing: boolean;
  recoveryAccess: InstallationRecoveryAccessStatus | null;
  recoveryAccessError: string | null;
  recoveryAccessRefreshing: boolean;
  enrollmentStatus: InstallationEnrollmentStatus | null;
  enrollmentError: string | null;
  enrollmentRefreshing: boolean;
  devRepair: { available: boolean; preparingIds: string[] };
  daemonAutomation: DaemonAutomationPreference | null;
  maintenanceDelegation: MaintenanceDelegationStatus | null;
  maintenanceDelegationError: string | null;
  liveDev: LiveDevStatus | null;
  liveDevError: string | null;
  /** Live dev delivery mode reported while locked so Lab tabs can warn about static fallback. */
  liveDevFallbackMode: "live" | "reliable" | null;
  /** Null hides the Custom domain card: locked, or a coordinator without the route. */
  customDomain: CustomDomainStatus | null;
  customDomainError: string | null;
  maintenanceStatus: InstallationMaintenanceStatus | null;
  daemonAutomationError: string | null;
  restartSummary: RestartSummary | null;
  initialized: boolean;
  lastUpdatedAt: string | null;
  visible: boolean;
  unlocked: boolean;
  busy: boolean;
  password: string;
  error: string | null;
  notice: string | null;
  /** The notice reports an action that failed. Any later notice clears this. */
  noticeFailed: boolean;
  jobs: RestartJob[];
  helperJobs: NativeHelperJob[];
  monitorJobs: PreviewMonitorJob[];
  brokerJobs: BrokerReviewJob[];
  helperError: string | null;
  /** Null hides the session host card: locked, or a coordinator without session host jobs. */
  sessionHost: SessionHostOverview | null;
  sessionHostError: string | null;
  /** Null hides the instruction request card: locked, or a coordinator without the route. */
  instructionRequests: InstructionRequestQuery | null;
  /** The owner's dismissals of failed records; null where the coordinator has no Dismiss. */
  healthDismissals: HealthDismissals | null;
  /**
   * Requests the owner decided during this visit. They stay in view as one line until they
   * finish, so a tap on Approve visibly did something (#656). Not persisted.
   */
  decidedIds: readonly string[];
  instructionError: string | null;
  pendingJobs: RestartJob[];
  profileSharing: ProfileSharingStatus | null;
  passwordFile: string | null;
  sessionsSupported: boolean;
}

/** What decides whether a refresh also reads the admin details. */
interface AdminDetailsDecision {
  scope: "boot" | "full";
  restartSummary: RestartSummary | null;
  shouldQueryBootStatus: boolean;
  bootStatus: InstallationBootStatus | null | undefined;
}

export class InstallationPanelModel {
  private state: InstallationPanelState = {
    serviceQueue: null,
    serviceQueueError: null,
    serviceQueueRefreshing: false,
    recoveryAccess: null,
    recoveryAccessError: null,
    recoveryAccessRefreshing: false,
    enrollmentStatus: null,
    enrollmentError: null,
    enrollmentRefreshing: false,
    devRepair: { available: false, preparingIds: [] },
    daemonAutomation: null,
    maintenanceDelegation: null,
    maintenanceDelegationError: null,
    liveDev: null,
    liveDevError: null,
    liveDevFallbackMode: null,
    customDomain: null,
    customDomainError: null,
    maintenanceStatus: null,
    daemonAutomationError: null,
    restartSummary: null,
    initialized: false,
    lastUpdatedAt: null,
    visible: true,
    unlocked: false,
    busy: false,
    password: "",
    error: null,
    notice: null,
    noticeFailed: false,
    jobs: [],
    helperJobs: [],
    monitorJobs: [],
    brokerJobs: [],
    helperError: null,
    sessionHost: null,
    sessionHostError: null,
    instructionRequests: null,
    instructionError: null,
    healthDismissals: null,
    decidedIds: [],
    pendingJobs: [],
    profileSharing: null,
    passwordFile: null,
    sessionsSupported: false,
  };
  private listeners = new Set<() => void>();
  private refreshing = false;
  private pendingFullRefresh = false;
  private initialized = false;
  private accessGeneration = 0;
  private automationGeneration = 0;
  private adminQueryRetainers = 0;
  private adminDetailsLoaded = false;

  constructor(
    private readonly client: Pick<
      InstallationClient,
      | "unlock"
      | "listRestarts"
      | "listHelpers"
      | "decideHelper"
      | "restartSummary"
      | "decide"
      | "profileSharingStatus"
      | "resolveProfileConflict"
      | "restoreSession"
      | "lock"
      | "passwordFile"
      | "sessionsSupported"
    > &
      Partial<
        Pick<
          InstallationClient,
          | "listBrokerDeployments"
          | "decideBrokerDeployment"
          | "listBrokers"
          | "decideBroker"
          | "listMonitors"
          | "decideMonitor"
          | "daemonAutomation"
          | "maintenanceDelegation"
          | "changeMaintenanceDelegation"
          | "liveDev"
          | "liveDevFallbackMode"
          | "bootStatus"
          | "changeLiveDev"
          | "customDomain"
          | "changeCustomDomain"
          | "maintenanceStatus"
          | "enrollmentStatus"
          | "recoveryAccess"
          | "maintenanceServices"
          | "cancelMaintenanceService"
          | "changeDaemonAutomation"
          | "devRepairStatus"
          | "prepareDevRepair"
          | "sessionHost"
          | "requestSessionHost"
          | "decideSessionHost"
          | "listInstructionRequests"
          | "decideInstructionRequest"
          | "listHealthDismissals"
          | "dismissHealthFailure"
        >
      >,
    private readonly options: {
      connectionsRegistered: boolean;
      openRequested?: boolean;
      deferAdminQueries?: boolean;
    } = {
      connectionsRegistered: false,
    },
  ) {
    this.state.visible = Boolean(options.openRequested) || !options.connectionsRegistered;
  }

  /**
   * Keeps full Maintenance / Installation Controls queries active while an admin surface is open.
   * When the first retainer attaches to an unlocked deferred model, triggers a full refresh.
   */
  retainAdminQueries(): () => void {
    this.adminQueryRetainers += 1;
    if (this.adminQueryRetainers === 1 && this.state.unlocked && !this.adminDetailsLoaded) {
      if (this.refreshing) this.pendingFullRefresh = true;
      else void this.refresh();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.adminQueryRetainers = Math.max(0, this.adminQueryRetainers - 1);
    };
  }

  private shouldRunBootOnlyRefresh(): boolean {
    return (
      this.options.deferAdminQueries === true &&
      !this.options.openRequested &&
      this.adminQueryRetainers === 0
    );
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.publish({ busy: true });
    const generation = this.accessGeneration;
    try {
      const restored = await this.client.restoreSession();
      // An expiry or manual unlock during the check wins over its stale answer.
      if (!this.isCurrent(generation)) return;
      this.publish({
        unlocked: restored,
        passwordFile: this.client.passwordFile,
        sessionsSupported: this.client.sessionsSupported,
        liveDevFallbackMode: this.client.liveDevFallbackMode ?? this.state.liveDevFallbackMode,
        ...(restored ? { visible: Boolean(this.options.openRequested) } : {}),
      });
      if (this.shouldRunBootOnlyRefresh()) {
        await this.refreshBootStatus();
      } else {
        await this.refresh();
      }
    } catch (error) {
      this.fail(error, generation);
    } finally {
      this.publish({ initialized: true, ...(this.isCurrent(generation) ? { busy: false } : {}) });
    }
  }

  async lock(): Promise<void> {
    if (this.state.busy) return;
    let generation = this.accessGeneration;
    this.publish({ busy: true, error: null, notice: null });
    try {
      await this.client.lock();
      // An expiry, or an unlock after it, came first: do not lock that newer session.
      if (!this.isCurrent(generation)) return;
      generation = ++this.accessGeneration;
      this.adminDetailsLoaded = false;
      this.pendingFullRefresh = false;
      this.publish({
        unlocked: false,
        lastUpdatedAt: null,
        password: "",
        jobs: [],
        helperJobs: [],
        monitorJobs: [],
        brokerJobs: [],
        helperError: null,
        sessionHost: null,
        sessionHostError: null,
        instructionRequests: null,
        instructionError: null,
        healthDismissals: null,
        decidedIds: [],
        pendingJobs: [],
        profileSharing: null,
        daemonAutomation: null,
        maintenanceDelegation: null,
        maintenanceDelegationError: null,
        liveDev: null,
        liveDevError: null,
        liveDevFallbackMode: this.state.liveDev?.mode ?? this.state.liveDevFallbackMode,
        customDomain: null,
        customDomainError: null,
        maintenanceStatus: null,
        recoveryAccess: null,
        recoveryAccessError: null,
        recoveryAccessRefreshing: false,
        enrollmentStatus: null,
        enrollmentError: null,
        enrollmentRefreshing: false,
        serviceQueue: null,
        serviceQueueError: null,
        serviceQueueRefreshing: false,
        daemonAutomationError: null,
      });
    } catch (error) {
      this.fail(error, generation);
    } finally {
      if (this.isCurrent(generation)) this.publish({ busy: false });
    }
  }

  getState = (): InstallationPanelState => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  open(): void {
    this.publish({ visible: true });
    if (this.state.unlocked && !this.adminDetailsLoaded) {
      if (this.refreshing) this.pendingFullRefresh = true;
      else void this.refresh();
    }
  }
  close(): void {
    if (!this.state.busy) this.publish({ visible: false });
  }
  clearPasswordDraft(): void {
    this.publish({ password: "", error: null });
  }
  setPassword(password: string): void {
    this.publish({ password });
  }

  /**
   * A request outside this panel found the owner session expired. Lock here at once, without the
   * network and even while another action is busy. Work still in flight from the old session
   * cannot restore access: its completions check the access generation this bumps. Only a new
   * unlock, which creates a new session, unlocks again.
   */
  expireSession(): void {
    this.fail(
      new OwnerAccessExpired("Owner access expired or was locked. Unlock controls to continue."),
    );
  }

  async unlock(): Promise<void> {
    if (this.state.busy) return;
    this.publish({ busy: true, error: null, notice: null });
    try {
      await this.client.unlock(this.state.password);
      this.accessGeneration++;
      // Unlock may have learned whether the coordinator keeps sessions.
      this.publish({
        unlocked: true,
        password: "",
        visible: false,
        sessionsSupported: this.client.sessionsSupported,
        passwordFile: this.client.passwordFile,
      });
      await this.refresh();
    } catch (error) {
      this.fail(error);
    } finally {
      this.publish({ busy: false });
    }
  }

  private async refreshBrokerJobs(): Promise<BrokerReviewJob[]> {
    const [rebinds, deployments] = await Promise.all([
      this.client.listBrokers?.() ?? [],
      this.client.listBrokerDeployments?.() ?? [],
    ]);
    return [...deployments, ...rebinds];
  }

  /**
   * Another page of this browser can unlock the shared session cookie after this page locked
   * on an expired request. Only the server's session check restores access here; every
   * protected request still carries the cookie and is authorized by the server.
   */
  private async observeRestoredSession(generation: number): Promise<void> {
    if (
      !this.state.initialized ||
      this.state.unlocked ||
      this.state.busy ||
      !this.state.sessionsSupported
    )
      return;
    let authenticated = false;
    try {
      authenticated = await this.client.restoreSession();
    } catch {
      // Stay locked; the next refresh checks again.
      return;
    }
    // A local lock or expiry during the check wins over a stale authenticated answer.
    if (!authenticated || generation !== this.accessGeneration || this.state.busy) return;
    this.publish({ unlocked: true, error: null, password: "" });
  }

  /**
   * Lightweight boot/background check that fetches only the summary and enrollment state needed
   * by sidebar/header notices. Escalates to full admin queries automatically if the summary
   * reports an active restart or service notice.
   */
  async refreshBootStatus(): Promise<void> {
    await this.runRefresh("boot");
  }

  /** Periodic background refresh: lightweight while Maintenance is closed, full while open. */
  async pollRefresh(): Promise<void> {
    if (this.shouldRunBootOnlyRefresh()) {
      await this.refreshBootStatus();
      return;
    }
    await this.refresh();
  }

  async refresh(): Promise<void> {
    await this.runRefresh("full");
  }

  private async loadBootStatus(): Promise<InstallationBootStatus | null> {
    if (!this.client.bootStatus) return null;
    try {
      return await this.client.bootStatus();
    } catch (error) {
      if (error instanceof OwnerAccessExpired) throw error;
      return null;
    }
  }

  private hasLoadedAdminAttention(): boolean {
    const dismissals = this.state.healthDismissals;
    const queueNeedsRefresh = <
      T extends { id: string; status: string; stage?: string; target?: string; operation?: string },
    >(
      records: readonly T[],
      queue: HealthDismissalQueue,
      targetKey: (record: T) => string | null,
    ): boolean =>
      records.some((item) => item.status === "approved" || item.status === "running") ||
      recordsNeedingReview(withDismissals(records, dismissals, queue), targetKey).length > 0;

    const overview = this.state.instructionRequests;
    const hasPendingInstruction =
      overview?.requests.some(
        (request) =>
          request.status === "pending" && !instructionRequestIsStale(request, overview.revision),
      ) ?? false;

    const unresolvedSessionHostJobs = (this.state.sessionHost?.jobs ?? []).filter(
      (job) => !sessionHostFailureResolved(job, this.state.sessionHost?.status),
    );

    return (
      queueNeedsRefresh(this.state.jobs, "restart", byTarget) ||
      queueNeedsRefresh(this.state.helperJobs, "native-helper", byTarget) ||
      queueNeedsRefresh(this.state.brokerJobs, "preview-broker", byTarget) ||
      queueNeedsRefresh(this.state.monitorJobs, "preview-monitor", byTarget) ||
      queueNeedsRefresh(this.state.serviceQueue?.jobs ?? [], "maintenance-service", byTarget) ||
      queueNeedsRefresh(unresolvedSessionHostJobs, "session-host", byTargetAndOperation) ||
      hasPendingInstruction
    );
  }

  private applyBootStatus(
    bootStatus: InstallationBootStatus | null | undefined,
    generation: number,
  ): void {
    if (!bootStatus || !this.isCurrent(generation)) return;
    if (typeof bootStatus.liveDevError === "string" && bootStatus.liveDevError.length > 0) {
      // Preserve the last known Lab status on read failure (matching loadLiveDev semantics).
      this.publish({ liveDevError: bootStatus.liveDevError });
    } else if (bootStatus.liveDev !== undefined) {
      this.publish({
        liveDev: bootStatus.liveDev,
        liveDevError: null,
        ...(bootStatus.liveDev ? { liveDevFallbackMode: bootStatus.liveDev.mode } : {}),
      });
    }
  }

  private shouldLoadAdminDetails({
    scope,
    restartSummary,
    shouldQueryBootStatus,
    bootStatus,
  }: AdminDetailsDecision): boolean {
    if (scope === "full" || this.adminQueryRetainers > 0) return true;
    if (restartSummaryHasActiveNotice(restartSummary) || this.hasLoadedAdminAttention()) {
      return true;
    }
    return shouldQueryBootStatus && (bootStatus === null || bootStatus?.hasAttention === true);
  }

  private async runRefresh(scope: "boot" | "full"): Promise<void> {
    if (this.refreshing) {
      if (scope === "full") this.pendingFullRefresh = true;
      return;
    }
    this.refreshing = true;
    const generation = this.accessGeneration;
    const automationGeneration = this.automationGeneration;
    try {
      await this.observeRestoredSession(generation);
      const shouldQueryBootStatus =
        scope === "boot" && this.state.unlocked && typeof this.client.bootStatus === "function";
      const [restartSummary, , bootStatus] = await Promise.all([
        this.client.restartSummary(),
        this.refreshEnrollmentStatus(),
        shouldQueryBootStatus ? this.loadBootStatus() : Promise.resolve(undefined),
        ...(scope === "full" ? [this.refreshRecoveryAccess(), this.readServiceQueue(true)] : []),
      ]);
      this.publish({ restartSummary });
      if (!this.state.unlocked) return;
      this.applyBootStatus(bootStatus, generation);
      // A reply from before a Lock or a new unlock belongs to an ended session: it must not
      // decide anything for the current one, whose own queued refresh runs below.
      if (!this.isCurrent(generation)) return;
      if (
        !this.shouldLoadAdminDetails({ scope, restartSummary, shouldQueryBootStatus, bootStatus })
      ) {
        // A light-only cycle leaves the loaded details behind, so the next open reloads them.
        this.adminDetailsLoaded = false;
        return;
      }
      if (scope === "boot") {
        // This escalation runs recoveryAccess, serviceQueue, and loadAdminDetails, answering
        // every full refresh queued before it started; later ones still run in finally.
        this.pendingFullRefresh = false;
        await Promise.all([this.refreshRecoveryAccess(), this.readServiceQueue(true)]);
        if (!this.isCurrent(generation)) return;
      }
      await this.loadAdminDetails(generation, automationGeneration);
    } catch (error) {
      this.fail(error, generation);
    } finally {
      this.refreshing = false;
      if (this.pendingFullRefresh) {
        this.pendingFullRefresh = false;
        if (this.state.unlocked) void this.refresh();
      }
    }
  }

  private async loadAdminDetails(generation: number, automationGeneration: number): Promise<void> {
    const [
      jobs,
      profileSharing,
      helperJobs,
      monitorJobs,
      brokerJobs,
      daemonAutomation,
      maintenanceDelegation,
      devRepair,
      maintenanceStatus,
      sessionHost,
      instructionRequests,
      liveDev,
      customDomain,
    ] = await Promise.all([
      this.client.listRestarts(),
      this.client.profileSharingStatus(),
      this.client.listHelpers(),
      this.client.listMonitors?.() ?? Promise.resolve([]),
      this.refreshBrokerJobs(),
      this.client.daemonAutomation?.() ?? Promise.resolve(null),
      (this.client.maintenanceDelegation?.() ?? Promise.resolve(null))
        .then((delegation) => {
          if (
            generation === this.accessGeneration &&
            automationGeneration === this.automationGeneration
          )
            this.publish({ maintenanceDelegationError: null });
          return delegation;
        })
        .catch((error: unknown) => {
          if (error instanceof OwnerAccessExpired) throw error;
          if (
            generation === this.accessGeneration &&
            automationGeneration === this.automationGeneration
          )
            this.publish({
              maintenanceDelegationError: failureMessage(
                error,
                "Maintenance delegation is unavailable",
              ),
            });
          return this.state.maintenanceDelegation;
        }),
      this.client.devRepairStatus?.() ?? Promise.resolve({ available: false, preparingIds: [] }),
      this.client.maintenanceStatus?.() ?? Promise.resolve(null),
      // Neither of these cards blocks the rest of Installation controls: a coordinator that answers
      // in a shape this interface cannot parse leaves the card's last state and an error.
      (this.client.sessionHost?.() ?? Promise.resolve(null)).catch((error: unknown) => {
        if (error instanceof OwnerAccessExpired) throw error;
        if (this.isCurrent(generation)) {
          this.publish({
            sessionHostError:
              error instanceof Error ? error.message : "Session host status is unavailable",
          });
        }
        return this.state.sessionHost;
      }),
      (this.client.listInstructionRequests?.() ?? Promise.resolve(null)).catch((error: unknown) => {
        if (error instanceof OwnerAccessExpired) throw error;
        if (this.isCurrent(generation)) {
          this.publish({
            instructionError: failureMessage(error, "Instruction requests are unavailable"),
          });
        }
        return this.state.instructionRequests;
      }),
      this.loadLiveDev(generation),
      this.loadCustomDomain(generation),
    ]);
    if (generation !== this.accessGeneration) return;
    const targets = new Set(
      jobs
        .filter((job) => job.status === "approved" || job.status === "running")
        .map((job) => job.target),
    );
    const pending = jobs.toReversed().filter((job) => {
      if (job.status !== "pending") return false;
      if (job.update || job.sourceBatch || restartOperationView(job)) return true;
      if (targets.has(job.target)) return false;
      targets.add(job.target);
      return true;
    });
    this.adminDetailsLoaded = true;
    this.publish({
      jobs,
      devRepair,
      helperJobs,
      monitorJobs,
      brokerJobs,
      sessionHost,
      instructionRequests,
      liveDev,
      customDomain,
      pendingJobs: pending,
      profileSharing,
      ...(automationGeneration === this.automationGeneration
        ? { daemonAutomation, maintenanceStatus, maintenanceDelegation }
        : {}),
      lastUpdatedAt: new Date().toISOString(),
      error: null,
    });
    await this.refreshHealthDismissals();
  }

  /** Records a decision the owner made in this visit, before its result arrives. */
  private markDecided(id: string): void {
    if (this.state.decidedIds.includes(id)) return;
    this.publish({ decidedIds: [...this.state.decidedIds, id] });
  }

  /** A failed read keeps the last answer: Dismiss stays where it was offered. */
  private async refreshHealthDismissals(): Promise<void> {
    const dismissals = await (this.client.listHealthDismissals?.() ?? Promise.resolve(null)).catch(
      () => this.state.healthDismissals,
    );
    this.publish({ healthDismissals: dismissals });
  }

  /** Dismisses a failed record from System Health. It stays in its card's history. */
  async dismissHealthFailure(queue: HealthDismissalQueue, id: string): Promise<void> {
    if (this.state.busy || !this.client.dismissHealthFailure) return;
    this.publish({ busy: true, error: null, notice: null });
    const generation = this.accessGeneration;
    try {
      const healthDismissals = await this.client.dismissHealthFailure(queue, id);
      if (!this.isCurrent(generation)) return;
      this.publish({ healthDismissals });
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      this.publish({
        error: failureMessage(error, "Could not dismiss this. Refresh and try again."),
      });
    } finally {
      if (this.isCurrent(generation)) this.publish({ busy: false });
    }
  }

  refreshServiceQueue = (): Promise<void> => this.readServiceQueue(false);

  private async readServiceQueue(preserveError: boolean): Promise<void> {
    if (
      !this.state.unlocked ||
      !this.client.maintenanceServices ||
      this.state.serviceQueueRefreshing
    )
      return;
    const generation = this.accessGeneration;
    const previousError = this.state.serviceQueueError;
    this.publish({ serviceQueueRefreshing: true });
    try {
      const serviceQueue = await this.client.maintenanceServices();
      if (generation === this.accessGeneration)
        this.publish({
          serviceQueue,
          // A cancellation can fail while this read is in flight. Keep that error for review.
          serviceQueueError:
            preserveError || this.state.serviceQueueError !== previousError
              ? this.state.serviceQueueError
              : null,
        });
    } catch (error) {
      if (generation !== this.accessGeneration) return;
      if (error instanceof OwnerAccessExpired) this.fail(error);
      else
        this.publish({
          serviceQueueError:
            "Unable to refresh maintenance requests. Refresh before cancelling a request.",
        });
    } finally {
      if (generation === this.accessGeneration) this.publish({ serviceQueueRefreshing: false });
    }
  }

  cancelMaintenanceService = async (job: MaintenanceServiceView): Promise<void> => {
    if (this.state.busy || !this.state.unlocked || !this.client.cancelMaintenanceService) return;
    const current = this.state.serviceQueue?.jobs.find((item) => item.id === job.id);
    if (this.state.serviceQueueError || current?.revision !== job.revision || !current.cancelable) {
      this.publish({
        serviceQueueError: "Maintenance changed. Refresh and review its current receipt.",
      });
      return;
    }
    const generation = this.accessGeneration;
    this.publish({ busy: true, serviceQueueError: null });
    try {
      await this.client.cancelMaintenanceService(job);
      if (generation !== this.accessGeneration) return;
      this.publish({ notice: "Maintenance cancelled before dispatch." });
      await this.refreshServiceQueue();
    } catch (error) {
      if (generation !== this.accessGeneration) return;
      if (error instanceof OwnerAccessExpired) this.fail(error);
      else
        this.publish({
          serviceQueueError: failureMessage(error, "Maintenance cancellation failed."),
        });
    } finally {
      if (generation === this.accessGeneration) this.publish({ busy: false });
    }
  };

  refreshRecoveryAccess = async (): Promise<void> => {
    if (!this.state.unlocked || !this.client.recoveryAccess || this.state.recoveryAccessRefreshing)
      return;
    const generation = this.accessGeneration;
    this.publish({ recoveryAccessRefreshing: true });
    try {
      const status = await this.client.recoveryAccess();
      if (generation === this.accessGeneration)
        this.publish({ recoveryAccess: status, recoveryAccessError: null });
    } catch (error) {
      if (generation !== this.accessGeneration) return;
      if (error instanceof OwnerAccessExpired) this.fail(error);
      else
        this.publish({
          recoveryAccess: null,
          recoveryAccessError: "Unable to verify the recovery bookmark. Refresh to check again.",
        });
    } finally {
      if (generation === this.accessGeneration) this.publish({ recoveryAccessRefreshing: false });
    }
  };

  refreshEnrollmentStatus = async (): Promise<void> => {
    if (!this.state.unlocked || !this.client.enrollmentStatus || this.state.enrollmentRefreshing)
      return;
    const generation = this.accessGeneration;
    this.publish({ enrollmentRefreshing: true });
    try {
      const status = await this.client.enrollmentStatus();
      if (generation !== this.accessGeneration) return;
      this.publish({ enrollmentStatus: status, enrollmentError: null });
    } catch (error) {
      if (generation !== this.accessGeneration) return;
      if (error instanceof OwnerAccessExpired) this.fail(error);
      else
        this.publish({
          enrollmentError:
            "Unable to refresh installation status. Last known observations are retained.",
        });
    } finally {
      if (generation === this.accessGeneration) this.publish({ enrollmentRefreshing: false });
    }
  };

  async changeDaemonAutomation(enabled: boolean, service?: MaintenanceService): Promise<void> {
    const preference = this.state.daemonAutomation;
    if (
      this.state.busy ||
      !this.state.unlocked ||
      !preference ||
      !this.client.changeDaemonAutomation
    )
      return;
    const generation = this.accessGeneration;
    this.automationGeneration++;
    this.publish({
      busy: true,
      error: null,
      daemonAutomationError: null,
      notice: "Saving automatic maintenance preference...",
    });
    try {
      const saved = await this.client.changeDaemonAutomation(preference, enabled, service);
      if (generation !== this.accessGeneration) return;
      this.automationGeneration++;
      this.publish({
        daemonAutomation: saved,
        maintenanceStatus: null,
        notice: "Automatic maintenance preference saved.",
      });
    } catch (error) {
      if (generation !== this.accessGeneration) return;
      this.publish({
        notice: null,
        daemonAutomationError: toErrorMessage(error),
      });
      if (error instanceof OwnerAccessExpired) this.fail(error);
    } finally {
      if (generation === this.accessGeneration) this.publish({ busy: false });
    }
  }

  async changeMaintenanceDelegation(enabled: boolean): Promise<void> {
    const preference = this.state.maintenanceDelegation;
    if (
      this.state.busy ||
      !this.state.unlocked ||
      !preference?.available ||
      Boolean(this.state.maintenanceDelegationError) ||
      !this.client.changeMaintenanceDelegation
    )
      return;
    const generation = this.accessGeneration;
    this.automationGeneration++;
    this.publish({
      busy: true,
      error: null,
      daemonAutomationError: null,
      notice: "Saving full maintenance delegation...",
    });
    try {
      const saved = await this.client.changeMaintenanceDelegation(preference, enabled);
      if (generation !== this.accessGeneration) return;
      this.automationGeneration++;
      this.publish({
        maintenanceDelegation: saved,
        maintenanceStatus: null,
        notice: "Maintenance delegation saved. Existing service permissions are retained.",
      });
    } catch (error) {
      if (generation !== this.accessGeneration) return;
      this.publish({
        notice: null,
        daemonAutomationError: toErrorMessage(error),
      });
      if (error instanceof OwnerAccessExpired) this.fail(error);
    } finally {
      if (generation === this.accessGeneration) this.publish({ busy: false });
    }
  }

  /** The Delivery mode card never blocks the rest of Installation controls. */
  private async loadLiveDev(generation: number): Promise<LiveDevStatus | null> {
    try {
      const status = (await this.client.liveDev?.()) ?? null;
      if (this.isCurrent(generation)) this.publish({ liveDevError: null });
      return status;
    } catch (error) {
      if (error instanceof OwnerAccessExpired) throw error;
      if (this.isCurrent(generation)) {
        this.publish({ liveDevError: failureMessage(error, "Live dev mode is unavailable") });
      }
      return this.state.liveDev;
    }
  }

  async changeLiveDev(mode: LiveDevMode): Promise<void> {
    const status = this.state.liveDev;
    if (this.state.busy || !this.state.unlocked || !status || !this.client.changeLiveDev) return;
    if (mode === "live" && !status.available) return;
    const generation = this.accessGeneration;
    this.publish({ busy: true, error: null, liveDevError: null, notice: null });
    try {
      const saved = await this.client.changeLiveDev(status, mode);
      if (generation !== this.accessGeneration) return;
      this.publish({
        liveDev: saved,
        notice:
          mode === "live"
            ? "Live dev mode is on. Reload once the live dev server is ready."
            : "Reliable mode is on. Reload to use the published interface.",
      });
    } catch (error) {
      if (generation !== this.accessGeneration) return;
      this.publish({ liveDevError: toErrorMessage(error) });
      if (error instanceof OwnerAccessExpired) this.fail(error);
    } finally {
      if (generation === this.accessGeneration) this.publish({ busy: false });
    }
  }

  /** The Custom domain card never blocks the rest of Installation controls. */
  private async loadCustomDomain(generation: number): Promise<CustomDomainStatus | null> {
    try {
      const status = (await this.client.customDomain?.()) ?? null;
      if (this.isCurrent(generation)) this.publish({ customDomainError: null });
      return status;
    } catch (error) {
      if (error instanceof OwnerAccessExpired) throw error;
      if (this.isCurrent(generation)) {
        this.publish({ customDomainError: failureMessage(error, "Custom domain is unavailable") });
      }
      return this.state.customDomain;
    }
  }

  /** Saves the custom domain; the coordinator restarts by itself and Installation controls reconnect. */
  async changeCustomDomain(origin: string | null): Promise<void> {
    const status = this.state.customDomain;
    if (this.state.busy || !this.state.unlocked || !status?.available) return;
    if (!this.client.changeCustomDomain) return;
    const generation = this.accessGeneration;
    this.publish({ busy: true, error: null, customDomainError: null, notice: null });
    try {
      const saved = await this.client.changeCustomDomain(status, origin);
      if (generation !== this.accessGeneration) return;
      this.publish({
        customDomain: saved,
        notice:
          saved.lastChange?.status === "running"
            ? "The coordinator is restarting with the new domain. Agents keep running."
            : null,
      });
    } catch (error) {
      if (generation !== this.accessGeneration) return;
      this.publish({ customDomainError: toErrorMessage(error) });
      if (error instanceof OwnerAccessExpired) this.fail(error);
    } finally {
      if (generation === this.accessGeneration) this.publish({ busy: false });
    }
  }

  async decideBroker(job: BrokerReviewJob, action: BrokerAction): Promise<void> {
    this.markDecided(job.id);
    const current = this.state.brokerJobs.find((item) => item.id === job.id);
    if (!current || current.revision !== job.revision || current.planSha256 !== job.planSha256) {
      this.publish({
        helperError: "Broker request changed. Refresh and review its current bytes.",
      });
      return;
    }
    const reason = brokerActionDisabledReason(current, action, this.state);
    if (reason) {
      this.publish({ helperError: reason });
      return;
    }
    if (
      current.target === "preview-broker-deployment"
        ? !this.client.decideBrokerDeployment
        : !this.client.decideBroker
    ) {
      this.publish({ helperError: "Broker controls unavailable" });
      return;
    }
    this.publish({ busy: true, helperError: null });
    const generation = this.accessGeneration;
    try {
      const result =
        current.target === "preview-broker-deployment"
          ? await this.client.decideBrokerDeployment!(current, action)
          : await this.client.decideBroker!(current, action);
      if (!this.isCurrent(generation)) return;
      this.publish({
        brokerJobs: this.state.brokerJobs.map((item) => (item.id === result.id ? result : item)),
      });
      await this.refresh();
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      this.fail(error, generation);
      this.publish({
        error: null,
        helperError: failureMessage(error, "Broker decision unconfirmed. Refresh before retrying."),
      });
    } finally {
      if (this.isCurrent(generation)) this.publish({ busy: false });
    }
  }
  async decideMonitor(job: PreviewMonitorJob, action: MonitorAction): Promise<void> {
    this.markDecided(job.id);
    const current = this.state.monitorJobs.find((item) => item.id === job.id);
    if (!current || current.revision !== job.revision || current.planSha256 !== job.planSha256) {
      this.publish({
        helperError: "Monitor request changed. Refresh and review its current bytes.",
      });
      return;
    }
    const reason = monitorActionDisabledReason(current, action, this.state);
    if (reason) {
      this.publish({ helperError: reason });
      return;
    }
    if (!this.client.decideMonitor) {
      this.publish({ helperError: "Monitor controls unavailable" });
      return;
    }
    this.publish({ busy: true, helperError: null });
    const generation = this.accessGeneration;
    try {
      const result = await this.client.decideMonitor(current, action);
      if (!this.isCurrent(generation)) return;
      this.publish({
        monitorJobs: this.state.monitorJobs.map((item) => (item.id === result.id ? result : item)),
      });
      await this.refresh();
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      this.fail(error, generation);
      this.publish({
        error: null,
        helperError: failureMessage(
          error,
          "Monitor decision unconfirmed. Refresh before retrying.",
        ),
      });
    } finally {
      if (this.isCurrent(generation)) this.publish({ busy: false });
    }
  }
  dismissHelperError(): void {
    this.publish({ helperError: null });
  }

  dismissSessionHostError = (): void => {
    this.publish({ sessionHostError: null });
  };

  /** Creates an owner request; it only prepares a plan, which still needs its own approval. */
  async requestSessionHost(operation: SessionHostOperation): Promise<void> {
    const overview = this.state.sessionHost;
    if (!overview || !this.client.requestSessionHost) return;
    const reason = sessionHostRequestDisabledReason(operation, overview, this.state);
    if (reason) {
      this.publish({ sessionHostError: reason });
      return;
    }
    this.publish({ busy: true, sessionHostError: null });
    const generation = this.accessGeneration;
    try {
      const job = await this.client.requestSessionHost(
        operation,
        "Requested by the owner from Installation controls.",
      );
      if (!this.isCurrent(generation)) return;
      this.publish({ sessionHost: { ...overview, jobs: [...overview.jobs, job] } });
      await this.refresh();
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      this.failSessionHost(error, "Session host request unconfirmed. Refresh before retrying.");
    } finally {
      if (this.isCurrent(generation)) this.publish({ busy: false });
    }
  }

  async decideSessionHost(job: SessionHostJob, action: SessionHostAction): Promise<void> {
    this.markDecided(job.id);
    if (this.state.busy) return;
    const overview = this.state.sessionHost;
    const current = overview?.jobs.find((item) => item.id === job.id);
    if (
      !overview ||
      !current ||
      current.revision !== job.revision ||
      current.planSha256 !== job.planSha256
    ) {
      this.publish({
        sessionHostError: "Session host request changed. Refresh and review its current plan.",
      });
      return;
    }
    const reason = sessionHostActionDisabledReason(current, action, this.state);
    if (reason || !this.client.decideSessionHost) {
      this.publish({ sessionHostError: reason ?? "Session host controls are unavailable." });
      return;
    }
    this.publish({ busy: true, sessionHostError: null });
    const generation = this.accessGeneration;
    try {
      const result = await this.client.decideSessionHost(current, action);
      if (!this.isCurrent(generation)) return;
      this.publish({
        sessionHost: {
          ...overview,
          jobs: overview.jobs.map((item) => (item.id === result.id ? result : item)),
        },
      });
      await this.refresh();
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      this.failSessionHost(error, "Session host decision unconfirmed. Refresh before retrying.");
    } finally {
      if (this.isCurrent(generation)) this.publish({ busy: false });
    }
  }

  private failSessionHost(error: unknown, fallback: string): void {
    this.fail(error);
    // An expired owner session already locked the panel; other failures stay on the card.
    if (!this.state.unlocked) return;
    this.publish({
      error: null,
      sessionHostError: failureMessage(error, fallback),
    });
  }

  dismissInstructionError = (): void => {
    this.publish({ instructionError: null });
  };

  async decideInstructionRequest(
    request: InstructionRequest,
    decision: "approve" | "reject",
  ): Promise<void> {
    if (this.state.busy || !this.client.decideInstructionRequest) return;
    const current = this.state.instructionRequests?.requests.find((item) => item.id === request.id);
    if (!current || current.proposedSha256 !== request.proposedSha256) {
      this.publish({
        instructionError: "Instruction request changed. Refresh and review it again.",
      });
      return;
    }
    this.publish({ busy: true, error: null, instructionError: null, notice: null });
    const generation = this.accessGeneration;
    try {
      const result = await this.client.decideInstructionRequest(current, decision);
      if (!this.isCurrent(generation)) return;
      if (result.status === "stale")
        this.publish({ instructionError: result.detail ?? "Instructions changed first." });
      await this.refresh();
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      this.publish({
        instructionError: failureMessage(
          error,
          "Instruction decision unconfirmed. Refresh before retrying.",
        ),
      });
    } finally {
      if (this.isCurrent(generation)) this.publish({ busy: false });
    }
  }

  async decideHelper(job: NativeHelperJob, action: HelperReviewAction): Promise<void> {
    this.markDecided(job.id);
    if (this.state.busy) return;
    const current = this.state.helperJobs.find((item) => item.id === job.id);
    if (!current || current.revision !== job.revision || current.planSha256 !== job.planSha256) {
      this.publish({
        helperError: "Helper request changed. Refresh and review the current artifact.",
      });
      return;
    }
    const reason = helperActionDisabledReason(current, action, this.state);
    if (reason) {
      this.publish({ helperError: reason });
      return;
    }
    this.publish({ busy: true, error: null, helperError: null, notice: null });
    const generation = this.accessGeneration;
    try {
      const result = await this.client.decideHelper(current, action);
      if (!this.isCurrent(generation)) return;
      this.publish({
        helperJobs: this.state.helperJobs.map((item) => (item.id === result.id ? result : item)),
      });
      await this.refresh();
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      this.fail(error, generation);
      this.publish({
        error: null,
        helperError: failureMessage(
          error,
          "Helper decision unconfirmed. Refresh before retrying.",
        ).split(/\r\n|\r|\n/, 1)[0],
      });
    } finally {
      if (this.isCurrent(generation)) this.publish({ busy: false });
    }
  }

  async prepareDevRepair(job: RestartJob): Promise<void> {
    if (
      this.state.busy ||
      !this.state.unlocked ||
      !this.state.devRepair.available ||
      this.state.devRepair.preparingIds.includes(job.id) ||
      !this.client.prepareDevRepair
    )
      return;
    const current = this.state.jobs.find((item) => item.id === job.id);
    if (!current || current.revision !== job.revision) {
      this.publish({
        error: "Container request changed. Refresh before preparing repair.",
      });
      return;
    }
    this.publish({ busy: true, error: null, notice: null });
    const generation = this.accessGeneration;
    try {
      await this.client.prepareDevRepair(current);
      if (!this.isCurrent(generation)) return;
      this.publish({
        notice:
          "Container repair preparation started. Review the resulting source before installation; no restart is approved.",
      });
      await this.refresh();
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      this.fail(error, generation);
    } finally {
      if (this.isCurrent(generation)) this.publish({ busy: false });
    }
  }

  async decide(job: RestartJob, decision: RestartDecision): Promise<void> {
    this.markDecided(job.id);
    if (this.state.busy) return;
    this.publish({ busy: true, error: null, notice: null });
    const generation = this.accessGeneration;
    try {
      await this.client.decide(job, decision);
      if (!this.isCurrent(generation)) return;
      const notices = {
        approve: "Restart approved. Its progress is shown here.",
        "approve-when-idle":
          "Restart queued. It will run when no agents will be interrupted, even if you close this page.",
        "finish-current-turns": "New work is held while current turns finish.",
        "request-again": "Restart requested again. Review it before approving.",
        cancel: "Queued restart cancelled.",
        reject: "Restart request rejected.",
      };
      const notice = notices[decision];
      this.publish({ notice });
      await this.refresh();
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      if (error instanceof OwnerAccessExpired) this.fail(error, generation);
      // Not `error`: the next refresh clears that, and a refusal must outlast the refresh it causes.
      else
        this.publish({
          notice: failureMessage(error, "Installation request failed"),
          noticeFailed: true,
        });
    } finally {
      if (this.isCurrent(generation)) this.publish({ busy: false });
    }
  }

  async resolveProfileConflict(serverId: string, choice: "shared" | "environment"): Promise<void> {
    const snapshot = this.state.profileSharing;
    if (this.state.busy || !snapshot) return;
    this.publish({ busy: true, error: null, notice: null });
    const generation = this.accessGeneration;
    try {
      await this.client.resolveProfileConflict({
        serverId,
        expectedRevision: snapshot.revision,
        choice,
      });
      if (!this.isCurrent(generation)) return;
      await this.refresh();
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      this.fail(error, generation);
    } finally {
      if (this.isCurrent(generation)) this.publish({ busy: false });
    }
  }

  /** Whether work that began at `generation` still belongs to the current owner session. */
  private isCurrent(generation: number): boolean {
    return generation === this.accessGeneration;
  }

  /**
   * Records a failure. Given the generation the work began in, a failure from an older session,
   * such as an old request's 401 after a lock, expiry or new unlock, changes nothing.
   */
  private fail(error: unknown, generation?: number): void {
    if (generation !== undefined && !this.isCurrent(generation)) return;
    if (error instanceof OwnerAccessExpired) {
      this.accessGeneration++;
      this.adminDetailsLoaded = false;
      this.pendingFullRefresh = false;
      this.publish({
        unlocked: false,
        visible: false,
        busy: false,
        serviceQueue: null,
        serviceQueueError: null,
        serviceQueueRefreshing: false,
        lastUpdatedAt: null,
        password: "",
        jobs: [],
        helperJobs: [],
        monitorJobs: [],
        brokerJobs: [],
        helperError: null,
        sessionHost: null,
        sessionHostError: null,
        instructionRequests: null,
        instructionError: null,
        healthDismissals: null,
        decidedIds: [],
        pendingJobs: [],
        profileSharing: null,
        daemonAutomation: null,
        maintenanceDelegation: null,
        maintenanceDelegationError: null,
        liveDev: null,
        liveDevError: null,
        liveDevFallbackMode: this.state.liveDev?.mode ?? this.state.liveDevFallbackMode,
        customDomain: null,
        customDomainError: null,
        maintenanceStatus: null,
        daemonAutomationError: null,
        recoveryAccess: null,
        recoveryAccessError: null,
        recoveryAccessRefreshing: false,
        enrollmentStatus: null,
        enrollmentError: null,
        enrollmentRefreshing: false,
      });
    }
    this.publish({ error: failureMessage(error, "Installation request failed") });
  }
  private publish(update: Partial<InstallationPanelState>): void {
    this.state = {
      ...this.state,
      ...("notice" in update ? { noticeFailed: false } : {}),
      ...update,
    };
    for (const listener of this.listeners) listener();
  }
}

export function restartSummaryHasActiveNotice(summary: RestartSummary | null): boolean {
  if (!summary) return false;
  if (summary.requested > 0 || summary.queued > 0 || summary.running > 0) return true;
  const groups = [
    summary.serviceMaintenance,
    summary.previewBrokerDeployment,
    summary.previewBroker,
    summary.previewMonitor,
    summary.nativeHelper,
    summary.sessionHost,
  ];
  for (const group of groups) {
    if (!group) continue;
    for (const value of Object.values(group)) {
      if (typeof value === "number" && value > 0) return true;
    }
  }
  return false;
}

export function restartExplanation(reason: string): {
  summary: string;
  details: string;
} {
  const text = reason.replace(/^\(AI Generated\)\.?(?:\n\n|\r\n\r\n)/, "").trim();
  const [opening, ...details] = text.split(/\n\s*\n/);
  const sentences = opening.split(/(?<=[.!?])\s+(?=[A-Z])/);
  const change =
    /\b(?:activat(?:e[sd]?|ing)|add[sd]?|fix(?:es|ed)?|enabl(?:e[sd]?|ing)|updat(?:e[sd]?|ing)|improv(?:e[sd]?|ing))\b/i;
  const sentence = sentences.find((value) => change.test(value)) ?? sentences[0];
  const clause = sentence.split(/;\s*/).find((value) => change.test(value)) ?? sentence;
  const summary = clause
    .replace(/^this request\b/i, "This restart")
    .replace(/\b[0-9a-f]{40,64}\b/gi, "")
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "")
    .replace(/,?\s*version\s+\d+(?:\.\d+)+(?:[-.][\w]+)*/gi, "")
    .replace(/,?\s*source\s*(?=[.,;]|$)/gi, "")
    .replace(/\s+([.,;])/g, "$1")
    .replace(/[ \t]+/g, " ")
    .trim();
  return {
    summary,
    details: opening === summary ? details.join("\n\n") : text,
  };
}

export function restartNoticeVisible(job: RestartJob): boolean {
  if (job.status !== "pending") return true;
  return !job.sourceBatch || job.sourceBatch.status === "ready";
}

/** Pending requests and holds that have not dispatched can still be withdrawn. */
export function restartCancellable(job: RestartJob): boolean {
  if (job.status === "pending") return true;
  return job.status === "approved" && Boolean(job.whenIdle || job.continuationCaptureRequested);
}

/** Tells the owner why a delegated request is back in their queue. */
export function delegationOverdueNote(job: RestartJob): string | null {
  return job.delegationOverdue
    ? `Waiting longer than expected for ${job.delegationOverdue}.`
    : null;
}

export function restartBannerTitle(job: RestartJob): string {
  if (job.delegatedTo) return `Being handled by ${job.delegatedTo}`;
  if (job.factoryRuntimePlanSha256) {
    if (job.status === "running") return "Adopting Factory startup in the legacy container";
    if (job.finishCurrentTurns) return "Legacy container finishing turns for Factory adoption";
    if (job.status === "approved") return "Factory startup adoption queued";
    return "Factory startup adoption needs review";
  }
  const target =
    restartOperationView(job)?.target ??
    (job.target === "host" ? "Host daemon" : "Legacy container daemon");
  if (job.status === "running") {
    return job.update || job.sourceBatch ? `Updating ${target}` : `Restarting ${target}`;
  }
  if (job.finishCurrentTurns) return `${target} finishing current turns`;
  if (job.status === "approved") return `${target} restart queued`;
  if (job.sourceBatch && job.sourceBatch.status !== "ready") {
    const labels = {
      conflict: "update awaiting agent repair",
      preparing: "update is being checked",
      waiting: "update is waiting",
    };
    return `${target} ${labels[job.sourceBatch.status]}`;
  }
  return `${target} restart needs approval`;
}

export function restartBlockingReason(job: RestartJob): string | null {
  if (job.status !== "pending" || job.sourceBatch?.status !== "conflict") return null;
  const reasons = job.sourceBatch.contributions
    .filter((item) => item.status === "invalid" || item.status === "conflict")
    .map((item) => item.detail.split("\n")[0]!);
  return [...new Set(reasons)].join("; ") || job.detail;
}

export function restartRepairGuidance(job: RestartJob): string | null {
  if (!restartBlockingReason(job)) return null;
  if (job.target === "host")
    return "The requesting agent must repair this update before you can approve it. Leave it queued for repair, or choose Cancel update if you no longer want it. Your running version is unchanged.";
  return "On a compatible coordinator, Prepare container repair captures the installed Host source and preserves queued contributions for a new installation review. Otherwise the requesting agent must correct the source. You can cancel the update; your running version is unchanged.";
}

/**
 * A pending Dev supervisor repair whose target does not answer cannot finish
 * turns: there is no worker to hold. The reviewer instead approves the exact
 * plan immediately, which is the outage this repair exists to recover.
 */
export function supervisorRepairNeedsImmediateApproval(job: RestartJob): boolean {
  return (
    job.status === "pending" &&
    job.target === "container-daemon" &&
    Boolean(job.supervisorPlanSha256) &&
    Boolean(job.impact?.error)
  );
}

export function restartActionDisabledReason(
  job: RestartJob,
  action: "install" | "idle" | "finish",
  busy: boolean,
  supported = true,
): string | null {
  if (busy)
    return "Another installation action is in progress. Wait for it to finish, then try again.";
  if (action !== "install") {
    return supported
      ? null
      : "This restart mode is unavailable because the environment is disconnected or does not support it. Restore its connection or update its restart support, then retry.";
  }
  const blocker = restartBlockingReason(job);
  if (blocker) {
    const remedy = /release notes/i.test(blocker)
      ? "The submitting agent must reconcile the release-note history and resubmit the corrected source. Open Details to identify the blocked contributions."
      : "The submitting agent must resolve the listed source errors and resubmit. Open Details to identify the blocked contributions.";
    return `${restartRepairGuidance(job)} ${remedy}`;
  }
  if (job.sourceBatch?.status === "preparing")
    return "The coordinator is checking and combining the submitted source. Wait for preparation to finish; this button enables when the update is ready.";
  if (job.sourceBatch?.status === "waiting")
    return "This update is waiting for an earlier installation. Let that installation finish or cancel it in Installation controls, then review this request.";
  if (!job.update)
    return "No validated installation artifact is ready. The submitting agent must finish preparation and resubmit the update.";
  return null;
}

/** The same delayed Force escape hatch applies to ordinary Host and Dev restarts. */
export function restartForceDeadline(job: RestartJob): number | null {
  // Updates and source batches can hold for current turns too, so the owner can end the wait.
  // The server acts on an immediate approval only while they are approved and waiting for idle.
  if (
    (job.target !== "host" && job.target !== "container-daemon") ||
    ((job.update || job.sourceBatch) && !(job.status === "approved" && job.whenIdle)) ||
    restartOperationView(job) ||
    !job.approvedAt ||
    !["approved", "running"].includes(job.status)
  )
    return null;
  const deadline = Date.parse(job.approvedAt) + 60_000;
  return Number.isFinite(deadline) ? deadline : null;
}

const VERIFIED_WORKER_RECEIPT =
  /^Replacement worker \d+ is ready; (?:environment identity verified|retained generation observed without replay)\.?\s*/;

/** A finished restart's detail for the owner, without the coordinator's proof of the new process. */
export function restartOwnerDetail(job: Pick<RestartJob, "status" | "detail">): string {
  return job.status === "succeeded" ? job.detail.replace(VERIFIED_WORKER_RECEIPT, "") : job.detail;
}

export function restartRequestSummary(job: RestartJob): string {
  const dev = job.sourceBatch?.contributions.find(
    (item) => item.status !== "superseded" && item.requestedBy === "container-agent",
  );
  const reason = restartExplanation(dev?.reason ?? job.reason).summary;
  if (dev || job.requestedBy === "container-agent") {
    const origin =
      dev && job.requestedBy !== "container-agent"
        ? "Includes a legacy container request"
        : "Requested by a legacy container";
    const review = job.status === "pending" ? "; your approval is required" : "";
    return `${origin}${review}. ${reason}`;
  }
  if (job.automaticApproval) return `Automatically approved by installation policy. ${reason}`;
  return reason;
}

function failureMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? toErrorMessage(error) : fallback;
}

// Hosts are macOS (LaunchAgents), so pbcopy is always present. The path comes
// from the coordinator; single-quote it so spaces or quotes cannot break out.
export function passwordCopyCommand(passwordFile: string): string {
  return `pbcopy < '${passwordFile.replaceAll("'", `'\\''`)}'`;
}
