import { z } from "zod";

import type { NamedValues } from "../engine/decide.js";
import type { StepCommand } from "./schema.js";

/**
 * What a wait step waits for, read from the text of its target:
 *
 * - `time`: minutes from the start of the step, such as `30`, or a moment such as
 *   `2026-12-25T09:00:00-08:00`.
 * - `pull-request-merged` and `pull-request-closed`: `12`, `#12`, `owner/name#12` or the pull
 *   request's address on github.com. Without a repository it is the run's own.
 * - `workflow-run`: the file name of a workflow, such as `ci.yml`, optionally pinned to a
 *   40-character commit id as `ci.yml@<sha>`.
 * - `named-checks`: names of checks, one on each line, optionally with a `@<sha>` line pinning
 *   the commit to inspect.
 *
 * Targets may reference named values from earlier steps (or an enclosing For each alias) with
 * `{name}`. When a workflow or named checks wait names no commit, it watches the commit the
 * run's directory stands at when the wait starts.
 */

export type GitHubSignal =
  | {
      kind: "pull-request";
      until: "merged" | "closed";
      /** Null means the run's own repository. */
      repository: string | null;
      number: number;
    }
  | {
      kind: "workflow-run";
      workflow: string;
      /** Explicit 40-hex commit id, or null to use the run directory's HEAD when the wait starts. */
      commit?: string | null;
    }
  | {
      kind: "named-checks";
      names: string[];
      /** Explicit 40-hex commit id, or null to use the run directory's HEAD when the wait starts. */
      commit?: string | null;
    };

export type WaitSignal =
  | { kind: "minutes"; minutes: number }
  | { kind: "moment"; at: Date }
  | GitHubSignal;

export type WaitCommand = Extract<StepCommand, { kind: "wait" }>;

export interface SignalTargetInspection {
  /** Valid named-value references (`{name}`) found in the target, deduplicated in order. */
  references: string[];
  /** True when the target syntax is valid as fixed text or as a named-value template. */
  valid: boolean;
  /** Human-readable reason when `valid` is false. */
  reason?: string;
}

export interface ResolvedWaitSignal {
  signal: WaitSignal;
  /** The resolved target text persisted in `wait.json` so restarts watch the exact same target. */
  target: string;
  /**
   * True when a pull-request target's repository can come from a dynamic named value rather than
   * fixed text in the graph, so runtime must verify it matches the run's own repository.
   */
  dynamicRepository: boolean;
}

export type ResolveSignalResult =
  | { ok: true; resolved: ResolvedWaitSignal }
  | { ok: false; reason: string };

