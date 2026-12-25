import { formatSystemNotificationPrompt } from "./agent-messages/index.js";
export {
  formatSystemNotificationPrompt,
  isSystemInjectedEnvelope,
} from "./agent-messages/index.js";
import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import type { AgentPermissionRequest } from "./agent-sdk-types.js";
import { prepareAgentMessage, type AgentPromptSource } from "./agent-messages/index.js";
import type { Logger } from "pino";
import { randomUUID } from "node:crypto";
import { isAccountOrderHoldError } from "./account-order/hold-error.js";
import { automaticQueueItemId } from "../message-queue/automatic-items.js";

import type { AgentPromptInput, AgentRunOptions, AgentStreamEvent } from "./agent-sdk-types.js";
import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import type { AgentStorage } from "./agent-storage.js";
import { ensureAgentLoaded } from "./agent-loading.js";
import { isStaleProviderSessionError } from "./stale-provider-session-error.js";
import type { ActiveTurnBehavior } from "@getpaseo/protocol/messages";

export type AgentUnarchiveController = Pick<AgentManager, "notifyAgentState" | "unarchiveSnapshot">;

export type AgentRunController = Pick<
  AgentManager,
  | "getAgent"
  | "tryRunOutOfBand"
  | "hasInFlightRun"
  | "reloadStalePluginSession"
  | "replaceAgentRun"
  | "steerOrReplaceActiveTurn"
  | "streamAgent"
> & {
  reloadAgentSession(agentId: string): Promise<unknown>;
  prepareAccountOrderTurn?(agentId: string): Promise<"ready" | "hold" | "floor-wait">;
  queueOwnerMessage?(agentId: string, messageId: string, text: string): Promise<void>;
  appendDaemonJournal?(agentId: string, text: string): Promise<void>;
};

export interface StartAgentRunOptions {
  /** Called after selecting the run, before consuming its events. */
  onDispatch?: (disposition: PromptDispatchDisposition) => void;
  /**
   * The model took a prompt that joined a running turn: when its provider says so, or as soon as
   * the provider accepts it if it cannot say. Not called for a prompt that starts a turn, one the
   * provider gave back unread, or one still unread when a turn of the thread is canceled.
   */
  onSteerTaken?: () => void;
  replaceRunning?: boolean;
  /** Set only for an owner send that can follow the account order. */
  applyAccountOrder?: boolean;
  activeTurnBehavior?: ActiveTurnBehavior;
  runOptions?: AgentRunOptions;
  /** Ask the provider to deny permissions blocking this steer. */
  clearPendingPermissions?: boolean;
  /**
   * With activeTurnBehavior "steer": when the running turn cannot take the prompt, return
   * "deferred" instead of cancelling that turn. The caller owns redelivery.
   */
  deferWhenBusy?: boolean;
  /**
   * Settle only once the provider has taken the prompt, also when a stale session is reopened for
   * it first. Everybody else is answered at once, and the start and its retry go on behind them.
   */
  waitForStart?: boolean;
}

export type PromptDispatchDisposition = "out_of_band" | "steered" | "turn_started";
/**
 * "deferred" means nothing reached the provider; only deferWhenBusy callers receive it. "queued"
 * means the owner's account order held an owner send, which now waits in the thread's queue.
 */
export type AgentRunDispatchDisposition = PromptDispatchDisposition | "deferred" | "queued";

/** Said when an owner send the account order holds cannot wait in the thread's queue. */
export const ACCOUNT_ORDER_HOLD_REFUSAL =
  "Not sent: this thread's account would now bill per use, and no other account in your order has usage left. Your message and its images or attachments are still in the composer. Send it again when an account has usage, or send the text alone to queue it.";

async function accountOrderHolds(
  agentManager: AgentRunController,
  agentId: string,
  options: StartAgentRunOptions | undefined,
): Promise<boolean> {
  if (!options?.applyAccountOrder) return false;
  // Only "hold" stops the owner's own message: at a connection's floor ("floor-wait") it goes
  // out, because the floor keeps usage back from automatic work, not from the owner.
  return (await agentManager.prepareAccountOrderTurn?.(agentId)) === "hold";
}

