import type { GraphPracticeProject } from "@getpaseo/protocol/graph-practice";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { confirmDialog, type ConfirmDialogInput } from "@/utils/confirm-dialog";
import {
  MATCHES_NEEDED,
  practiceStanding,
  sameView,
  type PracticeChoice,
  type PracticeView,
} from "./practice-model";
import { useSetPractice } from "./use-practice";

export interface PracticeChange {
  turnOn: () => void;
  turnOff: () => void;
  /** From the press until the Host has answered, the question in between included. */
  busy: boolean;
  /** What the switch will say if the Host agrees. Null while nothing is on its way. */
  wanted: "on" | "off" | null;
  error: string | null;
}

/**
 * Turns practice mode on or off for one project, one change at a time. It asks first when turning
 * it on ends what the project practices with now, and does only what was shown when it asked. Who
 * leaves the page has answered no, whatever is said to the question afterwards.
 */
export function usePracticeChange({
  serverId,
  flowId,
  newest,
  project,
  nameOf,
  active,
}: {
  serverId: string;
  flowId: string;
  newest: number | null;
  project: GraphPracticeProject;
  nameOf: (graphId: string) => string;
  /** Whether the page is the one in front. A page that was left stays mounted. */
  active: boolean;
}): PracticeChange {
  const { t } = useTranslation();
  const { projectId } = project;
  const { mutateAsync, isPending, variables, error } = useSetPractice(serverId, projectId);
  const [busy, setBusy] = useState(false);
  const [tooLate, setTooLate] = useState(false);
  // Known at once, while `busy` is known to a second press only after React has drawn the first.
  const taken = useRef(false);
  /** What the page shows now. Null once it shows another flow or no longer this project. */
  const present = useRef<PracticeView | null>(null);
  const { graph = null } = project;
  useEffect(() => {
    present.current = { graph, newest };
    return () => {
      present.current = null;
    };
  }, [graph, newest]);
  /** This visit to the page: another one each time it is opened, and null while it is left. */
  const visit = useRef<object | null>(null);
  useLayoutEffect(() => {
    visit.current = active ? {} : null;
    return () => {
      visit.current = null;
    };
  }, [active]);

  const change = useCallback(
    (choice: PracticeChoice, question: ConfirmDialogInput | null) => {
      if (taken.current) return;
      taken.current = true;
      setBusy(true);
      setTooLate(false);
      const asked = visit.current;
      const make = async () => {
        if (question && !(await confirmDialog(question))) return;
        if (asked === null || visit.current !== asked) return;
        if (sameView(present.current, { graph, newest })) await mutateAsync(choice);
        else setTooLate(true);
      };
      const release = () => {
        taken.current = false;
        setBusy(false);
      };
      // Why the Host did not do it stands beside the switch.
      make().then(release, release);
    },
    [graph, mutateAsync, newest],
  );

  const turnOff = useCallback(
    () => change({ mode: "off", graphId: flowId, expected: graph }, null),
    [change, flowId, graph],
  );
  const turnOn = useCallback(() => {
    if (newest === null) return;
    const standing = practiceStanding(project, { id: flowId, newest });
    let question: ConfirmDialogInput | null = null;
    if (standing.kind === "elsewhere") {
      question = {
        title: t("flowBoard.practice.replaceTitle"),
        message: t("flowBoard.practice.replaceMessage", {
          project: project.repository,
          flow: nameOf(standing.graphId),
        }),
        confirmLabel: t("flowBoard.practice.replaceConfirm"),
        cancelLabel: t("flowBoard.practice.keepOther"),
      };
    } else if (standing.kind === "here") {
      question = {
        title: t("flowBoard.practice.newerTitle", { version: newest }),
        message: t("flowBoard.practice.newerMessage", {
          needed: project.report?.matchesNeeded ?? MATCHES_NEEDED,
        }),
        confirmLabel: t("flowBoard.practice.useNewer", { version: newest }),
        cancelLabel: t("flowBoard.practice.keepVersion", { version: standing.version }),
      };
    }
    change({ mode: "practice", graphId: flowId, version: newest, expected: graph }, question);
  }, [change, flowId, graph, nameOf, newest, project, t]);

  // What was wrong with one version says nothing about the next.
  const past = variables?.mode === "practice" && variables.version !== newest;
  const refused = error && !past ? error.message : null;
  const wanted = variables?.mode === "practice" ? "on" : "off";
  return {
    turnOn,
    turnOff,
    busy,
    wanted: isPending ? wanted : null,
    error: tooLate ? t("flowBoard.practice.changedMeanwhile") : refused,
  };
}
