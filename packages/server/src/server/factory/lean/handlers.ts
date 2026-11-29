import { createHash, randomUUID } from "node:crypto";
import {
  factoryLeanAccept,
  factoryLeanActivityList,
  factoryLeanAnswer,
  factoryLeanAsk,
  factoryLeanConfigRead,
  factoryLeanConfigPropose,
  factoryLeanDecide,
  factoryLeanDeliveryResolve,
  factoryLeanDeliveryRecipeInspect,
  factoryLeanDeliveryRecipeApprove,
  factoryLeanEscalate,
  factoryLeanIntentSet,
  factoryLeanReleasesHold,
  factoryLeanReleasesList,
  factoryLeanReleasesPromote,
  factoryLeanReleasesRelease,
  factoryLeanReleasesRollback,
  factoryLeanRulesAdd,
  factoryLeanRulesList,
  factoryLeanPrivateFollowUps,
  factoryLeanRulesRemove,
  factoryLeanSendBack,
  factoryLeanStatus,
  factoryLeanView,
  type FactoryLeanStatus,
  type FactoryShadowObservation,
} from "@getpaseo/server/factory-lean";
import { z } from "zod";
import { FACTORY_OWNER_ONLY_CODE, FactoryRefusal } from "../project/owner-writes.js";
import type { createAcceptance } from "./acceptance.js";
import { isIssueBlockQuestion } from "./issue-judgment.js";
import {
  RevisionConflictError,
  type ActivityLog,
  type Escalation,
  type IntentStore,
  type LeanLedger,
  type LeanStateStore,
  type OwnerApproval,
  type RoutedEvent,
  type RunnerRef,
} from "./types.js";
import {
  createLeanView,
  describeReleaseHistory,
  type LeanDeliverySnapshot,
  type LeanViewDetails,
} from "./view.js";
import { emptyLedger } from "./state.js";

const deliveryRefusal = z.object({ refused: z.string() });
const ownerApprovalFields = {
  version: z.string().min(1).max(256),
  words: z
    .string()
    .min(1)
    .max(4096)
    .refine((words) => words.trim().length > 0),
};
const ownerQueued = z.union([
  z.object({
    queued: z.literal(true),
    jobId: z.string(),
    behind: z.string().nullable(),
    waitingOn: z.string().nullable(),
    cancelled: z.array(z.string()),
  }),
  deliveryRefusal,
]);
const verifiedHold = {
  ...factoryLeanReleasesHold,
  output: z.union([
    z.object({ held: z.literal(true), cancelled: z.literal(true) }),
    deliveryRefusal,
  ]),
};
const verifiedPromote = {
  ...factoryLeanReleasesPromote,
  input: factoryLeanReleasesPromote.input.extend(ownerApprovalFields),
  output: ownerQueued,
};
const verifiedRollback = {
  ...factoryLeanReleasesRollback,
  input: factoryLeanReleasesRollback.input.extend(ownerApprovalFields),
  output: ownerQueued,
};
/** The coordinator and native socket share this allowlist after owner session verification. */
export const leanOwnerDeliveryContracts = [
  verifiedHold,
  verifiedPromote,
  verifiedRollback,
  factoryLeanDeliveryResolve,
] as const;
const deliveryMethods: ReadonlySet<string> = new Set(
  [...leanOwnerDeliveryContracts, factoryLeanReleasesRelease].map(({ name }) => name),
);

const contracts = [
  factoryLeanStatus,
  factoryLeanView,
  factoryLeanReleasesList,
  factoryLeanActivityList,
  factoryLeanDecide,
  factoryLeanEscalate,
  factoryLeanAnswer,
  factoryLeanAccept,
  factoryLeanSendBack,
  factoryLeanAsk,
  factoryLeanIntentSet,
  factoryLeanRulesList,
  factoryLeanRulesAdd,
  factoryLeanRulesRemove,
] as const;

const methods: ReadonlySet<string> = new Set(contracts.map(({ name }) => name));

interface SessionDecision {
  eventIds: string[];
  expectedRevision: number;
}

type DecideInput = ReturnType<typeof factoryLeanDecide.input.parse>;
type EscalationInput = ReturnType<typeof factoryLeanEscalate.input.parse>;
type AskInput = ReturnType<typeof factoryLeanAsk.input.parse>;

