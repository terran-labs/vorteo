import type { TFunction } from "i18next";
import type { GraphPracticeIssue, GraphPracticeProject } from "@getpaseo/protocol/graph-practice";
import type { StatusBadgeVariant } from "@/components/ui/status-badge";
import { subjectOf, type PracticeStanding } from "./practice-model";

/** The ways an issue can go, by the Host's word for each. */
const PATH_WORDS = new Map([
  ["plan judged", "flowBoard.practice.path.planJudged"],
  ["overlap", "flowBoard.practice.path.overlap"],
  ["check failed", "flowBoard.practice.path.checkFailed"],
  ["changes needed", "flowBoard.practice.path.changesNeeded"],
  ["security review", "flowBoard.practice.path.securityReview"],
  ["tests changed", "flowBoard.practice.path.testsChanged"],
  ["sent back", "flowBoard.practice.path.sentBack"],
  ["sent back too often", "flowBoard.practice.path.sentBackTooOften"],
  ["new commit", "flowBoard.practice.path.newCommit"],
  ["clean rebase", "flowBoard.practice.path.cleanRebase"],
] as const);

/** A way from a newer Host is named in its own words, or the list would look complete without it. */
export function pathWords(path: string, t: TFunction): string {
  const known = PATH_WORDS.get(path as Parameters<typeof PATH_WORDS.get>[0]);
  return known ? t(known) : path;
}

/** How a project stands towards this flow. `since` is when the flow was chosen, in words. */
export function standingWords(
  standing: PracticeStanding,
  { since, nameOf }: { since: string; nameOf: (graphId: string) => string },
  t: TFunction,
): string {
  switch (standing.kind) {
    case "here": {
      const { version } = standing;
      if (standing.refused) return t("flowBoard.practice.hereRefused", { version });
      return since
        ? t("flowBoard.practice.hereSince", { version, time: since })
        : t("flowBoard.practice.here", { version });
    }
    case "elsewhere": {
      const flow = nameOf(standing.graphId);
      return standing.refused
        ? t("flowBoard.practice.elsewhereRefused", { flow })
        : t("flowBoard.practice.elsewhere", { flow });
    }
    case "off":
      return t(standing.refused ? "flowBoard.practice.refused" : "flowBoard.practice.off");
    case "unknown":
      return t("flowBoard.practice.unknownState");
  }
}

/** Why the flow that was chosen cannot be used. The Host gives a reason for nothing else. */
export function refusalWords({ state, reason }: GraphPracticeProject): string | null {
  return state === "refused" && reason ? reason : null;
}

export function resultWords(
  { result, intended }: Pick<GraphPracticeIssue, "result" | "intended">,
  t: TFunction,
): { label: string; variant: StatusBadgeVariant } {
  switch (result) {
    case "under-way":
      return { label: t("flowBoard.practice.result.underWay"), variant: "muted" };
    case "matched":
      return { label: t("flowBoard.practice.result.matched"), variant: "success" };
    case "different":
      return intended
        ? { label: t("flowBoard.practice.result.intended"), variant: "muted" }
        : { label: t("flowBoard.practice.result.different"), variant: "error" };
    case "not-compared":
      return { label: t("flowBoard.practice.result.notCompared"), variant: "warning" };
    case "left-early":
      return { label: t("flowBoard.practice.result.leftEarly"), variant: "muted" };
    default:
      return { label: t("flowBoard.practice.result.unknown"), variant: "muted" };
  }
}

/** The Host's word for the owner where a flow would have asked. */
const YOU = "You";

function differenceWords({ did, wanted, foundBy }: GraphPracticeIssue, t: TFunction): string {
  const asksYou = wanted === YOU;
  if (did && wanted && foundBy === "order") {
    return t(
      asksYou ? "flowBoard.practice.differentOrderYou" : "flowBoard.practice.differentOrder",
      { did, wanted },
    );
  }
  if (did && wanted && foundBy === "position") {
    return t(
      asksYou ? "flowBoard.practice.differentPlaceYou" : "flowBoard.practice.differentPlace",
      { did, wanted },
    );
  }
  return [
    did && t("flowBoard.practice.factoryAt", { step: did }),
    wanted && t("flowBoard.practice.flowAt", { step: wanted }),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** What is to be said about an issue below its result, a line each. */
export function issueDetails(issue: GraphPracticeIssue, t: TFunction): string[] {
  const { result, reason, stepsNotSeen, intended } = issue;
  const lines: (string | false | null | undefined)[] = [];
  if (result === "different") {
    lines.push(
      differenceWords(issue, t),
      subjectWords(issue, t),
      intended && t("flowBoard.practice.intendedNote"),
    );
  } else if (result === "not-compared") {
    lines.push(
      reason,
      stepsNotSeen ? t("flowBoard.practice.stepsNotSeen", { number: stepsNotSeen }) : null,
    );
  } else if (result === "left-early") {
    lines.push(t("flowBoard.practice.leftEarlyNote"));
  }
  return lines.filter((line): line is string => Boolean(line));
}

function subjectWords(issue: GraphPracticeIssue, t: TFunction): string | null {
  const subject = subjectOf(issue);
  if (!subject) return null;
  return subject.kind === "commit"
    ? t("flowBoard.practice.atCommit", { commit: subject.name })
    : t("flowBoard.practice.about", { subject: subject.name });
}