const WHOLE_NUMBER = /^[1-9]\d{0,8}$/u;
const COMMIT_SHA = /^[0-9a-f]{40}$/iu;
const REPO_SEGMENT = /^[\w.-]+$/u;
const PULL_REQUEST = /^(?:(?<repository>[\w.-]+\/[\w.-]+)?#)?(?<number>[1-9]\d{0,8})$/u;
const PULL_REQUEST_ADDRESS =
  /^https:\/\/github\.com\/(?<repository>[\w.-]+\/[\w.-]+)\/pull\/(?<number>[1-9]\d{0,8})\/?$/u;
const WORKFLOW_FILE = /^[\w-][\w.-]*\.ya?ml$/u;
const VALUE_NAME = /^[a-z][a-z0-9_]{0,59}$/u;
const SINGLE_PLACEHOLDER = /^\{([a-z][a-z0-9_]{0,59})\}$/u;
const PLACEHOLDER = /\{([^{}]*)\}/gu;
const COMMIT_LINE = /^@(?<commit>[0-9a-f]{40})$/iu;
const COMMIT_TEMPLATE_LINE =
  /^@(?:(?<placeholder>\{[a-z][a-z0-9_]{0,59}\})|(?<commit>[0-9a-f]{40}))$/iu;
const moment = z.iso.datetime({ offset: true });

export function isValidGitHubRepository(repository: string): boolean {
  const parts = repository.split("/");
  if (parts.length !== 2) return false;
  return parts.every(
    (part) => REPO_SEGMENT.test(part) && part !== "." && part !== ".." && !part.includes(".."),
  );
}

export function isValidCommitSha(commit: string): boolean {
  return COMMIT_SHA.test(commit);
}

function readPullRequest(
  signal: "pull-request-merged" | "pull-request-closed",
  text: string,
): WaitSignal | null {
  const found = (PULL_REQUEST.exec(text) ?? PULL_REQUEST_ADDRESS.exec(text))?.groups;
  if (!found) return null;
  const repository = found.repository ?? null;
  if (repository !== null && !isValidGitHubRepository(repository)) return null;
  const until = signal === "pull-request-merged" ? "merged" : "closed";
  return { kind: "pull-request", until, repository, number: Number(found.number) };
}

function readWorkflowRun(text: string): WaitSignal | null {
  const parts = text.split("@");
  if (parts.length > 2) return null;
  const [workflow, commitPart] = parts;
  if (!workflow || !WORKFLOW_FILE.test(workflow)) return null;
  if (commitPart === undefined) return { kind: "workflow-run", workflow, commit: null };
  if (!COMMIT_SHA.test(commitPart)) return null;
  return { kind: "workflow-run", workflow, commit: commitPart.toLowerCase() };
}

function readNamedChecks(text: string): WaitSignal | null {
  let commit: string | null = null;
  const names: string[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const commitMatch = COMMIT_LINE.exec(line)?.groups;
    if (commitMatch?.commit) {
      if (commit !== null) return null;
      commit = commitMatch.commit.toLowerCase();
      continue;
    }
    names.push(line);
  }
  return names.length ? { kind: "named-checks", names: [...new Set(names)], commit } : null;
}

/** Null when the target is not one this kind of signal can be looked up by. */
export function readSignal({ signal, target }: WaitCommand): WaitSignal | null {
  const text = target.trim();
  switch (signal) {
    case "time":
      if (WHOLE_NUMBER.test(text)) return { kind: "minutes", minutes: Number(text) };
      return moment.safeParse(text).success ? { kind: "moment", at: new Date(text) } : null;
    case "pull-request-merged":
    case "pull-request-closed":
      return readPullRequest(signal, text);
    case "workflow-run":
      return readWorkflowRun(text);
    case "named-checks":
      return readNamedChecks(text);
  }
}

/**
 * Legacy fixed-text parser for recovering older `wait.json` files written before dynamic targets
 * and commit selectors existed: preserves literal `{...}` text and `@<sha>` lines in
 * `named-checks` without placeholder substitution or commit-selector stripping.
 */
export function readLegacyFixedSignal({ signal, target }: WaitCommand): WaitSignal | null {
  const text = target.trim();
  if (signal === "named-checks") {
    const names = [
      ...new Set(
        text
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
      ),
    ];
    return names.length ? { kind: "named-checks", names, commit: null } : null;
  }
  if (signal === "workflow-run") {
    return WORKFLOW_FILE.test(text) ? { kind: "workflow-run", workflow: text, commit: null } : null;
  }
  return readSignal({ kind: "wait", signal, target });
}

function extractPlaceholders(
  target: string,
): { ok: true; references: string[] } | { ok: false; references: string[]; reason: string } {
  const references: string[] = [];
  const seen = new Set<string>();
  for (const match of target.matchAll(PLACEHOLDER)) {
    const inner = match[1] ?? "";
    if (!VALUE_NAME.test(inner)) {
      return {
        ok: false,
        references,
        reason: `"${match[0]}" is not a valid value reference in wait target "${target}".`,
      };
    }
    if (!seen.has(inner)) {
      seen.add(inner);
      references.push(inner);
    }
  }
  const withoutPlaceholders = target.replace(PLACEHOLDER, "");
  if (withoutPlaceholders.includes("{") || withoutPlaceholders.includes("}")) {
    return {
      ok: false,
      references,
      reason: `Unmatched brace in wait target "${target}".`,
    };
  }
  return { ok: true, references };
}

function probePullRequestTemplate(
  signal: "pull-request-merged" | "pull-request-closed",
  text: string,
): boolean {
  const replaceRepoPart = (part: string) => {
    if (!part.includes("/")) {
      return SINGLE_PLACEHOLDER.test(part) ? "owner/name" : "invalid";
    }
    return part.replace(PLACEHOLDER, "owner");
  };

  if (text.startsWith("https://github.com/")) {
    const rest = text.slice("https://github.com/".length);
    const pullIndex = rest.lastIndexOf("/pull/");
    if (pullIndex <= 0) return false;
    const repoPart = replaceRepoPart(rest.slice(0, pullIndex));
    const numberPart = rest.slice(pullIndex + "/pull/".length).replace(PLACEHOLDER, "12");
    return (
      readSignal({
        signal,
        target: `https://github.com/${repoPart}/pull/${numberPart}`,
        kind: "wait",
      }) !== null
    );
  }
  const hashIndex = text.indexOf("#");
  if (hashIndex >= 0) {
    const repoPart = hashIndex > 0 ? replaceRepoPart(text.slice(0, hashIndex)) : "";
    const numberPart = text.slice(hashIndex + 1).replace(PLACEHOLDER, "12");
    return readSignal({ signal, target: `${repoPart}#${numberPart}`, kind: "wait" }) !== null;
  }
  return SINGLE_PLACEHOLDER.test(text);
}

function probeWorkflowTemplate(text: string): boolean {
  const parts = text.split("@");
  if (parts.length > 2) return false;
  const [workflowPart, commitPart] = parts;
  if (!workflowPart) return false;
  const probedWorkflow = SINGLE_PLACEHOLDER.test(workflowPart)
    ? "ci.yml"
    : workflowPart.replace(PLACEHOLDER, "ci");
  if (!WORKFLOW_FILE.test(probedWorkflow)) return false;
  if (commitPart === undefined) return true;
  return COMMIT_SHA.test(commitPart) || SINGLE_PLACEHOLDER.test(commitPart);
}

function probeNamedChecksTemplate(text: string): boolean {
  let commitLines = 0;
  let checkLines = 0;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (COMMIT_TEMPLATE_LINE.test(line)) {
      commitLines += 1;
      if (commitLines > 1) return false;
      continue;
    }
    checkLines += 1;
  }
  return checkLines > 0;
}

