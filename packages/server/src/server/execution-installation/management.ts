import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { managementDelegationAuthority, type ManagementCredentials } from "./owner-delegation.js";
import { DaemonAutomation } from "./daemon-automation.js";
import { InstallationRestarts, RestartRequestError } from "./restarts.js";
import type { BootstrapReconciliationLedger } from "./coordinator-bootstrap.js";

const KindSchema = z.enum([
  "restart",
  "coordinator",
  "service",
  "broker-deployment",
  "broker-rebind",
  "monitor",
  "helper",
  "session-host",
  "coordinator-follow",
  "coordinator-settings",
  "installation-change",
  "lab-update",
  "source-upgrade",
  "release-upgrade",
]);
const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const CancellationSchema = z.strictObject({
  receiptId: z.string().uuid(),
  authorityRevision: DigestSchema,
  kind: KindSchema,
  id: z.string().uuid(),
  revision: z.string().uuid(),
  jobSha256: DigestSchema,
});
type Cancellation = z.infer<typeof CancellationSchema>;
interface ManagedJob {
  id: string;
  revision: string;
  status: string;
}
type UpgradeCancellation = "cancel" | "cancel-remaining";
/** Coordinator updates and settings changes; both restart the coordinator once approved. */
export interface CoordinatorRestartQueues {
  follow(): {
    list(): ManagedJob[];
    decide(id: string, revision: string, decision: "cancel"): ManagedJob;
  } | null;
  settings: {
    list(): ManagedJob[];
    decide(id: string, revision: string, decision: "cancel"): ManagedJob;
  };
  /** Installation changes Host agents requested; null until the server has created them. */
  installationChanges?: () => {
    list(): ManagedJob[];
    decide(id: string, revision: string, decision: "cancel"): ManagedJob;
  } | null;
  /** Lab self-updates running on a Lab installation; cancellable before any restart dispatches. */
  labUpdates?: () => {
    list(): Promise<ManagedJob[]>;
    cancel(id: string, revision: string, actor?: "owner" | "host-agent"): Promise<ManagedJob>;
  } | null;
  /** Source upgrades on a Stable installation, awaiting dispatch or paused at a safe wait. */
  sourceUpgrades?: () => {
    list(): ManagedJob[];
    decide(id: string, revision: string, decision: UpgradeCancellation): Promise<ManagedJob>;
  } | null;
  /** Release upgrades awaiting dispatch or paused at a safe wait. */
  releaseUpgrades?: () => {
    list(): ManagedJob[];
    decide(id: string, revision: string, decision: UpgradeCancellation): ManagedJob;
  } | null;
}
interface Queue {
  list(): ManagedJob[] | Promise<ManagedJob[]>;
  cancel(input: Cancellation): ManagedJob | Promise<ManagedJob>;
}
/**
 * An upgrade awaiting dispatch ends by `cancel`. A running one ends only by `cancel-remaining`:
 * the upgrader accepts it while the upgrade is paused at a safe wait, such as waiting for Dev's
 * current work, keeps the finished steps and refuses during any other running step.
 */
function upgradeCancellation(jobs: ManagedJob[], id: string): UpgradeCancellation {
  const job = jobs.find((item) => item.id === id);
  if (!job) throw new RestartRequestError("Installation request is missing");
  return job.status === "running" ? "cancel-remaining" : "cancel";
}
function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Decisions reuse the lifecycle owners. This surface cannot approve, grant authority,
 * replace a plan, or release a claimed execution. */
export class InstallationManagement {
  constructor(
    private readonly stateDir: string,
    private readonly restarts: InstallationRestarts,
    private readonly coordinator: BootstrapReconciliationLedger | undefined,
    private readonly credentials: () => ManagementCredentials,
    private readonly coordinatorRestarts?: CoordinatorRestartQueues,
  ) {}

  available() {
    return (
      typeof process.getuid === "function" &&
      new DaemonAutomation(this.stateDir, false).legacyPolicyAvailable()
    );
  }

  authority() {
    if (!this.available()) return null;
    try {
      return managementDelegationAuthority(this.stateDir, this.credentials());
    } catch {
      // Unreadable protected authority never advertises or enables management.
      return null;
    }
  }

  private assertAuthority(revision: string): void {
    if (this.authority()?.revision !== revision)
      throw new RestartRequestError("Installation management grant changed or is disabled");
  }

