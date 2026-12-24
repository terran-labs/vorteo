import type { AgentAddress } from "@getpaseo/protocol/addresses";
import type { ArchiveWorkerRefusal } from "@getpaseo/protocol/archive-worker-refusal";
import {
  isClearableSubagent,
  isManagedWorkerBulkArchivable,
  managedWorkerGroupOnHost,
  managedWorkerHold,
  type ManagedWorkerFacts,
} from "./row-group";
import type { SubagentRow } from "./select";

export { hasFinishedTurn, isClearableSubagent } from "./row-group";

export type ArchiveFinishedStatus =
  | { kind: "idle" }
  | { kind: "archiving"; completedCount: number; totalCount: number };

/** Why Clear left a worker in the card: the daemon's reason, or one the card saw first. */
export type ArchiveKeptReason = Exclude<ArchiveWorkerRefusal, "gone"> | "connecting" | "not_failed";

/** A worker the result line names: its address and the label its row showed. */
export interface ArchiveFinishedWorker {
  address: AgentAddress;
  label: string;
}

/**
 * What the last Clear did, when anything was kept or could not be archived. It stays until it is
 * dismissed or Clear runs again, whatever else changes in the card, and names every worker it
 * kept or could not archive.
 */
export interface ArchiveFinishedResult {
  totalCount: number;
  clearedCount: number;
  kept: Array<{ reason: ArchiveKeptReason; workers: ArchiveFinishedWorker[] }>;
  failures: Array<{ message: string; workers: ArchiveFinishedWorker[] }>;
}

export interface ArchiveFinishedState {
  eligibleCount: number;
  status: ArchiveFinishedStatus;
  result: ArchiveFinishedResult | null;
}

export interface ArchiveFinishedOutcome {
  archivedPaseoIds: string[];
  dismissedProviderIds: string[];
  /** Kept in the card, with the reason. */
  skippedPaseoIds: string[];
  kept: Array<{ worker: ArchiveFinishedWorker; reason: ArchiveKeptReason }>;
  failures: Array<{ worker: ArchiveFinishedWorker; error: unknown }>;
}

/** The daemon's answer to one archive: archived (or already gone), or kept with a reason. */
export type ManagedArchiveAnswer =
  | { archived: true }
  | { refused: ArchiveWorkerRefusal | "connecting" };

/**
 * A worker as the store holds it now: its facts, archived, under another parent, or missing. A
 * missing worker proves nothing (the store may not have it yet, or lost its host), so only its
 * host can settle it.
 */
export type ManagedSubagentLookup = ManagedWorkerFacts | "archived" | "moved" | "missing";

export type BulkArchiveMode = "failed" | "stopped";

export interface ArchiveFinishedSubagentsDeps {
  /** Read again before each request. */
  getManagedSubagent: (address: AgentAddress) => ManagedSubagentLookup;
  /** Throws when the request could not be made or the host refused it for another rule. */
  /**
   * `guarded` names the archive the worker was selected under: the daemon's guarded archive for a
   * worker judged by the shared rule, main's plain archive for one judged by main's rule.
   */
  archiveManagedSubagent: (
    address: AgentAddress,
    options: { guarded: boolean },
  ) => Promise<ManagedArchiveAnswer>;
  /**
   * The host's guarded archive in a bulk mode, for the confirmed "Archive failed" and "Archive
   * all stopped". The host decides at the moment of archiving; the card's rule is only a preview.
   * Without it the bulk sweep archives nothing.
   */
  archiveBulkManagedSubagent?: (
    address: AgentAddress,
    mode: BulkArchiveMode,
  ) => Promise<ManagedArchiveAnswer>;
  /**
   * Reads a worker again from its host into the store. Resolves false when the host has no such
   * thread or has archived it; throws when the host cannot be asked.
   */
  refreshManagedSubagent?: (address: AgentAddress) => Promise<boolean>;
  /** After a Clear, with the hosts where it archived something, to refresh their lists once. */
  onArchivedOn?: (serverIds: readonly string[]) => void;
  dismissProviderSubagents: (ids: string[]) => void;
  /** The message a failure shows. */
  describeError?: (error: unknown) => string;
}

export interface ArchiveFinishedSubagents {
  getState(): ArchiveFinishedState;
  setRows(rows: readonly SubagentRow[]): void;
  subscribe(listener: () => void): () => void;
  archiveFinished(confirmed?: readonly AgentAddress[]): Promise<ArchiveFinishedOutcome>;
  archiveBulkStopped(
    mode: BulkArchiveMode,
    confirmed: readonly AgentAddress[],
  ): Promise<ArchiveFinishedOutcome>;
  dismissResult(): void;
}