/** Validates wait target syntax and lists any named-value references it uses. */
export function inspectSignalTarget(command: WaitCommand): SignalTargetInspection {
  const extracted = extractPlaceholders(command.target);
  if (!extracted.ok) {
    return { references: extracted.references, valid: false, reason: extracted.reason };
  }
  const { references } = extracted;
  if (references.length === 0) {
    return { references, valid: readSignal(command) !== null };
  }
  const text = command.target.trim();
  let valid = false;
  switch (command.signal) {
    case "time":
      valid = SINGLE_PLACEHOLDER.test(text);
      break;
    case "pull-request-merged":
    case "pull-request-closed":
      valid = probePullRequestTemplate(command.signal, text);
      break;
    case "workflow-run":
      valid = probeWorkflowTemplate(text);
      break;
    case "named-checks":
      valid = probeNamedChecksTemplate(text);
      break;
  }
  return { references, valid };
}

function hasStaticPullRequestRepository(target: string): boolean {
  const text = target.trim();
  if (text.startsWith("https://github.com/")) {
    const rest = text.slice("https://github.com/".length);
    const pullIndex = rest.lastIndexOf("/pull/");
    if (pullIndex <= 0) return false;
    const repoPart = rest.slice(0, pullIndex);
    return !repoPart.includes("{") && isValidGitHubRepository(repoPart);
  }
  const hashIndex = text.indexOf("#");
  if (hashIndex <= 0) return false;
  const repoPart = text.slice(0, hashIndex);
  return !repoPart.includes("{") && isValidGitHubRepository(repoPart);
}

