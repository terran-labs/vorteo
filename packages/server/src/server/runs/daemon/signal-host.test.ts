import { expect, it } from "vitest";

import type { GitHubSignal } from "../graph/signal.js";
import { createSignalHost } from "./signal-host.js";

const COMMIT = "a".repeat(40);
const merged: GitHubSignal = {
  kind: "pull-request",
  until: "merged",
  repository: "redwood/homes",
  number: 12,
};
const closed: GitHubSignal = { ...merged, until: "closed" };
const workflow: GitHubSignal = { kind: "workflow-run", workflow: "ci.yml" };
const checks: GitHubSignal = { kind: "named-checks", names: ["lint", "deploy/preview"] };

function workflowRun(id: number, created_at: string, status: string, conclusion: string | null) {
  return { id, created_at, status, conclusion, html_url: "https://github.com/run" };
}

const LINT = "check-runs?check_name=lint";
const PREVIEW = "check-runs?check_name=deploy%2Fpreview";
const passedRun = { check_runs: [{ id: 1, status: "completed", conclusion: "success" }] };
const noRun = { check_runs: [] };

it.each<{ name: string; signal: GitHubSignal; answers: Record<string, unknown>; kind: string }>([
  {
    name: "a pull request closed without a merge, for a wait for the merge",
    signal: merged,
    answers: { "pulls/12": { state: "closed", merged: false } },
    kind: "failed",
  },
  {
    name: "the same pull request, for a wait for its close",
    signal: closed,
    answers: { "pulls/12": { state: "closed", merged: false } },
    kind: "passed",
  },
  { name: "a pull request that is not there", signal: merged, answers: {}, kind: "failed" },
  {
    name: "a workflow whose newer run, from the same second, is still at work",
    signal: workflow,
    answers: {
      "workflows/ci.yml/runs": {
        workflow_runs: [
          workflowRun(3, "2026-01-02T00:00:00Z", "in_progress", null),
          workflowRun(2, "2026-01-02T00:00:00Z", "completed", "success"),
          workflowRun(4, "2026-01-01T00:00:00Z", "completed", "failure"),
        ],
      },
    },
    kind: "not-yet",
  },
  {
    name: "a check run and an older kind of check, on the second page, that both passed",
    signal: checks,
    answers: {
      [LINT]: passedRun,
      [PREVIEW]: noRun,
      "&page=1": {
        statuses: Array.from({ length: 100 }, (_, n) => ({
          context: `job ${n}`,
          state: "pending",
        })),
      },
      "&page=2": { statuses: [{ context: "deploy/preview", state: "success" }] },
    },
    kind: "passed",
  },
  {
    name: "one check that failed while another has not begun",
    signal: checks,
    answers: {
      [LINT]: { check_runs: [{ id: 2, status: "completed", conclusion: "failure" }] },
      [PREVIEW]: noRun,
      "/status": { statuses: [] },
    },
    kind: "failed",
  },
])("reads $name", async ({ signal, answers, kind }) => {
  const host = createSignalHost({
    git: async () => "git@github.com:redwood/homes.git",
    github: {
      async rest(_method, route) {
        expect(route).toMatch(/^repos\/redwood\/homes\//u);
        const found = Object.entries(answers).find(([part]) => route.includes(part));
        return found ? { status: 200, body: found[1] } : { status: 404, body: null };
      },
    },
  });
  const repository = await host.repositoryOf("/work");
  expect((await host.look(signal, { repository, commit: COMMIT })).kind).toBe(kind);
});

it("throws when GitHub did not say, so nobody takes it for an answer", async () => {
  const host = createSignalHost({
    github: { rest: async () => ({ status: 502, body: null }) },
  });
  const at = { repository: "redwood/homes", commit: null };
  await expect(host.look(merged, at)).rejects.toThrow("502");
});

it("uses an explicit signal commit SHA and refuses invalid commit or repository identifiers", async () => {
  const explicitSha = "b".repeat(40);
  const seenRoutes: string[] = [];
  const host = createSignalHost({
    github: {
      async rest(_method, route) {
        seenRoutes.push(route);
        return {
          status: 200,
          body: {
            workflow_runs: [workflowRun(1, "2026-01-02T00:00:00Z", "completed", "success")],
          },
        };
      },
    },
  });
  const passed = await host.look(
    { kind: "workflow-run", workflow: "ci.yml", commit: explicitSha },
    { repository: "redwood/homes", commit: null },
  );
  expect(passed.kind).toBe("passed");
  expect(seenRoutes).toEqual([
    `repos/redwood/homes/actions/workflows/ci.yml/runs?head_sha=${explicitSha}&per_page=100`,
  ]);

  const badCommit = await host.look(workflow, { repository: "redwood/homes", commit: "not-a-sha" });
  expect(badCommit.kind).toBe("failed");
  const badRepo = await host.look(merged, { repository: "../other", commit: null });
  expect(badRepo.kind).toBe("failed");
});

it("refuses conflicting explicit signal commit and recorded commit without calling GitHub", async () => {
  const seenRoutes: string[] = [];
  const host = createSignalHost({
    github: {
      async rest(_method, route) {
        seenRoutes.push(route);
        return { status: 200, body: { workflow_runs: [] } };
      },
    },
  });
  const conflict = await host.look(
    { kind: "workflow-run", workflow: "ci.yml", commit: "a".repeat(40) },
    { repository: "redwood/homes", commit: "b".repeat(40) },
  );
  expect(conflict.kind).toBe("failed");
  expect(seenRoutes).toEqual([]);
});