  private queues(): Record<z.infer<typeof KindSchema>, Queue> {
    const r = this.restarts;
    const planDecision = (
      input: Cancellation,
      jobs: { id: string; operation: string; planSha256: string }[],
    ) => {
      const job = jobs.find((item) => item.id === input.id);
      if (!job) throw new RestartRequestError("Installation request is missing");
      return {
        id: input.id,
        revision: input.revision,
        operation: job.operation,
        planSha256: job.planSha256,
        decision: "cancel",
      };
    };
    return {
      restart: {
        list: () => r.list(),
        cancel: (input) => {
          const job = r.list().find((item) => item.id === input.id);
          if (!job) throw new RestartRequestError("Installation request is missing");
          return r.decide(input.id, input.revision, job.status === "pending" ? "reject" : "cancel");
        },
      },
      coordinator: {
        list: () => this.coordinator?.list() ?? [],
        cancel: (input) => {
          if (!this.coordinator?.cancelUnderManagement)
            throw new RestartRequestError("Coordinator management cancellation is unavailable");
          const job = this.coordinator.list().find((item) => item.id === input.id);
          if (!job) throw new RestartRequestError("Coordinator request is missing");
          return this.coordinator.cancelUnderManagement(
            {
              id: input.id,
              revision: input.revision,
              planSha256: job.planSha256,
              decision: "cancel",
            },
            () => this.assertAuthority(input.authorityRevision),
          );
        },
      },
      service: {
        list: () => r.listServices(),
        cancel: (input) => r.cancelService(input.id, input.revision),
      },
      "broker-deployment": {
        list: () => r.listBrokerDeployments(),
        cancel: (input) => r.decideBrokerDeployment(planDecision(input, r.listBrokerDeployments())),
      },
      "broker-rebind": {
        list: () => r.listBrokers(),
        cancel: (input) => r.decideBroker(planDecision(input, r.listBrokers())),
      },
      monitor: {
        list: () => r.listMonitors(),
        cancel: (input) => r.decideMonitor(planDecision(input, r.listMonitors())),
      },
      helper: {
        list: () => r.listHelpers(),
        cancel: (input) => r.decideHelper(planDecision(input, r.listHelpers())),
      },
      "session-host": {
        list: () => r.listSessionHosts(),
        cancel: (input) => r.decideSessionHost(planDecision(input, r.listSessionHosts())),
      },
      "coordinator-follow": {
        list: () => this.coordinatorRestarts?.follow()?.list() ?? [],
        cancel: (input) => {
          const follow = this.coordinatorRestarts?.follow();
          if (!follow) throw new RestartRequestError("Coordinator updates are unavailable");
          return follow.decide(input.id, input.revision, "cancel");
        },
      },
      "installation-change": {
        list: () => this.coordinatorRestarts?.installationChanges?.()?.list() ?? [],
        cancel: (input) => {
          const changes = this.coordinatorRestarts?.installationChanges?.();
          if (!changes) throw new RestartRequestError("Installation changes are unavailable");
          return changes.decide(input.id, input.revision, "cancel");
        },
      },
      "coordinator-settings": {
        list: () => this.coordinatorRestarts?.settings.list() ?? [],
        cancel: (input) => {
          if (!this.coordinatorRestarts)
            throw new RestartRequestError("Coordinator settings changes are unavailable");
          return this.coordinatorRestarts.settings.decide(input.id, input.revision, "cancel");
        },
      },
      "lab-update": {
        list: () => this.coordinatorRestarts?.labUpdates?.()?.list() ?? [],
        cancel: (input) => {
          const lab = this.coordinatorRestarts?.labUpdates?.();
          if (!lab) throw new RestartRequestError("Lab self-updates are unavailable");
          return lab.cancel(input.id, input.revision, "host-agent");
        },
      },
      "source-upgrade": {
        list: () => this.coordinatorRestarts?.sourceUpgrades?.()?.list() ?? [],
        cancel: (input) => {
          const sources = this.coordinatorRestarts?.sourceUpgrades?.();
          if (!sources) throw new RestartRequestError("Source upgrades are unavailable");
          return sources.decide(
            input.id,
            input.revision,
            upgradeCancellation(sources.list(), input.id),
          );
        },
      },
      "release-upgrade": {
        list: () => this.coordinatorRestarts?.releaseUpgrades?.()?.list() ?? [],
        cancel: (input) => {
          const upgrades = this.coordinatorRestarts?.releaseUpgrades?.();
          if (!upgrades) throw new RestartRequestError("Release upgrades are unavailable");
          return upgrades.decide(
            input.id,
            input.revision,
            upgradeCancellation(upgrades.list(), input.id),
          );
        },
      },
    };
  }

  async snapshot() {
    const authority = this.authority();
    if (!authority) throw new RestartRequestError("Installation management is disabled");
    const queues = this.queues();
    const lists = await Promise.all(
      KindSchema.options.map(async (kind) =>
        (await queues[kind].list()).map((job) => ({
          kind,
          id: job.id,
          revision: job.revision,
          status: job.status,
          jobSha256: digest(job),
        })),
      ),
    );
    return {
      authority,
      jobs: lists.flat(),
      coordinatorCancellation: Boolean(this.coordinator?.cancelUnderManagement),
    };
  }

  async cancel(value: unknown) {
    const input = CancellationSchema.parse(value);
    this.assertAuthority(input.authorityRevision);
    const queue = this.queues()[input.kind];
    const job = (await queue.list()).find((item) => item.id === input.id);
    if (!job || job.revision !== input.revision || digest(job) !== input.jobSha256)
      throw new RestartRequestError(
        "Exact installation request changed; read management-status and use its revision and jobSha256",
      );
    const intent = {
      version: 1,
      actor: "host-agent",
      action: "cancel",
      ...input,
      at: new Date().toISOString(),
      status: "intent",
    };
    // Exclusive durable intent prevents a lost response from becoming a repeated effect.
    this.writeReceipt(input.receiptId, "intent", intent);
    this.assertAuthority(input.authorityRevision);
    const result = await queue.cancel(input);
    const receipt = {
      ...intent,
      status: "completed",
      result: {
        id: result.id,
        revision: result.revision,
        status: result.status,
        jobSha256: digest(result),
      },
    };
    this.writeReceipt(input.receiptId, "result", receipt);
    return receipt;
  }

  receipt(id: string) {
    z.string().uuid().parse(id);
    if (!this.authority()) throw new RestartRequestError("Installation management is disabled");
    const intent = JSON.parse(readFileSync(this.receiptPath(id, "intent"), "utf8"));
    try {
      return JSON.parse(readFileSync(this.receiptPath(id, "result"), "utf8"));
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      return {
        ...intent,
        status: "uncertain",
        detail: "Observe the retained request; do not replay cancellation.",
      };
    }
  }

  private receiptPath(id: string, phase: string) {
    return path.join(this.stateDir, `management-${id}-${phase}.json`);
  }

  private writeReceipt(id: string, phase: string, value: unknown) {
    const fd = openSync(
      this.receiptPath(id, phase),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeFileSync(fd, JSON.stringify(value) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const parent = openSync(this.stateDir, constants.O_RDONLY);
    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }
  }
}