function substituteText(
  text: string,
  values: NamedValues,
  allowList: boolean,
): { ok: true; text: string } | { ok: false; reason: string } {
  let failure: string | null = null;
  const replaced = text.replace(PLACEHOLDER, (_match, name: string) => {
    if (failure) return "";
    if (!Object.hasOwn(values, name)) {
      failure = `The wait target needs value "${name}", which no earlier step gave.`;
      return "";
    }
    const value = values[name];
    if (Array.isArray(value)) {
      if (!allowList) {
        failure = `Value "${name}" is a list, but this wait expects a single value.`;
        return "";
      }
      const items = value.map((item) => item.trim()).filter(Boolean);
      if (!items.length) {
        failure = `Value "${name}" is empty and gives no checks to wait for.`;
        return "";
      }
      return items.join("\n");
    }
    const trimmed = value.trim();
    if (!trimmed) {
      failure = `Value "${name}" is empty.`;
      return "";
    }
    if (!allowList && (trimmed.includes("\n") || trimmed.includes("\r"))) {
      failure = `Value "${name}" cannot span multiple lines for this wait.`;
      return "";
    }
    return trimmed;
  });
  return failure ? { ok: false, reason: failure } : { ok: true, text: replaced };
}

function resolveWorkflowTarget(
  target: string,
  values: NamedValues,
): { ok: true; text: string } | { ok: false; reason: string } {
  const parts = target.trim().split("@");
  if (parts.length > 2) {
    return { ok: false, reason: `"${target}" is not something this step can wait for.` };
  }
  const [workflowPart, commitPart] = parts;
  const expandedWorkflow = substituteText(workflowPart ?? "", values, false);
  if (!expandedWorkflow.ok) return expandedWorkflow;
  if (expandedWorkflow.text.includes("@")) {
    return {
      ok: false,
      reason: `Workflow name in "${target}" cannot contain a commit selector ("@").`,
    };
  }
  if (commitPart === undefined) return { ok: true, text: expandedWorkflow.text };
  const expandedCommit = substituteText(commitPart, values, false);
  if (!expandedCommit.ok) return expandedCommit;
  return { ok: true, text: `${expandedWorkflow.text}@${expandedCommit.text.trim()}` };
}

function resolveNamedChecksTarget(
  target: string,
  values: NamedValues,
): { ok: true; text: string } | { ok: false; reason: string } {
  const resolvedLines: string[] = [];
  for (const rawLine of target.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const isCommitLine = COMMIT_TEMPLATE_LINE.test(line);
    const expanded = substituteText(line, values, !isCommitLine);
    if (!expanded.ok) return expanded;
    if (isCommitLine && !COMMIT_LINE.test(expanded.text.trim())) {
      return {
        ok: false,
        reason: `"${expanded.text.trim()}" is not a valid commit id for this wait.`,
      };
    }
    if (!isCommitLine && expanded.text.split("\n").some((item) => COMMIT_LINE.test(item.trim()))) {
      return {
        ok: false,
        reason: `Check names in "${target}" cannot contain a commit selector line.`,
      };
    }
    resolvedLines.push(expanded.text);
  }
  return { ok: true, text: resolvedLines.join("\n") };
}

/**
 * Resolves a wait target against the run's named values and parses the resulting signal.
 * Existing fixed-text targets work identically without consulting `values`.
 */
export function resolveSignal(command: WaitCommand, values: NamedValues): ResolveSignalResult {
  const inspection = inspectSignalTarget(command);
  if (!inspection.valid) {
    return {
      ok: false,
      reason: inspection.reason ?? `"${command.target}" is not something this step can wait for.`,
    };
  }
  if (inspection.references.length === 0) {
    const signal = readSignal(command);
    if (!signal) {
      return {
        ok: false,
        reason: `"${command.target}" is not something this step can wait for.`,
      };
    }
    return {
      ok: true,
      resolved: { signal, target: command.target.trim(), dynamicRepository: false },
    };
  }

  let expanded: { ok: true; text: string } | { ok: false; reason: string };
  if (command.signal === "named-checks") {
    expanded = resolveNamedChecksTarget(command.target, values);
  } else if (command.signal === "workflow-run") {
    expanded = resolveWorkflowTarget(command.target, values);
  } else {
    expanded = substituteText(command.target.trim(), values, false);
  }
  if (!expanded.ok) return expanded;

  const target = expanded.text.trim();
  const signal = readSignal({ ...command, target });
  if (!signal) {
    return {
      ok: false,
      reason: `"${target}" (from "${command.target}") is not something this step can wait for.`,
    };
  }
  const dynamicRepository =
    signal.kind === "pull-request" && !hasStaticPullRequestRepository(command.target);
  return { ok: true, resolved: { signal, target, dynamicRepository } };
}
