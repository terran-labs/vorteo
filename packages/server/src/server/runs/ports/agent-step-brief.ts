import { stepKey } from "../daemon/labels.js";
import type { SideWithoutResult } from "../engine/decide.js";
import type { StepToStart, StopReason } from "../engine/driver.js";
import type { StepResult } from "../record/moves.js";

/**
 * What a step's thread is told. The text depends on nothing but the step, so a brief sent again
 * after a restart is the same brief.
 */

interface GivenResult {
  outcome: string;
  result: StepResult;
}

function quotedList(words: string[]): string {
  return words.map((word) => JSON.stringify(word)).join(", ");
}

function resultLines(opening: string, { outcome, result }: GivenResult): string {
  const lines = [`${opening} ${JSON.stringify(outcome)}. It wrote:`, "", result.summary];
  if (result.commit) lines.push("", `Its commit: ${result.commit}`);
  if (result.attachments.length) {
    lines.push("", "Files it left:", ...result.attachments.map((file) => `- ${file}`));
  }
  return lines.join("\n");
}

function sideLine({ side, why }: SideWithoutResult): string {
  const reason =
    why === "skipped" ? "The owner skipped it." : "It was stopped because another side was done.";
  return `There is no result from ${JSON.stringify(side)}. ${reason}`;
}

function earlierWork({ given }: StepToStart): string[] {
  const parts: string[] = [];
  if (given.againResult) {
    parts.push(
      resultLines("This part of the run is starting again, because a step ended with", {
        outcome: given.againResult.outcome,
        result: given.againResult.result,
      }),
    );
  }
  for (const { outcome, result } of given.lastResults) {
    parts.push(resultLines("The step before this one ended with", { outcome, result }));
  }
  parts.push(...given.sidesWithout.map(sideLine));
  const values = Object.entries(given.values);
  if (values.length) {
    const lines = values.map(([name, value]) => `- ${name}: ${JSON.stringify(value)}`);
    parts.push(["Values from earlier steps:", ...lines].join("\n"));
  }
  return parts;
}

/** Null for a thread made for the step. A borrowed one may do many, so it says which it finishes. */
function idToGive({ run, ticket, step }: StepToStart): string | null {
  return step.doer.by === "existing-thread" ? stepKey(run.runId, ticket) : null;
}

function howToFinish(start: StepToStart): string {
  const { step, given } = start;
  const id = idToGive(start);
  const lines = [
    "When the step is done, call the finish_step tool exactly once, with:",
    ...(id ? [`- step: ${JSON.stringify(id)}. It says which step you finish.`] : []),
    `- outcome: one of ${quotedList(given.outcomes)}. Pick the one that is true.`,
    "- summary: what you did, and what the next step needs to know. The next step sees only this.",
  ];
  if (step.gives.length) {
    lines.push(`- values: a JSON object that holds ${quotedList(step.gives)}.`);
  }
  // A borrowed thread works in its own directory, so its commits are not the run's.
  if (step.doer.by !== "existing-thread") {
    lines.push("- commit: the full id of your commit, if you made one.");
  }
  lines.push(
    "",
    "If finish_step refuses, read the reason, put it right and call it again. Once it accepts, end your turn.",
    "",
    "The run waits until you call finish_step. If you cannot do the step, do not pick an outcome that is not true. Say what stands in the way and end your turn.",
  );
  return lines.join("\n");
}

export function stepBrief(start: StepToStart): string {
  return briefOpening(
    start,
    `You are doing one step of a run. The step is called ${JSON.stringify(start.step.name)}. Do only this step. Other steps do the rest.`,
  );
}

/** For a thread that has work and a directory of its own. */
export function borrowedBrief(start: StepToStart): string {
  return briefOpening(
    start,
    `A run asks you to do one of its steps. The step is called ${JSON.stringify(start.step.name)}. Do only this step. Other steps do the rest. You stay in your own directory. The run works in ${start.run.directory}.`,
  );
}

function briefOpening(start: StepToStart, opening: string): string {
  const { run, step } = start;
  const sections = [
    opening,
    `# What the run is for\n\n${run.request.trim() || "The run was started without a request."}`,
    `# Your step\n\n${step.brief.trim() || "There are no further instructions. Do what the name of the step says."}`,
  ];
  const earlier = earlierWork(start);
  if (earlier.length) sections.push(`# What came before\n\n${earlier.join("\n\n")}`);
  sections.push(`# How to finish\n\n${howToFinish(start)}`);
  return sections.join("\n\n");
}

const WHY_STOPPED: Record<StopReason, string> = {
  stop: "The run was stopped.",
  "stop-others": "Another part of the run was done first.",
  "timed out": "The step ran out of time, and the run goes on without it.",
};

/** For a borrowed thread, which nothing interrupts when its step is called off. */
export function borrowedStopNotice(stepName: string, why: StopReason): string {
  return [
    `Your step ${JSON.stringify(stepName)} is no longer needed. ${WHY_STOPPED[why]}`,
    "Bring what you began for it to a safe point, and say what you left. Do not call finish_step for it.",
  ].join("\n");
}

export function stepReminder(start: StepToStart, isLast: boolean): string {
  const { step, given } = start;
  const id = idToGive(start);
  const lines = [
    `Your step ${JSON.stringify(step.name)} is still open. The run is waiting for it.`,
    `If the step is done, call finish_step now${id ? `, with step ${JSON.stringify(id)}` : ""}. The outcome is one of ${quotedList(given.outcomes)}.`,
    "If it is not done, carry on, and call finish_step when it is.",
    "If something stands in the way, say what it is.",
  ];
  if (isLast) {
    lines.push(
      "This is the last reminder. If your turn ends again without finish_step, the step counts as failed.",
    );
  }
  return lines.join("\n");
}
