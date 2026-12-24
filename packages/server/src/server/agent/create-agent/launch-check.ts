import type { AgentLaunchCheckResult } from "@getpaseo/protocol/messages";
import { PaseoToolInputError, type PaseoToolCatalog } from "../tools/types.js";
import { LAUNCH_CHECK_NEVER_COVERED, LAUNCH_CHECK_NOT_COVERED } from "./create.js";
import { launchFailureStageOf, launchRefusalCode } from "./launch-log.js";

/** Short enough to cost almost nothing, and it asks for no tools. */
export const LAUNCH_CHECK_PROMPT =
  "This is a launch self-test the owner started. Reply with the single word OK and stop. Do not use any tools.";
export const LAUNCH_CHECK_TITLE = "Launch self-test";
const FIRST_TURN_TIMEOUT_MS = 120_000;

export interface LaunchCheckRequest {
  callerAgentId: string;
  profileId?: string;
  provider?: string;
  start?: boolean;
}

export interface LaunchCheckDependencies {
  /**
   * The catalog the caller's own Vorteo tools run through; null when the thread is not loaded or
   * has no tools. The check must use it, not the owner's create path: a thread's launches are
   * refused by rules the owner's are not.
   */
  catalogFor(callerAgentId: string): Promise<PaseoToolCatalog | null>;
  /** How the worker's first turn ended, or "timeout" once the signal fires. */
  waitForFirstTurn(
    agentId: string,
    signal: AbortSignal,
  ): Promise<{ outcome: string; error: string | null }>;
  archive(agentId: string): Promise<void>;
}

type Verdict = Pick<AgentLaunchCheckResult, "ok" | "stage" | "code" | "message">;
type Started = NonNullable<AgentLaunchCheckResult["started"]>;
export type LaunchCheckOutcome = Verdict &
  Pick<AgentLaunchCheckResult, "notCovered"> & { started?: Started };

const PASSED: Verdict = { ok: true, stage: null, code: null, message: null };

/** One sentence per problem the tool's input check found, naming the field if its text does not. */
function inputProblems(issues: NonNullable<PaseoToolInputError["issues"]>): string {
  return issues
    .map((issue) => {
      const field = issue.path.map(String).join(".");
      const text =
        field && !issue.message.includes(field) ? `${issue.message} at ${field}` : issue.message;
      return /[.!?]$/.test(text) ? text : `${text}.`;
    })
    .join(" ");
}

function messageOf(error: unknown): string {
  // An input error's own text is its issues as JSON.
  if (error instanceof PaseoToolInputError && error.issues?.length)
    return inputProblems(error.issues);
  return error instanceof Error ? error.message : String(error);
}

function refused(error: unknown): Verdict {
  return {
    ok: false,
    stage: launchFailureStageOf(error) ?? "request",
    code: launchRefusalCode(error),
    message: messageOf(error),
  };
}

function toolArguments(request: LaunchCheckRequest): Record<string, unknown> {
  return {
    title: LAUNCH_CHECK_TITLE,
    initialPrompt: LAUNCH_CHECK_PROMPT,
    // The caller is being tested as, not told about it.
    notifyOnFinish: false,
    ...(request.profileId ? { profileId: request.profileId } : {}),
    ...(request.provider ? { provider: request.provider } : {}),
  };
}

function createdAgentId(result: { structuredContent?: unknown }): string | null {
  const content = result.structuredContent;
  if (!content || typeof content !== "object") return null;
  const agentId = (content as { agentId?: unknown }).agentId;
  return typeof agentId === "string" && agentId ? agentId : null;
}

/** Starts one real worker through the caller's create_agent tool, waits a turn, archives it. */
async function startAndArchive(
  dependencies: LaunchCheckDependencies,
  catalog: PaseoToolCatalog,
  request: LaunchCheckRequest,
): Promise<Started> {
  let agentId: string | null = null;
  let outcome = "not-started";
  let error: string | null = null;
  try {
    agentId = createdAgentId(await catalog.executeTool("create_agent", toolArguments(request)));
    if (!agentId) throw new Error("The launch returned no thread.");
    const turn = await dependencies.waitForFirstTurn(
      agentId,
      AbortSignal.timeout(FIRST_TURN_TIMEOUT_MS),
    );
    outcome = turn.outcome;
    error = turn.error;
  } catch (failure) {
    outcome = agentId ? "failed" : "not-started";
    error = messageOf(failure);
  }
  if (!agentId) return { agentId, outcome, error, archived: false, archiveError: null };
  try {
    await dependencies.archive(agentId);
    return { agentId, outcome, error, archived: true, archiveError: null };
  } catch (failure) {
    // The owner must know a thread was left behind, and why.
    return { agentId, outcome, error, archived: false, archiveError: messageOf(failure) };
  }
}

/**
 * Whether `callerAgentId` could start a worker, by running its own create_agent tool up to
 * registration. A refusal is a result, not an error: it comes back with its stage and the text
 * the thread would be given, or that text as sentences when the input check refused. `start` then runs one real worker, only when the dry run passed.
 */
export async function runLaunchCheck(
  dependencies: LaunchCheckDependencies,
  request: LaunchCheckRequest,
): Promise<LaunchCheckOutcome> {
  const notCovered = [...LAUNCH_CHECK_NOT_COVERED];
  let catalog: PaseoToolCatalog | null;
  try {
    catalog = await dependencies.catalogFor(request.callerAgentId);
  } catch (error) {
    return { ...refused(error), notCovered };
  }
  if (!catalog?.checkCreateAgent) {
    return {
      ok: false,
      stage: "request",
      code: "caller-unavailable",
      message:
        "This thread is not loaded on the Host, or Vorteo tools are off for it, so it cannot start workers. Open the thread once, then test again.",
      notCovered,
    };
  }
  try {
    await catalog.checkCreateAgent(toolArguments(request));
  } catch (error) {
    return { ...refused(error), notCovered };
  }
  if (!request.start) return { ...PASSED, notCovered };
  const started = await startAndArchive(dependencies, catalog, request);
  // A worker that finished its turn exercised registration and the first prompt as well.
  return {
    ...PASSED,
    notCovered: started.outcome === "completed" ? [...LAUNCH_CHECK_NEVER_COVERED] : notCovered,
    started,
  };
}