/** Why the card itself would keep a worker that is not finished, by the rows' own rule. */
function keptReasonFor(worker: ManagedWorkerFacts): ArchiveKeptReason | null {
  // COMPAT(finishedWorkerArchive): a host without the shared rule keeps main's grouping.
  if (worker.mainFinishRule) {
    const group = managedWorkerGroupOnHost(worker);
    if (group === "finished") return null;
    if (group === "working") return "working";
    return worker.status === "error" ? "failed" : "needs_you";
  }
  const hold = managedWorkerHold(worker);
  if (hold) return hold;
  return worker.unfinishedBelow ? "subagents" : null;
}

/**
 * Why a confirmed bulk sweep (`Archive failed` / `Archive all stopped`) keeps a worker, read from
 * the host's current copy before asking the host. The card's allow list in
 * `isManagedWorkerBulkArchivable` is a preview; the host's guarded archive decides again.
 */
function bulkKeptReasonFor(
  worker: ManagedWorkerFacts,
  mode: BulkArchiveMode,
): ArchiveKeptReason | null {
  if (isManagedWorkerBulkArchivable(worker, mode)) return null;
  if (worker.hasRunningBelow || worker.unfinishedBelow) return "subagents";
  const hold = managedWorkerHold(worker);
  if (worker.turn.phase === "open" || hold === "working") return "working";
  if (hold === "needs_you") return "needs_you";
  if (hold === "waiting") return "waiting";
  return "not_failed";
}

/** What one Clear request did: archived, or kept with the reason, or not sent while connecting. */
export type ClearArchiveResult =
  | { archivedAt: string }
  | { refused: ArchiveWorkerRefusal | "connecting" };

/** The parts of a host connection that decide how Clear finished may archive a worker. */
export interface ClearArchiveConnection {
  /** The handshake of the connection now open; null while connecting or reconnecting. */
  serverInfo(): { features?: { finishedWorkerArchive?: boolean } | null } | null;
  /** Main's archive, which takes the workers below without checking them. */
  archivePlain(address: AgentAddress): Promise<{ archivedAt: string }>;
  /** The daemon's guarded archive, which refuses a worker that is not finished, with the reason. */
  archiveGuarded(
    address: AgentAddress,
  ): Promise<{ archivedAt: string } | { refused: ArchiveWorkerRefusal }>;
}

/** One Clear request: the worker, and the archive it was selected under. */
export interface ClearArchiveVariables extends AgentAddress {
  /** Selected under the daemon's guarded archive (shared rule), or main's plain one (main's rule). */
  guarded: boolean;
}

/**
 * The function a Clear finished archive mutation runs. It reads the host's handshake when it runs,
 * not when Clear was pressed, and sends only the archive the request was selected under: guarded
 * with guarded, plain with plain. If the host's capability is now different, in either direction,
 * or unknown because no handshake is in, it sends nothing and the worker is kept as "connecting":
 * the rows follow the new handshake and the owner can press Clear again. So a request paused
 * offline can never cross a daemon upgrade or rollback.
 */
export function clearArchiveMutationFn(
  connectionFor: (serverId: string) => ClearArchiveConnection | null,
): (request: ClearArchiveVariables) => Promise<ClearArchiveResult> {
  return async ({ guarded, ...address }) => {
    const connection = connectionFor(address.serverId);
    if (!connection) throw new Error("this app lost its connection");
    const info = connection.serverInfo();
    if (!info || (info.features?.finishedWorkerArchive === true) !== guarded) {
      return { refused: "connecting" };
    }
    if (guarded) return connection.archiveGuarded(address);
    // COMPAT(finishedWorkerArchive): a worker judged by main's rule keeps main's plain archive.
    return connection.archivePlain(address);
  };
}

/** Kept reasons in the order the result line lists them. */
const KEPT_ORDER: readonly ArchiveKeptReason[] = [
  "working",
  "needs_you",
  "waiting",
  "failed",
  "subagents",
  "moved",
  "not_finished",
  "not_failed",
  "connecting",
];

function managedRowIdentity(address: AgentAddress): string {
  return `paseo:${address.serverId}:${address.agentId}`;
}

function rowIdentity(row: SubagentRow): string {
  return row.kind === "paseo" ? managedRowIdentity(row.address) : `provider:${row.id}`;
}

function emptyOutcome(): ArchiveFinishedOutcome {
  return {
    archivedPaseoIds: [],
    dismissedProviderIds: [],
    skippedPaseoIds: [],
    kept: [],
    failures: [],
  };
}

function defaultDescribeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summarize(
  outcome: ArchiveFinishedOutcome,
  totalCount: number,
  describeError: (error: unknown) => string,
): ArchiveFinishedResult | null {
  if (outcome.kept.length === 0 && outcome.failures.length === 0) return null;
  const kept = KEPT_ORDER.flatMap((reason) => {
    const workers = outcome.kept
      .filter((item) => item.reason === reason)
      .map((item) => item.worker);
    return workers.length > 0 ? [{ reason, workers }] : [];
  });
  const failures: ArchiveFinishedResult["failures"] = [];
  for (const failure of outcome.failures) {
    const message = describeError(failure.error);
    const existing = failures.find((item) => item.message === message);
    if (existing) existing.workers.push(failure.worker);
    else failures.push({ message, workers: [failure.worker] });
  }
  return {
    totalCount,
    clearedCount: totalCount - outcome.kept.length - outcome.failures.length,
    kept,
    failures,
  };
}

/** The label a row shows, which the result line uses to name a worker. */
function rowLabel(row: SubagentRow): string {
  const label = (row.kind === "provider" ? (row.description ?? row.title) : row.title)?.trim();
  return label || row.id;
}

export function createArchiveFinishedSubagents(
  initialRows: readonly SubagentRow[],
  deps: ArchiveFinishedSubagentsDeps,
): ArchiveFinishedSubagents {
  let eligibleRows = initialRows.filter(isClearableSubagent);
  // Every row's label, so the result line can name a worker that has since left the card.
  const labels = new Map<string, string>();
  const rememberLabels = (rows: readonly SubagentRow[]) => {
    for (const row of rows) labels.set(rowIdentity(row), rowLabel(row));
  };
  rememberLabels(initialRows);
  let state: ArchiveFinishedState = {
    eligibleCount: eligibleRows.length,
    status: { kind: "idle" },
    result: null,
  };
  const listeners = new Set<() => void>();

  const setState = (next: ArchiveFinishedState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  const setRows = (rows: readonly SubagentRow[]) => {
    rememberLabels(rows);
    eligibleRows = rows.filter(isClearableSubagent);
    // The result line is about the last Clear, so other changes in the card leave it alone.
    if (state.eligibleCount !== eligibleRows.length) {
      setState({ ...state, eligibleCount: eligibleRows.length });
    }
  };

  const worker = (address: AgentAddress): ArchiveFinishedWorker => ({
    address,
    label: labels.get(managedRowIdentity(address)) ?? address.agentId,
  });

  const archiveFinished = (confirmed?: readonly AgentAddress[]) => {
    // A confirmed batch is exactly what the owner confirmed: each worker in it is checked again
    // before its request, and one that changed meanwhile is reported, not dropped.
    const providerRows = confirmed ? [] : eligibleRows.filter((row) => row.kind === "provider");
    const managed = (
      confirmed ?? eligibleRows.flatMap((row) => (row.kind === "paseo" ? [row.address] : []))
    ).map(worker);
    const totalCount = providerRows.length + managed.length;
    if (state.status.kind === "archiving" || totalCount === 0) {
      return Promise.resolve(emptyOutcome());
    }

    setState({
      eligibleCount: eligibleRows.length,
      status: { kind: "archiving", completedCount: 0, totalCount },
      result: null,
    });
    return runArchiveFinished(providerRows, managed, deps, (completedCount) => {
      setState({
        ...state,
        status: { kind: "archiving", completedCount, totalCount },
      });
    }).then((outcome) => {
      setState({
        eligibleCount: eligibleRows.length,
        status: { kind: "idle" },
        result: summarize(outcome, totalCount, deps.describeError ?? defaultDescribeError),
      });
      return outcome;
    });
  };

  const archiveBulkStopped = (mode: BulkArchiveMode, confirmed: readonly AgentAddress[]) => {
    const managed = confirmed.map(worker);
    const totalCount = managed.length;
    if (state.status.kind === "archiving" || totalCount === 0) {
      return Promise.resolve(emptyOutcome());
    }

    setState({
      eligibleCount: eligibleRows.length,
      status: { kind: "archiving", completedCount: 0, totalCount },
      result: null,
    });
    return runArchiveBulkStopped(mode, managed, deps, (completedCount) => {
      setState({
        ...state,
        status: { kind: "archiving", completedCount, totalCount },
      });
    }).then((outcome) => {
      setState({
        eligibleCount: eligibleRows.length,
        status: { kind: "idle" },
        result: summarize(outcome, totalCount, deps.describeError ?? defaultDescribeError),
      });
      return outcome;
    });
  };

  return {
    getState: () => state,
    setRows,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    archiveFinished,
    archiveBulkStopped,
    dismissResult() {
      if (state.result) setState({ ...state, result: null });
    },
  };
}

async function runArchiveBulkStopped(
  mode: BulkArchiveMode,
  managed: readonly ArchiveFinishedWorker[],
  deps: ArchiveFinishedSubagentsDeps,
  reportProgress: (completedCount: number) => void,
): Promise<ArchiveFinishedOutcome> {
  let completedCount = 0;
  const outcome = emptyOutcome();
  const archivedOn = new Set<string>();
  for (const item of managed) {
    const archived = await archiveOneBulk(mode, item, deps, outcome);
    if (archived) archivedOn.add(item.address.serverId);
    completedCount += 1;
    reportProgress(completedCount);
  }
  if (archivedOn.size > 0) deps.onArchivedOn?.([...archivedOn]);
  return outcome;
}

async function archiveOneBulk(
  mode: BulkArchiveMode,
  worker: ArchiveFinishedWorker,
  deps: ArchiveFinishedSubagentsDeps,
  outcome: ArchiveFinishedOutcome,
): Promise<boolean> {
  const { address } = worker;
  const id = address.agentId;
  const keep = (reason: ArchiveKeptReason) => {
    outcome.skippedPaseoIds.push(id);
    outcome.kept.push({ worker, reason });
    return false;
  };
  const archived = () => {
    outcome.archivedPaseoIds.push(id);
    return true;
  };
  let current = deps.getManagedSubagent(address);
  if (!deps.archiveBulkManagedSubagent) {
    outcome.failures.push({ worker, error: new Error(UNCONFIRMED) });
    return false;
  }
  // Read the host's copy first so a worker it would keep is named without a request; the host
  // still decides when it archives.
  if (deps.refreshManagedSubagent) {
    const fresh = await readFromHost(address, deps);
    if (fresh === null) {
      outcome.failures.push({ worker, error: new Error(UNCONFIRMED) });
      return false;
    }
    current = fresh;
  }
  if (current === "missing") {
    outcome.failures.push({ worker, error: new Error(UNCONFIRMED) });
    return false;
  }
  if (current === "moved") return keep("moved");
  // A read that finds no thread is not proof of an archive: the host's answer below says which.
  const kept = current === "archived" ? null : bulkKeptReasonFor(current, mode);
  if (kept) return keep(kept);
  let answer: ManagedArchiveAnswer;
  try {
    answer = await deps.archiveBulkManagedSubagent(address, mode);
  } catch (error) {
    outcome.failures.push({ worker, error });
    return false;
  }
  if ("archived" in answer) return archived();
  await deps.refreshManagedSubagent?.(address).catch(() => true);
  if (answer.refused !== "gone") return keep(answer.refused);
  outcome.failures.push({ worker, error: new Error(GONE) });
  return false;
}

async function runArchiveFinished(
  providerRows: readonly SubagentRow[],
  managed: readonly ArchiveFinishedWorker[],
  deps: ArchiveFinishedSubagentsDeps,
  reportProgress: (completedCount: number) => void,
): Promise<ArchiveFinishedOutcome> {
  const providerIds = providerRows.map((row) => row.id);
  let completedCount = 0;
  const outcome = emptyOutcome();

  if (providerIds.length > 0) {
    deps.dismissProviderSubagents(providerIds);
    outcome.dismissedProviderIds.push(...providerIds);
    completedCount += providerIds.length;
    reportProgress(completedCount);
  }

  const archivedOn = new Set<string>();
  for (const item of managed) {
    const archived = await archiveOne(item, deps, outcome);
    if (archived) archivedOn.add(item.address.serverId);
    completedCount += 1;
    reportProgress(completedCount);
  }
  if (archivedOn.size > 0) deps.onArchivedOn?.([...archivedOn]);
  return outcome;
}

/** Reads a worker again from its host; null when the host could not be asked. */
async function readFromHost(
  address: AgentAddress,
  deps: ArchiveFinishedSubagentsDeps,
): Promise<ManagedSubagentLookup | null> {
  if (!deps.refreshManagedSubagent) return null;
  try {
    // No such thread on its host, or an archived one: what Clear asked for.
    if (!(await deps.refreshManagedSubagent(address))) return "archived";
  } catch {
    return null;
  }
  return deps.getManagedSubagent(address);
}

const UNCONFIRMED = "Its host could not confirm this worker";
const GONE = "Its host has no such thread";

/** Archives one confirmed worker, or records why not. True when it was archived. */
async function archiveOne(
  worker: ArchiveFinishedWorker,
  deps: ArchiveFinishedSubagentsDeps,
  outcome: ArchiveFinishedOutcome,
): Promise<boolean> {
  const { address } = worker;
  const id = address.agentId;
  const keep = (reason: ArchiveKeptReason) => {
    outcome.skippedPaseoIds.push(id);
    outcome.kept.push({ worker, reason });
    return false;
  };
  const archived = () => {
    outcome.archivedPaseoIds.push(id);
    return true;
  };
  let current = deps.getManagedSubagent(address);
  // A worker the card no longer has, or would keep, is read again from its host first: the
  // card's copy may be stale, and only the host can say it is archived.
  if (
    current === "missing" ||
    current === "moved" ||
    (typeof current === "object" && keptReasonFor(current))
  ) {
    const fresh = await readFromHost(address, deps);
    if (fresh) current = fresh;
  }
  if (current === "missing") {
    outcome.failures.push({ worker, error: new Error(UNCONFIRMED) });
    return false;
  }
  if (current === "archived") return archived();
  if (current === "moved") return keep("moved");
  const kept = keptReasonFor(current);
  if (kept) return keep(kept);
  let answer: ManagedArchiveAnswer;
  try {
    answer = await deps.archiveManagedSubagent(address, { guarded: !current.mainFinishRule });
  } catch (error) {
    outcome.failures.push({ worker, error });
    return false;
  }
  if ("archived" in answer) return archived();
  // The host knew better than this card's copy: read the worker again so the card catches up.
  await deps.refreshManagedSubagent?.(address).catch(() => true);
  return answer.refused === "gone" ? archived() : keep(answer.refused);
}

const KEPT_WORDS: Record<ArchiveKeptReason, string> = {
  working: "started working again",
  needs_you: "now needs you",
  waiting: "is waiting on something that will wake it",
  failed: "failed",
  subagents: "has subagents that are not finished",
  moved: "no longer belongs to this thread",
  not_finished: "is no longer finished",
  not_failed: "is no longer failed",
  connecting: "was not sent because its host reconnected",
};

// A host refuses every thread archive in a workspace that has a schedule. Say so in the card's
// words rather than the workspace archive's.
const SCHEDULE_RULE = "Remove schedules to archive";

function names(workers: readonly ArchiveFinishedWorker[]): string {
  return workers.map((item) => item.label).join(", ");
}

/**
 * One failure, naming its workers. A host refuses every thread archive in a workspace that has a
 * schedule; that refusal gets the card's words, for the workers it stopped only.
 */
function describeFailure(failure: ArchiveFinishedResult["failures"][number]): string {
  if (failure.message.includes(SCHEDULE_RULE)) {
    const them = failure.workers.length === 1 ? "it" : "them";
    return `${names(failure.workers)}: their top-level thread has a schedule, and while it stands no thread under it can be archived. Complete or remove the schedule to clear ${them}`;
  }
  return `${names(failure.workers)}: ${failure.message.replace(/\.$/, "")}`;
}

/** The line under the card's heading after a Clear that kept or could not archive something. */
export function describeArchiveFinishedResult(result: ArchiveFinishedResult): string {
  const keptCount = result.kept.reduce((sum, item) => sum + item.workers.length, 0);
  const failedCount = result.failures.reduce((sum, item) => sum + item.workers.length, 0);
  const failures = result.failures.map(describeFailure).join("; ");
  if (result.clearedCount === 0 && keptCount === 0) return `Nothing was cleared. ${failures}.`;
  const parts = [`Cleared ${result.clearedCount} of ${result.totalCount}.`];
  if (keptCount > 0) {
    const reasons = result.kept.map((item) => `${names(item.workers)} ${KEPT_WORDS[item.reason]}`);
    parts.push(`Kept ${keptCount}: ${reasons.join("; ")}.`);
  }
  if (failedCount > 0) parts.push(`${failedCount} could not be archived. ${failures}.`);
  return parts.join(" ");
}

const BULK_ARCHIVE_LISTED = 10;

/**
 * The confirmation names exactly the sub-agents that will be archived (up to ten, then a count),
 * so nothing is archived that the owner did not see. The host may still keep one that changed.
 */
export function bulkArchiveMessage(targets: readonly SubagentRow[], keeps: string): string {
  const listed = targets.slice(0, BULK_ARCHIVE_LISTED).map((row) => `• ${row.title || row.id}`);
  const more = targets.length - BULK_ARCHIVE_LISTED;
  return [
    ...listed,
    ...(more > 0 ? [`• and ${more} more`] : []),
    "",
    keeps,
    "Any that change before the archive are kept. Archived threads stay readable in History.",
  ].join("\n");
}