/**
 * An owner send the account order holds waits in the thread's queue and goes out when the order
 * admits it. The queue carries text and uploaded files only, so a send with images or
 * attachments is refused instead; the composer keeps it for the owner to send again.
 */
async function holdForAccountOrder(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  options: StartAgentRunOptions | undefined,
): Promise<{ disposition: AgentRunDispatchDisposition }> {
  if (typeof prompt !== "string" || !agentManager.queueOwnerMessage)
    throw new Error(ACCOUNT_ORDER_HOLD_REFUSAL);
  await agentManager.queueOwnerMessage(
    agentId,
    options?.runOptions?.clientMessageId ?? randomUUID(),
    prompt,
  );
  return { disposition: "queued" };
}

/** The replacing default keeps upstream's three-argument call. */
function furtherSteerArguments({
  deferWhenBusy,
  onSteerTaken,
}: StartAgentRunOptions): [fallback?: "replace" | "defer", onTaken?: () => void] {
  if (onSteerTaken) return [deferWhenBusy ? "defer" : "replace", onSteerTaken];
  return deferWhenBusy ? ["defer"] : [];
}

async function steerOrReplaceActiveRun(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  options: StartAgentRunOptions | undefined,
): Promise<
  | { disposition: "steered" }
  | { disposition: "deferred" }
  | {
      disposition: "turn_started";
      iterator: AsyncGenerator<import("./agent-sdk-types.js").AgentStreamEvent>;
    }
  | null
> {
  if (options?.activeTurnBehavior !== "steer") {
    return null;
  }
  const steerOptions = options.clearPendingPermissions
    ? { ...options.runOptions, clearPendingPermissions: true }
    : options.runOptions;
  const result = await agentManager.steerOrReplaceActiveTurn(
    agentId,
    prompt,
    steerOptions,
    ...furtherSteerArguments(options),
  );
  if (result.status === "steered") {
    return { disposition: "steered" };
  }
  if (result.status === "busy") {
    return { disposition: "deferred" };
  }
  if (result.status === "replaced") {
    return { disposition: "turn_started", iterator: result.iterator };
  }
  return null;
}

async function startOrReplaceRun(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  options: StartAgentRunOptions | undefined,
): Promise<{
  iterator: AsyncGenerator<import("./agent-sdk-types.js").AgentStreamEvent>;
  replaced: boolean;
}> {
  const replaced = Boolean(options?.replaceRunning && agentManager.hasInFlightRun(agentId));
  const iterator = replaced
    ? await agentManager.replaceAgentRun(agentId, prompt, options?.runOptions)
    : agentManager.streamAgent(agentId, prompt, options?.runOptions);
  return { iterator, replaced };
}

async function drainAgentRunIterator(
  iterator: AsyncGenerator<import("./agent-sdk-types.js").AgentStreamEvent>,
): Promise<void> {
  for await (const _ of iterator) {
    // Events are broadcast via AgentManager subscribers.
  }
}