class OwnerAnswerRefusal extends Error {}

class OwnerAnswerStale extends Error {
  constructor(readonly revision: number) {
    super("That Factory question changed or already has a different answer.");
  }
}

class OwnerAnswerAlreadySaved extends Error {
  constructor(readonly escalation: Escalation) {
    super("Factory already saved this answer.");
  }
}

export function ownerAnswerBinding(projectId: string, entry: Escalation): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        projectId,
        entry.id,
        entry.kind,
        entry.openedAt,
        entry.question,
        entry.why,
        entry.options,
        entry.recommended,
        entry.blocksIssues,
        entry.eventIds,
      ]),
    )
    .digest("hex");
}

export interface LeanProjectRuntime {
  state: LeanStateStore;
  acceptance: ReturnType<typeof createAcceptance>;
  activity: ActivityLog;
  intent: IntentStore;
  status(): Promise<FactoryLeanStatus>;
  holdsIntake(): Promise<boolean>;
  /** Check daemon-owned assignments, including the current local operational session. */
  sessionOwnsEvent(runner: RunnerRef, eventId: string): Promise<boolean>;
  /** Persist the decision and event consumption together using expectedRevision. Effects use eventIds as replay keys. */
  decide(
    input: SessionDecision & {
      decision: DecideInput["decision"];
      runner: RunnerRef;
    },
  ): Promise<ReturnType<typeof factoryLeanDecide.output.parse>>;
  /** Dedupe notifications by escalation ID, including when replayed after a restart. */
  notifyEscalation(escalation: Escalation): Promise<void>;
  /** Apply or enqueue the recorded owner answer with escalation ID as the effect key. */
  applyAnswer(escalation: Escalation): Promise<void>;
}

export type LeanRuntimeRegistry = (projectId: string) => LeanProjectRuntime | null;

interface Refused {
  refused: string;
}
interface QueuedDelivery {
  runId: string;
  behind: string | null;
  waitingOn: string | null;
  cancelled: string[];
}
type DeliveryResolution = z.infer<typeof factoryLeanDeliveryResolve.input>["action"];

/** Existing executor operations, narrowed to the project owner surface. */
export interface LeanDeliveryConnection {
  executor: {
    snapshot(options?: { includeRunnerRecovery?: boolean }): Promise<LeanDeliverySnapshot>;
    hold(runId: string, ownerAction: string): Promise<{ cancelled: true } | Refused>;
    queuePromote(input: {
      eventId: string;
      expectedProduction: string | null;
      approval: OwnerApproval;
      number: null;
      note: null;
    }): Promise<QueuedDelivery | Refused>;
    queueRollback(input: {
      targetEventId: string;
      expectedProduction: string;
      approval: OwnerApproval;
    }): Promise<QueuedDelivery | Refused>;
    resolve(
      runId: string,
      input: { action: DeliveryResolution; ownerAction: string },
    ): Promise<{ resolved: true } | Refused>;
  };
  /** Check the fresh local delivery fence and whether the configured executor can act. */
  ready(): Promise<boolean>;
}

export interface LeanHandlerPorts {
  readSetupConfig?(
    projectId: string,
  ): Promise<ReturnType<typeof factoryLeanConfigRead.output.parse>>;
  proposeSetupConfig?(
    input: ReturnType<typeof factoryLeanConfigPropose.input.parse>,
    verifyOwner: () => Promise<void>,
  ): Promise<ReturnType<typeof factoryLeanConfigPropose.output.parse>>;
  /** True only while the daemon's managed owner ingress is accepting verified sessions. */
  ownerIngressReady?(projectId: string): Promise<boolean>;
  recipeGrantSupported?(): boolean;
  inspectRecipeGrant?(
    projectId: string,
  ): Promise<ReturnType<typeof factoryLeanDeliveryRecipeInspect.output.parse>>;
  approveRecipeGrant?(
    input: ReturnType<typeof factoryLeanDeliveryRecipeApprove.input.parse>,
    verifyOwner: () => Promise<void>,
  ): Promise<ReturnType<typeof factoryLeanDeliveryRecipeApprove.output.parse>>;
  readViewDetails?(projectId: string): Promise<LeanViewDetails | null>;
  readReleaseRecipe?(projectId: string): Promise<LeanViewDetails["recipe"]>;
  readShadow?(projectId: string): Promise<{
    installation: string;
    entries: FactoryShadowObservation[];
  } | null>;
  delivery?(projectId: string): LeanDeliveryConnection | null;
}

