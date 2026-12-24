import type { Logger } from "pino";
import { PaseoToolInputError } from "../tools/types.js";

/**
 * Where a launch stopped. `request` is everything before the create command (tool arguments,
 * workspace and directory checks); `resolve` covers the profile, delegation and account routing,
 * where the refusal code tells them apart; `start` is after the thread was registered.
 */
export type LaunchStage =
  | "request"
  | "fence"
  | "profile-admission"
  | "resolve"
  | "validate"
  | "policy"
  | "reserve"
  | "sign-in"
  | "bindings"
  | "lead-confirmation"
  | "nodes"
  | "register"
  | "start";

export type LaunchPath =
  | "create_agent"
  | "request_lead_launch"
  | "lead_launch"
  | "schedule"
  | "session";

export interface LaunchAttempt {
  path: LaunchPath;
  callerAgentId?: string | null;
  profileId?: string | null;
  provider?: string | null;
  stage: LaunchStage;
}

export const LAUNCH_REFUSED_LOG_MESSAGE = "Thread launch refused";

const MESSAGE_LIMIT = 1000;
const FIELD_LIMIT = 200;

const stages = new WeakMap<object, LaunchStage>();
const logged = new WeakSet<object>();
const failureStages = new WeakMap<object, LaunchStage>();

/** Keeps the stage with an error that an outer caller will log, or drop. */
export function noteLaunchFailureStage(error: unknown, stage: LaunchStage): void {
  if (error && typeof error === "object") failureStages.set(error, stage);
}

export function launchFailureStageOf(error: unknown): LaunchStage | null {
  return (error && typeof error === "object" ? failureStages.get(error) : undefined) ?? null;
}

/** Records how far a launch got, keyed by its input object, so the catch can name the stage. */
export function markLaunchStage(input: object, stage: LaunchStage): void {
  stages.set(input, stage);
}

export function launchStageOf(input: object): LaunchStage {
  return stages.get(input) ?? "request";
}

function bounded(value: unknown, limit = FIELD_LIMIT): string | null {
  return typeof value === "string" && value ? value.slice(0, limit) : null;
}

/** The code a refusal carries (WorkerLaunchRefusal, ProfileLaunchError); null for other failures. */
export function launchRefusalCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  return bounded((error as { code?: unknown }).code);
}

/** A field name as the schema knows it; an unknown key is the caller's own text, so it must look like one. */
function fieldName(key: PropertyKey): string {
  const name = String(key);
  return /^[\w.-]{1,64}$/.test(name) ? name : "(unnamed field)";
}

/** The top-level fields the tool's input check refused; null when the failure is anything else. */
function refusedInputFields(error: unknown): string[] | null {
  if (!(error instanceof PaseoToolInputError) || !error.issues?.length) return null;
  const fields = error.issues.flatMap((issue) => {
    if (issue.path.length > 0) return [fieldName(issue.path[0]!)];
    return issue.code === "unrecognized_keys" ? issue.keys.map(fieldName) : ["(whole input)"];
  });
  return [...new Set(fields)];
}

function refusalMessage(error: unknown, inputFields: string[] | null): string | null {
  if (inputFields) return bounded(`Input check refused: ${inputFields.join(", ")}`, MESSAGE_LIMIT);
  return bounded(error instanceof Error ? error.message : String(error), MESSAGE_LIMIT);
}

/**
 * One line per failed launch: who asked, for what, where it stopped and the text the caller was
 * given. Never the prompt, title or environment. Input the tool's own check refused is recorded by
 * field name alone: nothing in it has been shown to be what its field claims. An error is recorded once, so an outer catch can
 * call this for failures that happened before the inner one was reached. Never throws.
 */
export function logLaunchFailure(logger: Logger, attempt: LaunchAttempt, error: unknown): void {
  try {
    if (error && typeof error === "object") {
      if (logged.has(error)) return;
      logged.add(error);
    }
    const inputFields = refusedInputFields(error);
    logger.warn(
      {
        event: "launch_refused",
        path: attempt.path,
        callerAgentId: bounded(attempt.callerAgentId),
        requestedProfileId: inputFields ? null : bounded(attempt.profileId),
        requestedProvider: inputFields ? null : bounded(attempt.provider),
        stage:
          (error && typeof error === "object" ? failureStages.get(error) : undefined) ??
          attempt.stage,
        refusalCode: launchRefusalCode(error),
        errorName: error instanceof Error ? bounded(error.name) : null,
        refusalMessage: refusalMessage(error, inputFields),
      },
      LAUNCH_REFUSED_LOG_MESSAGE,
    );
  } catch {
    // The caller's own error matters more than this record.
  }
}
