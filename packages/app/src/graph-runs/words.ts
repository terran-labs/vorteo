import type { TFunction } from "i18next";
import type { GraphRunNode, GraphRunSummary } from "@getpaseo/protocol/graph-runs";

export interface NamedProfile {
  id: string;
  name: string;
}

/** A step's or a run's own word for how it went, unless it only repeats the state. */
function ownWord(word: string | undefined, state: string): string | null {
  const text = word?.trim();
  return text && text.toLowerCase() !== state ? text : null;
}

/** How a run stands, in words. */
export function runStateWords(
  run: Pick<GraphRunSummary, "state" | "end" | "endKind" | "stoppedBy">,
  t: TFunction,
): string {
  switch (run.state) {
    case "working":
      return t("graphRuns.state.working");
    case "needs-input":
      return t("graphRuns.state.needsInput");
    case "paused":
      return t("graphRuns.state.paused");
    case "stopping":
      return t("graphRuns.state.stopping");
    case "damaged":
      return t("graphRuns.state.damaged");
    case "ended": {
      if (run.endKind === "stopped") {
        if (run.stoppedBy === "owner") return t("graphRuns.state.stoppedByYou");
        if (run.stoppedBy === "thread") return t("graphRuns.state.stoppedByThread");
        return t("graphRuns.state.stopped");
      }
      const kind = run.endKind === "failed" ? "failed" : "done";
      const end = ownWord(run.end, kind);
      if (end !== null) return t("graphRuns.state.endedWith", { end });
      return t(kind === "failed" ? "graphRuns.state.failed" : "graphRuns.state.ended");
    }
    default:
      return "";
  }
}

/** How a step stands, in words. A word from a newer host says nothing here. */
export function stepStateWords(
  node: Pick<GraphRunNode, "state" | "outcome" | "needsInput">,
  t: TFunction,
): string {
  if (node.needsInput) return t("graphRuns.state.needsInput");
  switch (node.state) {
    case "not-started":
      return t("graphRuns.step.notStarted");
    case "at-work":
      return t("graphRuns.state.working");
    case "waiting-for-room":
      return t("graphRuns.step.waitingForRoom");
    case "needs-input":
      return t("graphRuns.state.needsInput");
    case "done": {
      const outcome = ownWord(node.outcome, "done");
      return outcome ? t("graphRuns.step.doneWith", { outcome }) : t("graphRuns.step.done");
    }
    case "failed": {
      const outcome = ownWord(node.outcome, "failed");
      return outcome ? t("graphRuns.step.failedWith", { outcome }) : t("graphRuns.state.failed");
    }
    case "stopped":
      return t("graphRuns.state.stopped");
    case "skipped":
      return t("graphRuns.step.skipped");
    default:
      return "";
  }
}

/** A profile's own name; one this Host no longer has is named by the readable end of its id. */
function profileWords(id: string, profiles: readonly NamedProfile[]): string {
  const name = profiles.find((profile) => profile.id === id)?.name.trim();
  if (name) return name;
  const words = (id.split("/").at(-1) ?? id).replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Who does a step. */
export function doerWords(
  doer: GraphRunNode["doer"],
  profiles: readonly NamedProfile[],
  t: TFunction,
): string {
  const name = doer?.name ?? "";
  switch (doer?.by) {
    case "profile":
      return profileWords(name, profiles);
    case "you":
      return t("graphRuns.doer.you");
    case "thread":
      return t("graphRuns.doer.thread", { name });
    case "command":
      return t("graphRuns.doer.command", { name });
    case "graph":
      return t("graphRuns.doer.graph", { name });
    default:
      return name;
  }
}

/** The heading of a group. */
export function groupWords(node: GraphRunNode, t: TFunction): string {
  const { kind, name = "", tryLimit } = node;
  switch (kind) {
    case "choose":
      return t("graphRuns.group.choose");
    case "path":
      return t("graphRuns.group.path", { outcome: name });
    case "repeat":
      if (tryLimit === undefined) return t("graphRuns.group.repeat");
      return node.try === undefined
        ? t("graphRuns.group.repeatUpTo", { limit: tryLimit })
        : t("graphRuns.group.repeatTry", { number: node.try, limit: tryLimit });
    case "together":
      return t("graphRuns.group.together");
    case "for-each":
      return t("graphRuns.group.forEach", { name });
    case "entry":
      return name || t("graphRuns.group.eachOne");
    default:
      return name;
  }
}

/** What became of one way on, one side or one entry; nothing while it is simply going on. */
export function branchStateWords(node: GraphRunNode, t: TFunction): string {
  if (node.taken === true) return t("graphRuns.group.taken");
  if (node.taken === false) return t("graphRuns.group.notTaken");
  return stepStateWords(node, t);
}