interface SocketCaller {
  principalId: string | null | undefined;
  credential: string | null;
}

type Caller = { kind: "owner" } | { kind: "reader" } | { kind: "agent"; agentId: string };

const operationalOnly = "Only the assigned Lead session can decide these events.";
const intakeOnly = "Retry this change on the Factory intake lane holder.";
const deliveryUnavailable = "Verified owner delivery actions are unavailable for this project.";
const noRelease = "This Factory does not release a held beta.";

function queuedResult(result: QueuedDelivery | Refused) {
  if ("refused" in result) return result;
  const { runId, ...queue } = result;
  return { queued: true as const, jobId: runId, ...queue };
}

function isOperationalRunner(runner: LeanLedger["runners"][string] | undefined): boolean {
  return runner?.role === "foreman-op" && runner.serverId === null && runner.closedAt === null;
}

function requireOwner(caller: Caller): void {
  if (caller.kind !== "owner") {
    throw new FactoryRefusal(
      "This operation requires a verified installation owner session.",
      FACTORY_OWNER_ONLY_CODE,
    );
  }
}

function belongsToIssue(events: RoutedEvent[], issue: number): boolean {
  return events.some((event) => event.issue === issue);
}

function createEscalation(input: EscalationInput | AskInput, now: Date): Escalation {
  const ownerEscalation = "blocksIssues" in input;
  const kind = ownerEscalation ? "escalation" : "intent-question";
  const eventIds = [...input.eventIds].sort();
  const id = createHash("sha256")
    .update(JSON.stringify([kind, eventIds]))
    .digest("hex");
  return {
    id,
    kind,
    question: input.question,
    why: ownerEscalation ? input.why : "The Lead needs clarification about the approved intent.",
    options: ownerEscalation ? input.options : [],
    recommended: ownerEscalation ? input.recommended : "",
    blocksIssues: ownerEscalation ? input.blocksIssues : [input.issue],
    eventIds,
    openedAt: now.toISOString(),
    answeredAt: null,
    answer: null,
  };
}

async function assignedEvents(
  runtime: LeanProjectRuntime,
  runner: RunnerRef,
  pending: LeanLedger["pendingEvents"],
  ids: string[],
): Promise<RoutedEvent[] | null> {
  if (new Set(ids).size !== ids.length) return null;
  const events = [];
  for (const id of ids) {
    const entry = pending.find(({ routed }) => routed.id === id);
    if (entry?.deliveredAt == null || entry.routed.class !== "judgment") return null;
    if (!(await runtime.sessionOwnsEvent(runner, id))) return null;
    events.push(entry.routed);
  }
  return events;
}

