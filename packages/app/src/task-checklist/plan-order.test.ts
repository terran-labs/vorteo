import { describe, expect, it } from "vitest";
import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { arrangeChecklist, foldsDoneSteps, stepsAwaitingAnswers } from "./plan-order";

function task(id: string, status: AgentTaskItem["status"]): AgentTaskItem {
  return { id, text: id, status, completed: status === "completed", source: "vorteo" };
}

function question(status: AgentQuestion["status"], blocks: string[]): AgentQuestion {
  return { status, blocks } as AgentQuestion;
}

describe("arrangeChecklist", () => {
  it("lifts a step an open question holds up, keeps the plan's order, and sets done steps aside", () => {
    const tasks = [
      task("write", "completed"),
      task("dry-run", "completed"),
      { ...task("review", "pending"), source: "provider" as const },
      task("migrate", "in_progress"),
      task("review", "review"),
      task("docs", "pending"),
      task("notes", "blocked"),
    ];
    const awaiting = stepsAwaitingAnswers([
      question("open", ["review"]),
      // An answered question no longer holds anything up.
      question("answered", ["notes"]),
    ]);
    const plan = arrangeChecklist(tasks, awaiting);
    const ids = (rows: AgentTaskItem[]) => rows.map((row) => row.id);

    expect(ids(plan.needsYou)).toEqual(["review"]);
    expect(ids(plan.ahead)).toEqual(["review", "migrate", "docs", "notes"]);
    expect(ids(plan.done)).toEqual(["write", "dry-run"]);
    expect(foldsDoneSteps(plan)).toBe(true);
    // A single done step costs no more room than the line that would fold it, and a finished
    // plan has nothing left to fold behind.
    expect(foldsDoneSteps(arrangeChecklist(tasks.slice(1), awaiting))).toBe(false);
    expect(foldsDoneSteps(arrangeChecklist(tasks.slice(0, 2), awaiting))).toBe(false);
  });
});
