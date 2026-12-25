import { z } from "zod";

import type { StepCommand } from "./schema.js";

/**
 * What a wait step waits for, read from the text of its target:
 *
 * - `time`: minutes from the start of the step, such as `30`, or a moment such as
 *   `2026-12-25T09:00:00-08:00`.
 * - `pull-request-merged` and `pull-request-closed`: `12`, `#12`, `owner/name#12` or the pull
 *   request's address on github.com. Without a repository it is the run's own.
 * - `workflow-run`: the file name of a workflow, such as `ci.yml`.
 * - `named-checks`: names of checks, one on each line.
 *
 * A workflow and named checks are read for the commit the run's directory stands at when the
 * wait starts.
 */

export type GitHubSignal =
  | {
      kind: "pull-request";
      until: "merged" | "closed";
      /** Null means the run's own repository. */
      repository: string | null;
      number: number;
    }
  | { kind: "workflow-run"; workflow: string }
  | { kind: "named-checks"; names: string[] };

export type WaitSignal =
  | { kind: "minutes"; minutes: number }
  | { kind: "moment"; at: Date }
  | GitHubSignal;

type WaitCommand = Extract<StepCommand, { kind: "wait" }>;

const WHOLE_NUMBER = /^[1-9]\d{0,8}$/u;
const PULL_REQUEST = /^(?:(?<repository>[\w.-]+\/[\w.-]+)?#)?(?<number>[1-9]\d{0,8})$/u;
const PULL_REQUEST_ADDRESS =
  /^https:\/\/github\.com\/(?<repository>[\w.-]+\/[\w.-]+)\/pull\/(?<number>[1-9]\d{0,8})\/?$/u;
const WORKFLOW_FILE = /^[\w-][\w.-]*\.ya?ml$/u;
const moment = z.iso.datetime({ offset: true });

/** Null when the target is not one this kind of signal can be looked up by. */
export function readSignal({ signal, target }: WaitCommand): WaitSignal | null {
  const text = target.trim();
  switch (signal) {
    case "time":
      if (WHOLE_NUMBER.test(text)) return { kind: "minutes", minutes: Number(text) };
      return moment.safeParse(text).success ? { kind: "moment", at: new Date(text) } : null;
    case "pull-request-merged":
    case "pull-request-closed": {
      const found = (PULL_REQUEST.exec(text) ?? PULL_REQUEST_ADDRESS.exec(text))?.groups;
      if (!found) return null;
      const until = signal === "pull-request-merged" ? "merged" : "closed";
      const repository = found.repository ?? null;
      return { kind: "pull-request", until, repository, number: Number(found.number) };
    }
    case "workflow-run":
      return WORKFLOW_FILE.test(text) ? { kind: "workflow-run", workflow: text } : null;
    case "named-checks": {
      const names = text.split("\n").flatMap((line) => line.trim() || []);
      return names.length ? { kind: "named-checks", names: [...new Set(names)] } : null;
    }
  }
}