export function createLeanHandlers(
  registry: LeanRuntimeRegistry,
  now: () => Date = () => new Date(),
  ports: LeanHandlerPorts = {},
) {
  async function ingressReady(projectId: string): Promise<boolean> {
    try {
      return (await ports.ownerIngressReady?.(projectId)) === true;
    } catch {
      return false;
    }
  }

  async function requireOwnerIngress(projectId: string): Promise<void> {
    if (!(await ingressReady(projectId))) {
      throw new FactoryRefusal(
        "Verified Factory owner actions are unavailable.",
        FACTORY_OWNER_ONLY_CODE,
      );
    }
  }

  async function invokeRecipeGrant(
    method: string,
    raw: unknown,
    verifySession?: () => Promise<boolean>,
  ) {
    const contract =
      method === factoryLeanDeliveryRecipeInspect.name
        ? factoryLeanDeliveryRecipeInspect
        : factoryLeanDeliveryRecipeApprove;
    const { projectId } = contract.input.parse(raw);
    async function verifyOwner() {
      await requireOwnerIngress(projectId);
      if (!(await verifySession?.()))
        throw new FactoryRefusal(
          "Unlock installation owner controls to review delivery recipes.",
          FACTORY_OWNER_ONLY_CODE,
        );
    }
    await verifyOwner();
    if (!ports.recipeGrantSupported?.()) return { refused: "Recipe approval is unavailable." };
    if (method === factoryLeanDeliveryRecipeInspect.name) {
      const result = await ports.inspectRecipeGrant?.(projectId);
      await verifyOwner();
      return factoryLeanDeliveryRecipeInspect.output.parse(result);
    }
    return factoryLeanDeliveryRecipeApprove.output.parse(
      await ports.approveRecipeGrant?.(
        factoryLeanDeliveryRecipeApprove.input.parse(raw),
        verifyOwner,
      ),
    );
  }

  async function deliveryReady(
    delivery: LeanDeliveryConnection | null | undefined,
  ): Promise<boolean> {
    try {
      return (await delivery?.ready()) === true;
    } catch {
      return false;
    }
  }

  async function readView(
    projectId: string,
    runtime: LeanProjectRuntime,
    includeRunnerRecovery: boolean,
  ) {
    const delivery = ports.delivery?.(projectId);
    const [status, ledger, ingress, details, recipe, snapshot, shadow] = await Promise.all([
      runtime.status(),
      runtime.state.read(projectId),
      ingressReady(projectId),
      ports.readViewDetails?.(projectId),
      ports.readReleaseRecipe?.(projectId),
      delivery?.executor.snapshot({ includeRunnerRecovery }).catch(() => null),
      ports.readShadow?.(projectId),
    ]);
    const [ownerActions, deliveryActions] = ingress
      ? await Promise.all([runtime.holdsIntake().catch(() => false), deliveryReady(delivery)])
      : [false, false];
    return createLeanView({
      status,
      ledger,
      readiness: {
        ownerActions,
        deliveryActions: deliveryActions && Boolean(snapshot),
        ownerAnswerRevision: ownerActions,
        ...(ingress && { ownerPrivateFollowUps: true }),
        ...(ingress && ports.recipeGrantSupported?.() && { ownerRecipeGrant: true }),
      },
      details: recipe ? { ...details, recipe } : details,
      deliverySnapshot: snapshot,
      shadow: shadow?.entries,
    });
  }

  async function readInactiveShadowView(projectId: string) {
    const shadow = await ports.readShadow?.(projectId);
    if (!shadow?.entries.length) throw new Error("Lean Factory is unavailable in that project.");
    const ledger = emptyLedger();
    return createLeanView({
      status: {
        projectId,
        mode: "lean",
        installation: shadow.installation,
        revision: ledger.revision,
        lanes: [],
        issues: [],
        escalations: [],
        alerts: [],
      },
      ledger,
      readiness: { ownerActions: false, deliveryActions: false },
      shadow: shadow.entries,
    });
  }

  function approval(eventId: string, version: string, words: string): OwnerApproval {
    return { actionId: randomUUID(), eventId, version, words, at: now().toISOString() };
  }

  async function invokeOwnerDelivery(method: string, raw: unknown): Promise<unknown> {
    const contract = leanOwnerDeliveryContracts.find(({ name }) => name === method);
    if (!contract) return { refused: noRelease };
    const { projectId } = contract.input.parse(raw);
    const delivery = ports.delivery?.(projectId);
    if (
      !registry(projectId) ||
      !delivery ||
      !(await ingressReady(projectId)) ||
      !(await deliveryReady(delivery))
    ) {
      return contract.output.parse({ refused: deliveryUnavailable });
    }
    const { executor } = delivery;
    switch (contract.name) {
      case verifiedHold.name: {
        const { eventId } = verifiedHold.input.parse(raw);
        const { pendingBeta } = await executor.snapshot();
        if (pendingBeta?.id !== eventId) return { refused: "That beta is no longer pending." };
        const result = await executor.hold(eventId, randomUUID());
        return verifiedHold.output.parse("refused" in result ? result : { held: true, ...result });
      }
      case verifiedPromote.name: {
        const { eventId, expectedProduction, version, words } = verifiedPromote.input.parse(raw);
        const result = await executor.queuePromote({
          eventId,
          expectedProduction,
          approval: approval(eventId, version, words),
          number: null,
          note: null,
        });
        return verifiedPromote.output.parse(queuedResult(result));
      }
      case verifiedRollback.name: {
        const { targetEventId, expectedProduction, version, words } =
          verifiedRollback.input.parse(raw);
        const result = await executor.queueRollback({
          targetEventId,
          expectedProduction,
          approval: approval(targetEventId, version, words),
        });
        return verifiedRollback.output.parse(queuedResult(result));
      }
      case factoryLeanDeliveryResolve.name: {
        const { jobId, action } = factoryLeanDeliveryResolve.input.parse(raw);
        return factoryLeanDeliveryResolve.output.parse(
          await executor.resolve(jobId, { action, ownerAction: randomUUID() }),
        );
      }
    }
  }

  async function answer(
    runtime: LeanProjectRuntime,
    {
      projectId,
      escalationId,
      decision,
      expectedRevision,
      expectedAnswerBinding,
    }: ReturnType<typeof factoryLeanAnswer.input.parse>,
  ) {
    let escalation: Escalation;
    try {
      escalation = await runtime.state.mutate(projectId, (ledger) => {
        const entry = ledger.escalations.find(({ id }) => id === escalationId);
        if (
          expectedAnswerBinding !== undefined &&
          (!entry || ownerAnswerBinding(projectId, entry) !== expectedAnswerBinding)
        )
          throw new OwnerAnswerStale(ledger.revision);
        if (entry?.answeredAt != null && entry.answer === decision)
          throw new OwnerAnswerAlreadySaved(entry);
        if (
          expectedAnswerBinding === undefined &&
          expectedRevision !== undefined &&
          ledger.revision !== expectedRevision
        )
          throw new RevisionConflictError(expectedRevision, ledger.revision);
        if (expectedAnswerBinding !== undefined && entry?.answeredAt != null)
          throw new OwnerAnswerStale(ledger.revision);
        if (!entry || entry.answeredAt !== null)
          throw new OwnerAnswerRefusal(
            "That Factory question is missing or already has a different answer.",
          );
        if (
          expectedAnswerBinding !== undefined ||
          expectedRevision !== undefined ||
          isIssueBlockQuestion(entry.id)
        ) {
          const allowed =
            entry.options.length > 0
              ? entry.options.includes(decision)
              : decision.trim().length > 0;
          if (!allowed) throw new OwnerAnswerRefusal("Choose an offered answer or enter a reply.");
        }
        entry.answeredAt = now().toISOString();
        entry.answer = decision;
        return entry;
      });
    } catch (error) {
      if (error instanceof OwnerAnswerStale)
        return { refused: error.message, code: "stale_revision", revision: error.revision };
      if (error instanceof RevisionConflictError)
        return { refused: error.message, code: "stale_revision", revision: error.actual };
      if (error instanceof OwnerAnswerRefusal) return { refused: error.message };
      if (!(error instanceof OwnerAnswerAlreadySaved)) throw error;
      escalation = error.escalation;
    }
    await runtime.applyAnswer(escalation);
    return { applied: true };
  }

  async function writeOwner(
    runtime: LeanProjectRuntime,
    method: string,
    raw: unknown,
  ): Promise<unknown> {
    switch (method) {
      case factoryLeanAnswer.name:
        return answer(runtime, factoryLeanAnswer.input.parse(raw));
      case factoryLeanIntentSet.name: {
        const { projectId, ...record } = factoryLeanIntentSet.input.parse(raw);
        const previous = (await runtime.state.read(projectId)).intent[record.issue];
        if (
          previous?.notes !== record.notes ||
          JSON.stringify(previous.quotes) !== JSON.stringify(record.quotes)
        ) {
          await runtime.intent.setIntent(record);
        }
        return { revision: (await runtime.state.read(projectId)).revision };
      }
      case factoryLeanRulesAdd.name: {
        const { projectId, ...rule } = factoryLeanRulesAdd.input.parse(raw);
        // Check and add in one daemon transaction so retries cannot create duplicate rules.
        return runtime.state.mutate(projectId, (ledger) => {
          const prior = ledger.rules.find(
            (entry) =>
              entry.scope === rule.scope &&
              entry.text === rule.text &&
              entry.ownerQuote === rule.ownerQuote,
          );
          if (prior) return prior;
          const entry = { ...rule, id: randomUUID(), addedAt: now().toISOString() };
          ledger.rules.push(entry);
          return entry;
        });
      }
      case factoryLeanRulesRemove.name:
        return {
          removed: await runtime.intent.removeRule(factoryLeanRulesRemove.input.parse(raw).ruleId),
        };
      default:
        throw new Error("Unknown Factory owner operation.");
    }
  }

  async function escalate(
    runtime: LeanProjectRuntime,
    proposed: Escalation,
    input: EscalationInput | AskInput,
  ) {
    const { projectId, expectedRevision } = input;
    const before = await runtime.state.read(projectId);
    const existing = before.escalations.find(({ id }) => id === proposed.id);
    if (existing) {
      if (
        JSON.stringify({
          ...existing,
          openedAt: proposed.openedAt,
          answeredAt: null,
          answer: null,
        }) !== JSON.stringify(proposed)
      ) {
        return { refused: "These Factory events already have a different question." };
      }
      if (existing.answeredAt === null) await runtime.notifyEscalation(existing);
      return { escalationId: existing.id };
    }

    const result = await runtime.state.mutate(
      projectId,
      (ledger) => {
        if (proposed.eventIds.some((id) => Object.hasOwn(ledger.answeredEvents, id))) return null;
        ledger.escalations.push(proposed);
        if (proposed.kind === "escalation") {
          for (const id of proposed.eventIds) ledger.answeredEvents[id] = proposed.openedAt;
        }
        return proposed;
      },
      expectedRevision,
    );
    if (!result) return { refused: "These Factory events already have a decision." };
    await runtime.notifyEscalation(result);
    return { escalationId: result.id };
  }

  async function decide(
    runtime: LeanProjectRuntime,
    ledger: LeanLedger,
    runner: RunnerRef,
    { decision, eventIds, expectedRevision }: DecideInput,
  ) {
    const events = await assignedEvents(runtime, runner, ledger.pendingEvents, eventIds);
    if (!events) return { refused: operationalOnly };
    const issues = "issue" in decision ? [decision.issue] : decision.relatesTo;
    if (!issues.every((issue) => belongsToIssue(events, issue))) {
      return { refused: "Limit the decision to issues named by the assigned events." };
    }
    if (eventIds.some((id) => Object.hasOwn(ledger.answeredEvents, id))) {
      return { applied: false, revision: ledger.revision };
    }
    if (expectedRevision !== ledger.revision) {
      return { refused: new RevisionConflictError(expectedRevision, ledger.revision).message };
    }
    return runtime.decide({ decision, eventIds, expectedRevision, runner });
  }

  async function agentOperation(
    runtime: LeanProjectRuntime,
    ledger: LeanLedger,
    runner: RunnerRef,
    method: string,
    raw: unknown,
  ): Promise<unknown> {
    if (!(await runtime.holdsIntake())) return { refused: intakeOnly };

    switch (method) {
      case factoryLeanAccept.name: {
        const { issue, sha, eventIds, expectedRevision } = factoryLeanAccept.input.parse(raw);
        return runtime.acceptance.accept(issue, sha, runner, { eventIds, expectedRevision });
      }
      case factoryLeanSendBack.name: {
        const { issue, sha, improvements, eventIds, expectedRevision } =
          factoryLeanSendBack.input.parse(raw);
        return runtime.acceptance.sendBack(issue, sha, improvements, runner, {
          eventIds,
          expectedRevision,
        });
      }
      case factoryLeanDecide.name:
        return decide(runtime, ledger, runner, factoryLeanDecide.input.parse(raw));
      case factoryLeanEscalate.name:
      case factoryLeanAsk.name: {
        const input =
          method === factoryLeanAsk.name
            ? factoryLeanAsk.input.parse(raw)
            : factoryLeanEscalate.input.parse(raw);
        const events = await assignedEvents(runtime, runner, ledger.pendingEvents, input.eventIds);
        if (!events) return { refused: operationalOnly };
        if ("issue" in input) {
          const { issue } = input;
          const [assigned] = events;
          if (
            events.length !== 1 ||
            assigned?.event.kind !== "reviewed-green" ||
            assigned.issue !== issue
          ) {
            return { refused: "Ask about the reviewed issue in this acceptance session." };
          }
        } else if (
          !input.blocksIssues.every((issue) => belongsToIssue(events, issue)) ||
          !input.options.includes(input.recommended)
        ) {
          return {
            refused: "Use issues named by the assigned events and recommend one of the options.",
          };
        }
        return escalate(runtime, createEscalation(input, now()), input);
      }
      default:
        return { refused: operationalOnly };
    }
  }

  function readInactiveProject(caller: Caller, method: string, projectId: string) {
    if (method === factoryLeanView.name && caller.kind !== "agent")
      return readInactiveShadowView(projectId);
    throw new Error("Lean Factory is unavailable in that project.");
  }

  async function invoke(caller: Caller, method: string, raw: unknown): Promise<unknown> {
    const contract = contracts.find(({ name }) => name === method);
    if (!contract) throw new Error("Unknown Lean Factory operation.");
    const input = contract.input.parse(raw);
    const { projectId } = input;
    const runtime = registry(projectId);
    if (!runtime) return readInactiveProject(caller, method, projectId);

    const ledger = caller.kind === "agent" ? await runtime.state.read(projectId) : null;
    const runner = caller.kind === "agent" ? ledger?.runners[caller.agentId] : undefined;
    if (ledger && !isOperationalRunner(runner)) {
      throw new FactoryRefusal(operationalOnly, "factory_session_required");
    }

    switch (method) {
      case factoryLeanStatus.name:
        return factoryLeanStatus.output.parse(await runtime.status());
      case factoryLeanView.name:
        return readView(projectId, runtime, caller.kind !== "agent");
      case factoryLeanReleasesList.name: {
        const [releaseLedger, recipe] = await Promise.all([
          runtime.state.read(projectId),
          ports.readReleaseRecipe?.(projectId),
        ]);
        return factoryLeanReleasesList.output.parse(
          describeReleaseHistory(releaseLedger, { recipe }),
        );
      }
      case factoryLeanActivityList.name:
        return factoryLeanActivityList.output.parse(
          await runtime.activity.list(factoryLeanActivityList.input.parse(raw)),
        );
      case factoryLeanRulesList.name:
        requireOwner(caller);
        await requireOwnerIngress(projectId);
        return factoryLeanRulesList.output.parse({
          rules: (await runtime.state.read(projectId)).rules,
        });
      case factoryLeanAnswer.name:
      case factoryLeanIntentSet.name:
      case factoryLeanRulesAdd.name:
      case factoryLeanRulesRemove.name:
        requireOwner(caller);
        await requireOwnerIngress(projectId);
        if (!(await runtime.holdsIntake()))
          throw new FactoryRefusal(intakeOnly, "factory_intake_required");
        return contract.output.parse(await writeOwner(runtime, method, raw));
      default:
        return invokeAgentAction(runtime, contract, raw, ledger, runner);
    }
  }

  async function invokeAgentAction(
    runtime: LeanProjectRuntime,
    contract: (typeof contracts)[number],
    raw: unknown,
    ledger: LeanLedger | null,
    runner: LeanLedger["runners"][string] | undefined,
  ): Promise<unknown> {
    if (!ledger || !runner) return { refused: operationalOnly };
    try {
      return contract.output.parse(
        await agentOperation(runtime, ledger, runner, contract.name, raw),
      );
    } catch (error) {
      if (error instanceof RevisionConflictError) return { refused: error.message };
      throw error;
    }
  }

  return {
    async invokeSocket(method: string, raw: unknown, caller?: SocketCaller): Promise<unknown> {
      if (method === factoryLeanConfigRead.name && caller?.principalId === "owner") {
        if (
          (caller.credential === "password" || caller.credential === "local") &&
          ports.readSetupConfig
        ) {
          const { projectId } = factoryLeanConfigRead.input.parse(raw);
          return factoryLeanConfigRead.output.parse(await ports.readSetupConfig(projectId));
        }
      }
      if (recipeGrantMethod(method))
        throw new FactoryRefusal(
          "Unlock installation owner controls to review delivery recipes.",
          FACTORY_OWNER_ONLY_CODE,
        );
      if (method === factoryLeanConfigPropose.name)
        throw new FactoryRefusal(
          "Unlock installation owner controls to propose Factory policy.",
          FACTORY_OWNER_ONLY_CODE,
        );
      // A WebSocket owner principal label can also come from local, open or forwarded access.
      // Password admission is sufficient for the read surface only.
      if (caller?.principalId !== "owner" || caller.credential !== "password") {
        throw new FactoryRefusal(
          "This connection cannot read Lean Factory.",
          "factory_session_required",
        );
      }
      if (deliveryMethods.has(method)) {
        return {
          refused: method === factoryLeanReleasesRelease.name ? noRelease : deliveryUnavailable,
        };
      }
      return invoke({ kind: "reader" }, method, raw);
    },
    invokeAgent(agentId: string, method: string, raw: unknown): Promise<unknown> {
      if (recipeGrantMethod(method) || deliveryMethods.has(method))
        return Promise.reject(new FactoryRefusal(deliveryUnavailable, FACTORY_OWNER_ONLY_CODE));
      return invoke({ kind: "agent", agentId }, method, raw);
    },
    /** For an in-process ingress that already verified the installation owner session. */
    async invokeOwner(
      method: string,
      raw: unknown,
      verifySession?: () => Promise<boolean>,
    ): Promise<unknown> {
      if (recipeGrantMethod(method)) return invokeRecipeGrant(method, raw, verifySession);
      if (method === factoryLeanPrivateFollowUps.name) {
        const { projectId, before } = factoryLeanPrivateFollowUps.input.parse(raw);
        await requireOwnerIngress(projectId);
        const runtime = registry(projectId);
        if (!runtime) throw new Error("Lean Factory is unavailable in that project.");
        const ledger = await runtime.state.read(projectId);
        if (!(await verifySession?.()))
          throw new FactoryRefusal(
            "Unlock installation owner controls to review private findings.",
            FACTORY_OWNER_ONLY_CODE,
          );
        const finding = factoryLeanPrivateFollowUps.output.shape.findings.element;
        // Older rows can lack a verified head. Exclude them before computing the page.
        const entries = Object.values(ledger.privateAcceptanceFollowUps ?? {})
          .toReversed()
          .flatMap((row) => {
            const parsed = finding.safeParse(row);
            return parsed.success ? [parsed.data] : [];
          });
        const cursor = before === undefined ? -1 : entries.findIndex(({ id }) => id === before);
        if (before !== undefined && cursor < 0)
          throw new Error("Factory follow-up cursor is unavailable.");
        const findings = entries.slice(cursor + 1, cursor + 26);
        const nextBefore = entries.length > cursor + 26 ? (findings.at(-1)?.id ?? null) : null;
        return factoryLeanPrivateFollowUps.output.parse({ findings, nextBefore });
      }
      if (method === factoryLeanConfigPropose.name) {
        const input = factoryLeanConfigPropose.input.parse(raw);
        async function verifyOwner() {
          if (!(await verifySession?.()))
            throw new FactoryRefusal(
              "Unlock installation owner controls to propose Factory policy.",
              FACTORY_OWNER_ONLY_CODE,
            );
          await requireOwnerIngress(input.projectId);
        }
        await verifyOwner();
        if (!ports.proposeSetupConfig) throw new Error("Factory policy proposals are unavailable.");
        return factoryLeanConfigPropose.output.parse(
          await ports.proposeSetupConfig(input, verifyOwner),
        );
      }
      if (deliveryMethods.has(method)) return invokeOwnerDelivery(method, raw);
      return invoke({ kind: "owner" }, method, raw);
    },
  };
}

export type LeanHandlers = ReturnType<typeof createLeanHandlers>;

function recipeGrantMethod(method: string): boolean {
  return (
    method === factoryLeanDeliveryRecipeInspect.name ||
    method === factoryLeanDeliveryRecipeApprove.name
  );
}

export function isLeanFactoryMethod(method: string): boolean {
  return (
    method === factoryLeanConfigRead.name ||
    method === factoryLeanConfigPropose.name ||
    recipeGrantMethod(method) ||
    methods.has(method) ||
    deliveryMethods.has(method)
  );
}