export async function startAgentRun(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  logger: Logger,
  options?: StartAgentRunOptions,
): Promise<{ disposition: AgentRunDispatchDisposition }> {
  const snapshot = agentManager.getAgent(agentId);
  logger.trace(
    {
      agentId,
      provider: snapshot?.provider,
      providerSessionId: snapshot?.persistence?.sessionId ?? undefined,
      turnId: snapshot?.activeForegroundTurnId ?? undefined,
      promptType: typeof prompt === "string" ? "string" : "structured",
      hasRunOptions: Boolean(options?.runOptions),
      replaceRunning: Boolean(options?.replaceRunning),
    },
    "agent.session.start_stream.request",
  );
  // Out-of-band commands (e.g. /goal pause) must run WITHOUT canceling an
  // in-flight turn — replaceAgentRun would interrupt the running turn. The
  // intercept lives at this layer so it covers every prompt entrypoint.
  if (await agentManager.tryRunOutOfBand(agentId, prompt, options?.runOptions)) {
    options?.onDispatch?.("out_of_band");
    return { disposition: "out_of_band" };
  }
  // The owner's own send: the reservation knows it by this mark, so no floor holds it.
  if (options?.applyAccountOrder)
    options = { ...options, runOptions: { ...options.runOptions, ownerTurn: true } };
  try {
    await agentManager.reloadStalePluginSession(agentId);
    return await startAgentRunInner(agentManager, agentId, prompt, logger, options);
  } catch (error) {
    if (!isStaleProviderSessionError(error)) throw error;
    logger.info({ agentId, err: error }, "Provider session went stale; reopening from persistence");
    // The live session belongs to a retired plugin runtime. Reload swaps in a
    // fresh session on the current runtime while preserving history and labels.
    await agentManager.reloadAgentSession(agentId);
    return await startAgentRunInner(agentManager, agentId, prompt, logger, options);
  }
}

async function startAgentRunInner(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  logger: Logger,
  options?: StartAgentRunOptions,
): Promise<{ disposition: AgentRunDispatchDisposition }> {
  const snapshot = agentManager.getAgent(agentId);
  let steered: Awaited<ReturnType<typeof steerOrReplaceActiveRun>>;
  try {
    steered = await steerOrReplaceActiveRun(agentManager, agentId, prompt, options);
  } catch (error) {
    return await ownerSendHeld(error, agentManager, agentId, prompt, options);
  }
  if (steered?.disposition === "steered") {
    options?.onDispatch?.("steered");
    return steered;
  }
  if (steered?.disposition === "deferred") return steered;
  // A run still in flight would be replaced below; a deferring caller waits for it instead.
  if (options?.deferWhenBusy && agentManager.hasInFlightRun(agentId)) {
    return { disposition: "deferred" };
  }
  // The owner's account order: this asynchronous admission may move the thread or hold the turn
  // early, but never authorizes it. The reservation's own synchronous check does, whichever
  // route reaches it (start, replace, steer fallback, deferred load, stale retry).
  if (!steered && (await accountOrderHolds(agentManager, agentId, options)))
    return await holdForAccountOrder(agentManager, agentId, prompt, options);
  let started: Awaited<ReturnType<typeof startOrReplaceRun>>;
  try {
    started = steered
      ? { iterator: steered.iterator, replaced: true }
      : await startOrReplaceRun(agentManager, agentId, prompt, options);
  } catch (error) {
    return await ownerSendHeld(error, agentManager, agentId, prompt, options);
  }
  options?.onDispatch?.("turn_started");
  if (options?.waitForStart) {
    await waitForFirstEvent(agentManager, agentId, started.iterator, logger, options);
  }
  drainInBackground(agentManager, agentId, prompt, started, logger, options, snapshot);
  return { disposition: "turn_started" };
}

/**
 * The first event comes once the provider has taken the prompt. A stale session fails here instead,
 * so startAgentRun reopens it and starts again while its caller still waits.
 */
