import type { TFunction } from "i18next";
import type { AgentProfile } from "@/agent-profiles";
import { normalOutcomes, type GraphItem, type GraphStep } from "./model/engine";
import { NewerFlowError } from "./model/host-store";
import { FlowTooLargeError, type FlowProblem } from "./model/problems";

const FIELD_WORDS = new Map(
  Object.entries({
    name: "name",
    profile: "profile",
    otherAccountThan: "name",
    text: "command",
    target: "target",
    action: "action",
    thread: "thread",
    graph: "flow",
    outcome: "outcome",
    outcomes: "outcome",
    again: "outcome",
    over: "valueName",
    as: "valueName",
    gives: "valueName",
    tryLimit: "number",
    retries: "number",
    timeLimitMinutes: "number",
    spendingLimitTokens: "number",
    paths: "paths",
    size: "size",
  }),
);

export function problemWords(problem: FlowProblem, t: TFunction): string {
  if (problem.reason) return problem.reason;
  return t(`graphFlows.problems.${FIELD_WORDS.get(problem.field ?? "") ?? "format"}`);
}

/** Why a flow could not be read. */
export function notReadWords(error: Error, t: TFunction): string {
  return error instanceof NewerFlowError ? t("graphFlows.notes.newerFormat") : error.message;
}

/** Why something could not be stored, on this device or on the Host. */
export function notStoredWords(error: unknown, t: TFunction): string {
  if (error instanceof FlowTooLargeError) return t("graphFlows.problems.size");
  if (error instanceof NewerFlowError) return t("graphFlows.notes.newerFormat");
  const name = error instanceof Error ? error.name : "";
  const reason = error instanceof Error ? error.message : String(error);
  // Browsers name it QuotaExceededError; a phone's database says it is full.
  if (/quota/iu.test(name) || /quota|disk is full|SQLITE_FULL/iu.test(reason)) {
    return t("graphFlows.notes.storageFull");
  }
  return t("graphFlows.notes.notKept", { reason });
}

export type DoerKind =
  | "agent-profile"
  | "you"
  | "check"
  | "change"
  | "action"
  | "wait"
  | "existing-thread"
  | "graph";

export function doerKind({ doer }: GraphStep): DoerKind {
  return doer.by === "command" ? doer.command.kind : doer.by;
}

/** Who does a step, in a few words: the profile's name, the command itself, or You. */
export function doerWords(
  step: GraphStep,
  profiles: readonly AgentProfile[] | null,
  t: TFunction,
): string {
  const { doer } = step;
  if (doer.by === "agent-profile") {
    if (!doer.profile) return t("graphFlows.fields.pickProfile");
    return profiles?.find((profile) => profile.id === doer.profile)?.name ?? doer.profile;
  }
  if (doer.by === "command") {
    if (doer.command.kind === "action") return doer.command.action;
    if (doer.command.kind === "wait") {
      return doer.command.target || t(`graphFlows.signals.${doer.command.signal}`);
    }
    return doer.command.text || t(`graphFlows.doers.${doer.command.kind}`);
  }
  return t(`graphFlows.doers.${doer.by}`);
}

/** What an item is called in the outline and the drawing. */
export function itemTitle(item: GraphItem, t: TFunction): string {
  if (item.kind === "step" || item.kind === "end") return item.name || t("graphFlows.unnamed");
  return t(`graphFlows.kinds.${item.kind}`);
}

export function itemDetail(
  item: GraphItem,
  profiles: readonly AgentProfile[] | null,
  t: TFunction,
): string {
  switch (item.kind) {
    case "step":
      return doerWords(item, profiles, t);
    case "end":
      return t("graphFlows.rows.end");
    case "choose":
      return t("graphFlows.rows.choose");
    case "repeat":
      return t("graphFlows.rows.repeat", { count: item.tryLimit });
    case "together":
      return t("graphFlows.rows.together");
    case "for-each":
      return t("graphFlows.rows.forEach", { as: item.as, over: item.over });
  }
}

/** A step's outcomes when it has more to say than its one usual outcome. */
export function outcomeWords(step: GraphStep, t: TFunction): string {
  const words: string[] = [];
  if (step.outcomes.length) {
    words.push(t("graphFlows.rows.outcomes", { outcomes: normalOutcomes(step).join(", ") }));
  }
  if (step.again.length) {
    words.push(t("graphFlows.rows.again", { outcomes: step.again.join(", ") }));
  }
  return words.join(". ");
}