async function waitForFirstEvent(
  agentManager: AgentRunController,
  agentId: string,
  iterator: AsyncGenerator<AgentStreamEvent>,
  logger: Logger,
  options: StartAgentRunOptions,
): Promise<void> {
  const first = iterator.next();
  try {
    await withStartTimeout(agentManager, agentId, options.runOptions?.startSignal, (until) =>
      Promise.race([first, rejectOnAbort(until)]),
    );
  } catch (error) {
    // Nobody waits any more, but a turn that still begins has to run to its end.
    drainAgentRunIterator(iterator).catch((err: unknown) => {
      logger.error({ err, agentId }, "Agent stream failed");
    });
    throw error;
  }
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

/** Drains a started turn in the background, reopening a stale session once. */
function drainInBackground(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  { iterator, replaced }: Awaited<ReturnType<typeof startOrReplaceRun>>,
  logger: Logger,
  options: StartAgentRunOptions | undefined,
  snapshot: ReturnType<AgentRunController["getAgent"]>,
): void {
  logger.trace(
    {
      agentId,
      provider: snapshot?.provider,
      providerSessionId: snapshot?.persistence?.sessionId ?? undefined,
      shouldReplace: replaced,
    },
    "agent.session.start_stream.iterator_returned",
  );
  void (async () => {
    try {
      try {
        await drainAgentRunIterator(iterator);
      } catch (error) {
        if (!isStaleProviderSessionError(error)) throw error;
        logger.info(
          { agentId, err: error },
          "Provider session went stale; reopening from persistence",
        );
        await agentManager.reloadAgentSession(agentId);
        const retry = await startOrReplaceRun(agentManager, agentId, prompt, options);
        await drainAgentRunIterator(retry.iterator);
      }
      logger.trace(
        {
          agentId,
          provider: snapshot?.provider,
          providerSessionId: snapshot?.persistence?.sessionId ?? undefined,
        },
        "agent.session.iterator.drained",
      );
    } catch (error) {
      // A deferred load or a stale retry reached the reservation after the reply said
      // "turn_started", and the account order held it there.
      if (isAccountOrderHoldError(error)) {
        await keepHeldTurn(agentManager, agentId, prompt, options, logger);
        return;
      }
      logger.trace(
        {
          agentId,
          provider: snapshot?.provider,
          providerSessionId: snapshot?.persistence?.sessionId ?? undefined,
          err: error,
        },
        "agent.session.iterator.error",
      );
      logger.error({ err: error, agentId }, "Agent stream failed");
    } finally {
      options?.runOptions?.ownerCommandDelivery?.refusePending();
    }
  })();
}

/** An owner send the reservation held becomes the existing hold; any other failure stays. */
async function ownerSendHeld(
  error: unknown,
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  options: StartAgentRunOptions | undefined,
): Promise<{ disposition: AgentRunDispatchDisposition }> {
  if (!options?.applyAccountOrder || !isAccountOrderHoldError(error)) throw error;
  return await holdForAccountOrder(agentManager, agentId, prompt, options);
}

/**
 * A turn held after its caller was already told it started: its text waits in the thread's
 * queue; one with images or attachments cannot, so the thread's journal says it was not sent.
 */
async function keepHeldTurn(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  options: StartAgentRunOptions | undefined,
  logger: Logger,
): Promise<void> {
  try {
    if (typeof prompt === "string" && agentManager.queueOwnerMessage) {
      // Only the owner's own words keep an id the queue reads as theirs.
      const ownerId = options?.runOptions?.clientMessageId ?? randomUUID();
      const id = options?.runOptions?.ownerTurn ? ownerId : automaticQueueItemId();
      await agentManager.queueOwnerMessage(agentId, id, prompt);
      return;
    }
    logger.warn({ agentId }, "A held turn with images or attachments was not sent");
    await agentManager.appendDaemonJournal?.(
      agentId,
      "Not sent: this thread's account would bill paid usage, and a message with images or attachments cannot wait in the queue. Send it again when an account has usage.",
    );
  } catch (error) {
    logger.error({ err: error, agentId }, "Could not keep a turn the account order held");
  }
}

/**
 * Clear the archived flag from a stored agent record.
 * Shared across Session (app/WS), MCP, and CLI so every surface that acts on
 * an archived agent unarchives it the same way.
 */
export async function unarchiveAgentState(
  _agentStorage: AgentStorage,
  agentManager: AgentUnarchiveController,
  agentId: string,
  updates?: Parameters<AgentUnarchiveController["unarchiveSnapshot"]>[1],
): Promise<boolean> {
  const unarchived = await agentManager.unarchiveSnapshot(agentId, updates);
  if (!unarchived) return false;
  agentManager.notifyAgentState(agentId);
  return true;
}

export interface SendPromptToAgentParams {
  onDispatch?: StartAgentRunOptions["onDispatch"];
  onSteerTaken?: StartAgentRunOptions["onSteerTaken"];
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  agentId: string;
  /** Prompt to dispatch to the provider (may include image blocks or wrapped text). */
  prompt: AgentPromptInput;
  source?: AgentPromptSource;
  messageId?: string;
  applyAccountOrder?: boolean;
  activeTurnBehavior?: ActiveTurnBehavior;
  runOptions?: AgentRunOptions;
  /** Optional mode to set on the agent before the run starts. */
  sessionMode?: string;
  /**
   * Default true. When false, archived agents are skipped instead of being
   * unarchived. Use false for system-injected prompts (chat mentions,
   * schedule fires, notify-on-finish).
   */
  unarchive?: boolean;
  /** See {@link StartAgentRunOptions.clearPendingPermissions}. */
  clearPendingPermissions?: boolean;
  /** See {@link StartAgentRunOptions.deferWhenBusy}. */
  deferWhenBusy?: boolean;
  logger: Logger;
}

export interface StartCreatedAgentInitialPromptParams {
  agentStorage: AgentStorage;
  agentManager: AgentManager;
  agentId: string;
  snapshot?: ManagedAgent;
  prompt: AgentPromptInput | null;
  source?: AgentPromptSource;
  runOptions?: AgentRunOptions;
  logger: Logger;
}

/**
 * Outer bound on a run reaching "started" after dispatch.
 *
 * This wraps provider startup, so it MUST stay larger than the slowest provider's own
 * startup budget — otherwise it aborts a start the provider was still allowed to be
 * working on, and the provider's budget can never apply. OpenCode is the slowest today:
 * up to 30s for the server to boot (OPENCODE_SERVER_STARTUP_TIMEOUT_MS) and then a
 * session.create on the same budget, so this is deliberately set well above 30s.
 *
 * Not derived from the provider constant on purpose: this module is provider-agnostic
 * and must not depend on a specific provider's internals.
 */
const AGENT_RUN_START_TIMEOUT_MS = 60_000;

async function withStartTimeout(
  agentManager: Pick<AgentManager, "getAgent">,
  agentId: string,
  signal: AbortSignal | undefined,
  wait: (until: AbortSignal) => Promise<unknown>,
): Promise<void> {
  const provider = agentManager.getAgent(agentId)?.provider ?? "provider";
  const startAbort = new AbortController();
  const startTimeout = setTimeout(
    () =>
      startAbort.abort(
        new Error(
          `${provider} run did not start within ${AGENT_RUN_START_TIMEOUT_MS / 1000} seconds (phase: run start)`,
        ),
      ),
    AGENT_RUN_START_TIMEOUT_MS,
  );

  try {
    await wait(signal ? AbortSignal.any([startAbort.signal, signal]) : startAbort.signal);
  } finally {
    clearTimeout(startTimeout);
  }
}

export function waitForAgentRunStartWithTimeout(
  agentManager: AgentManager,
  agentId: string,
  signal?: AbortSignal,
): Promise<void> {
  return withStartTimeout(agentManager, agentId, signal, (until) =>
    agentManager.waitForAgentRunStart(agentId, { signal: until }),
  );
}

async function resolvePromptSource(
  source: AgentPromptSource | undefined,
  manager: Pick<AgentManager, "getAgent">,
  storage: AgentStorage,
): Promise<AgentPromptSource | undefined> {
  if (!source || source.kind === "owner-command" || source.title) return source;
  const title = (
    manager.getAgent(source.agentId)?.config.title ?? (await storage.get(source.agentId))?.title
  )?.trim();
  return title ? { ...source, title } : source;
}

/**
 * Full send-prompt orchestration: (optional unarchive) → load → (optional
 * mode change) → start run.
 *
 * Every surface that sends a prompt to an agent (Session/WS, MCP, CLI-through-MCP,
 * chat mentions, notify-on-finish) MUST go through this so behavior can never
 * drift between them.
 *
 * When `unarchive` is false and the agent is archived, the call is a silent
 * no-op. Callers can use the skipped flag to avoid waiting for a turn that will not start.
 */
export async function sendPromptToAgent(
  params: SendPromptToAgentParams,
): Promise<{ disposition: AgentRunDispatchDisposition }> {
  const source = await resolvePromptSource(params.source, params.agentManager, params.agentStorage);
  const delivery = prepareAgentMessage(params.prompt, source, params.messageId);
  return sendPreparedPromptToAgent({
    ...params,
    prompt: delivery.prompt,
    runOptions: delivery.messageId
      ? { ...params.runOptions, clientMessageId: delivery.messageId }
      : params.runOptions,
  });
}

/** Dispatch daemon-prepared context without reclassifying it as human input. */
export async function sendPreparedPromptToAgent(
  params: Omit<SendPromptToAgentParams, "source" | "messageId">,
): Promise<{ disposition: AgentRunDispatchDisposition; skipped?: true }> {
  const unarchive = params.unarchive ?? true;

  const record = await params.agentStorage.get(params.agentId);
  let archivedAtToRestore: string | null = null;
  if (record?.archivedAt) {
    if (!unarchive) {
      return { disposition: "turn_started", skipped: true };
    }
    if (await unarchiveAgentState(params.agentStorage, params.agentManager, params.agentId)) {
      archivedAtToRestore = record.archivedAt;
    }
  }

  try {
    await ensureAgentLoaded(params.agentId, {
      agentManager: params.agentManager,
      agentStorage: params.agentStorage,
      logger: params.logger,
    });
  } catch (error) {
    // A send that could not load the agent leaves it where it was: still archived.
    // Concurrent sends share this load, so none of them holds a live session.
    if (archivedAtToRestore) {
      await params.agentManager.archiveSnapshot(params.agentId, archivedAtToRestore);
    }
    throw error;
  }

  // Agent message delivery never defers a mode-changing message (see deferWhenBusy there).
  if (params.sessionMode) {
    await params.agentManager.setAgentMode(params.agentId, params.sessionMode);
  }

  return await startAgentRun(params.agentManager, params.agentId, params.prompt, params.logger, {
    replaceRunning: true,
    applyAccountOrder: params.applyAccountOrder,
    onDispatch: params.onDispatch,
    onSteerTaken: params.onSteerTaken,
    activeTurnBehavior: params.activeTurnBehavior,
    clearPendingPermissions: params.clearPendingPermissions,
    deferWhenBusy: params.deferWhenBusy,
    runOptions: params.runOptions,
  });
}

export async function startCreatedAgentInitialPrompt(
  params: StartCreatedAgentInitialPromptParams,
): Promise<ManagedAgent> {
  const currentSnapshot = params.agentManager.getAgent(params.agentId) ?? params.snapshot ?? null;
  if (!currentSnapshot) {
    throw new Error(`Agent ${params.agentId} not found`);
  }

  if (params.prompt === null) {
    return currentSnapshot;
  }

  const delivery = prepareAgentMessage(
    params.prompt,
    await resolvePromptSource(params.source, params.agentManager, params.agentStorage),
    params.runOptions?.clientMessageId,
  );
  const dispatchResult = await startAgentRun(
    params.agentManager,
    params.agentId,
    delivery.prompt,
    params.logger,
    { runOptions: { ...params.runOptions, clientMessageId: delivery.messageId } },
  );

  if (dispatchResult.disposition === "turn_started") {
    await waitForAgentRunStartWithTimeout(params.agentManager, params.agentId);
  }

  const refreshedSnapshot = params.agentManager.getAgent(params.agentId) ?? params.snapshot ?? null;
  if (!refreshedSnapshot) {
    throw new Error(`Agent ${params.agentId} not found`);
  }
  return refreshedSnapshot;
}

export interface SetupFinishNotificationParams {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  childAgentId: string;
  callerAgentId: string;
  requireParentOwnership?: boolean;
  logger: Logger;
}

type FinishNotificationReason = "finished" | "errored" | "needs permission" | "was closed";

const FINISH_NOTIFICATION_MESSAGE_LIMIT = 4000;

interface FinishNotificationBodyInput {
  childAgentId: string;
  title: string;
  reason: FinishNotificationReason;
  lastAssistantMessage: string | null;
  permissionRequest?: AgentPermissionRequest;
}

function formatFinishNotificationBody(params: FinishNotificationBodyInput): string {
  const statusLine = `Agent ${params.childAgentId} (${params.title}) ${params.reason}.`;
  const sections = [statusLine];
  if (params.reason === "needs permission" && params.permissionRequest) {
    sections.push(
      "Respond with `respond_to_permission` using the `agentId` and `requestId` below.",
      `<permission-request>\n${JSON.stringify(
        {
          agentId: params.childAgentId,
          requestId: params.permissionRequest.id,
          request: params.permissionRequest,
        },
        null,
        2,
      )}\n</permission-request>`,
    );
  }
  let lastAssistantMessage = params.lastAssistantMessage?.trim();
  if (lastAssistantMessage) {
    if (lastAssistantMessage.length > FINISH_NOTIFICATION_MESSAGE_LIMIT) {
      const omitted = lastAssistantMessage.length - FINISH_NOTIFICATION_MESSAGE_LIMIT;
      lastAssistantMessage = `${lastAssistantMessage.slice(0, FINISH_NOTIFICATION_MESSAGE_LIMIT)}\n[truncated ${omitted} chars; use get_agent_activity for the full response]`;
    }
    sections.push(`<agent-response>\n${lastAssistantMessage}\n</agent-response>`);
  }
  return sections.join("\n\n");
}

interface NotifySafelyOptions {
  terminal?: boolean;
  permissionRequest?: AgentPermissionRequest;
}

// A caller waits on a child through one armed notification. Arming again, such as a
// follow-up prompt while the child still runs, replaces the earlier one so the child's
// next finish reaches the caller once.
const armedFinishNotifications = new WeakMap<AgentManager, Map<string, () => void>>();

/** Whether a caller still waits to hear how this child agent finishes. */
export function hasArmedFinishNotification(agentManager: AgentManager, childAgentId: string) {
  // Keys are JSON [child, caller] pairs, so a child's keys share this prefix.
  const childPrefix = `${JSON.stringify([childAgentId]).slice(0, -1)},`;
  const armed = armedFinishNotifications.get(agentManager)?.keys() ?? [];
  return Array.from(armed).some((key) => key.startsWith(childPrefix));
}

export function setupFinishNotification(params: SetupFinishNotificationParams): void {
  const {
    agentManager,
    agentStorage,
    childAgentId,
    callerAgentId,
    requireParentOwnership = false,
    logger,
  } = params;
  let hasSeenRunning = false;
  let stopped = false;
  const notifiedPermissionRequestIds = new Set<string>();
  let unsubscribe: (() => void) | null = null;
  let notificationQueue = Promise.resolve();

  const armedByManager = armedFinishNotifications.get(agentManager) ?? new Map();
  armedFinishNotifications.set(agentManager, armedByManager);
  const armedKey = JSON.stringify([childAgentId, callerAgentId]);
  armedByManager.get(armedKey)?.();
  armedByManager.set(armedKey, stop);

  function stop(): void {
    if (stopped) return;
    stopped = true;
    unsubscribe?.();
    if (armedByManager.get(armedKey) === stop) {
      armedByManager.delete(armedKey);
    }
  }

  async function notify(
    reason: FinishNotificationReason,
    permissionRequest?: AgentPermissionRequest,
  ): Promise<void> {
    const callerRecord = await agentStorage.get(callerAgentId);
    if (
      callerRecord?.archivedAt ||
      callerRecord?.config?.quotaPausedAt ||
      agentManager.getAgent(callerAgentId)?.config.quotaPausedAt
    ) {
      return;
    }

    const record = await agentStorage.get(childAgentId);
    if (requireParentOwnership && getParentAgentIdFromLabels(record?.labels) !== callerAgentId) {
      return;
    }
    const title = record?.title ?? childAgentId;
    const lastAssistantMessage = await agentManager.getLastAssistantMessage(childAgentId);
    const body = formatFinishNotificationBody({
      childAgentId,
      title,
      reason,
      lastAssistantMessage,
      permissionRequest,
    });

    const prompt = formatSystemNotificationPrompt(body);
    // On a signed-out account the turn would only fail. The notification waits in the caller's
    // queue, which holds until the account signs in again.
    if (!agentManager.isAgentAccountSignedOut(callerAgentId)) {
      try {
        await sendPromptToAgent({
          agentManager,
          agentStorage,
          agentId: callerAgentId,
          prompt,
          activeTurnBehavior: "steer",
          unarchive: false,
          logger,
        });
        return;
      } catch (error) {
        // The caller's account would bill, or is at its owner's floor: the notification waits
        // in its queue instead, as an item Vorteo wrote by itself.
        if (!isAccountOrderHoldError(error)) throw error;
      }
    }
    await agentManager.queueOwnerMessage(callerAgentId, automaticQueueItemId(), prompt);
  }

  function notifySafely(reason: FinishNotificationReason, options: NotifySafelyOptions = {}): void {
    if (stopped) return;
    if (options.terminal ?? true) stop();
    notificationQueue = notificationQueue
      .then(() => notify(reason, options.permissionRequest))
      .catch((error) => {
        logger.error(
          { err: error, childAgentId, callerAgentId, reason },
          "Failed to notify caller agent",
        );
      });
  }

  unsubscribe = agentManager.subscribe(
    (event) => {
      if (stopped) {
        return;
      }

      if (event.type === "agent_state") {
        for (const requestId of notifiedPermissionRequestIds) {
          if (!event.agent.pendingPermissions.has(requestId)) {
            notifiedPermissionRequestIds.delete(requestId);
          }
        }
        // A re-send of the thread's facts is not a change of its lifecycle.
        if (event.factsOnly) return;
        if (event.agent.lifecycle === "running") {
          if (event.agent.pendingPermissions.size === 0) {
            hasSeenRunning = true;
          }
          return;
        }
        if (event.agent.lifecycle === "error") {
          notifySafely("errored");
          return;
        }
        if (event.agent.lifecycle === "idle" && hasSeenRunning) {
          notifySafely("finished");
          return;
        }
        if (event.agent.lifecycle === "closed") {
          notifySafely("was closed");
          return;
        }
        return;
      }

      if (event.type === "timeline_replacement") {
        return;
      }

      if (event.type !== "agent_stream") return;

      if (event.event.type === "permission_requested") {
        // A permission pause is an intermediate checkpoint. Forget the run
        // observed before it so an idle state during follow-up startup cannot
        // masquerade as the final completion.
        hasSeenRunning = false;
        if (!notifiedPermissionRequestIds.has(event.event.request.id)) {
          notifiedPermissionRequestIds.add(event.event.request.id);
          notifySafely("needs permission", {
            terminal: false,
            permissionRequest: event.event.request,
          });
        }
        return;
      }

      if (event.event.type === "permission_resolved") {
        notifiedPermissionRequestIds.delete(event.event.requestId);
        const childAgent = agentManager.getAgent(childAgentId);
        if (childAgent?.pendingPermissions.size === 0) {
          hasSeenRunning = childAgent.lifecycle === "running";
        }
      }
    },
    { agentId: childAgentId, replayState: false },
  );

  // Check if the child is already running (catches the case where
  // the lifecycle flipped before our subscribe call was processed).
  // Do NOT treat an immediate "idle" as "finished" — the agent may
  // not have started yet (streamAgent sets a pending run before
  // transitioning to "running").
  const childSnapshot = agentManager.getAgent(childAgentId);
  if (!childSnapshot || childSnapshot.lifecycle === "closed") {
    stop();
    return;
  }
  if (childSnapshot.lifecycle === "running") {
    hasSeenRunning = true;
  } else if (childSnapshot.lifecycle === "error") {
    notifySafely("errored");
  }
}
