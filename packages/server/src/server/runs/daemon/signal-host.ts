import { parseGitHubRemoteUrl } from "@getpaseo/protocol/git-remote";
import { z } from "zod";

import { runGitCommand } from "../../../utils/run-git-command.js";
import {
  defaultFactoryGitHub,
  type FactoryGitHub,
  type GitHubResponse,
} from "../../factory/project/claims.js";
import { isValidCommitSha, isValidGitHubRepository, type GitHubSignal } from "../graph/signal.js";
import type { SignalHost, SignalLook } from "../ports/signal-wait.js";

/** Reads a wait step's signal from GitHub, with the sign-in the daemon's `gh` already has. */

export interface SignalHostOptions {
  github?: Pick<FactoryGitHub, "rest">;
  /** Git's answer, trimmed. Null when the command fails, as outside a repository. */
  git?: (directory: string, args: string[]) => Promise<string | null>;
}

const NOT_YET: SignalLook = { kind: "not-yet" };

const pullRequest = z.object({ state: z.enum(["open", "closed"]), merged: z.boolean() });
const workflowRuns = z.object({
  workflow_runs: z.array(
    z.object({
      id: z.number(),
      created_at: z.string(),
      status: z.string().nullable(),
      conclusion: z.string().nullable(),
      html_url: z.string(),
    }),
  ),
});
const checkRuns = z.object({
  check_runs: z.array(
    z.object({ id: z.number(), status: z.string(), conclusion: z.string().nullable() }),
  ),
});
const commitStatus = z.object({
  statuses: z.array(z.object({ context: z.string(), state: z.string() })),
});

/** As many as GitHub puts on one page. */
const PAGE_SIZE = 100;

/** GitHub lets a required check through with any of these. */
const PASSING = new Set(["success", "neutral", "skipped"]);

async function runGit(directory: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await runGitCommand(args, { cwd: directory, timeout: 10_000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function failed(summary: string): SignalLook {
  return { kind: "failed", summary };
}

/** Null when GitHub says there is no such thing. Throws when it did not say. */
function read<Value>({ status, body }: GitHubResponse, schema: z.ZodType<Value>): Value | null {
  if (status === 404) return null;
  if (status !== 200) throw new Error(`GitHub answered with status ${status}.`);
  return schema.parse(body);
}

export function createSignalHost({
  github = defaultFactoryGitHub,
  git = runGit,
}: SignalHostOptions = {}): SignalHost {
  async function get<Value>(route: string, schema: z.ZodType<Value>): Promise<Value | null> {
    return read(await github.rest("GET", route), schema);
  }

  async function lookAtPullRequest(
    { number, until }: Extract<GitHubSignal, { kind: "pull-request" }>,
    repository: string,
  ): Promise<SignalLook> {
    const name = `${repository}#${number}`;
    const found = await get(`repos/${repository}/pulls/${number}`, pullRequest);
    if (!found) return failed(`There is no pull request ${name}, or this Host cannot see it.`);
    if (found.merged) return { kind: "passed", summary: `${name} is merged.` };
    if (found.state === "open") return NOT_YET;
    return until === "closed"
      ? { kind: "passed", summary: `${name} is closed.` }
      : failed(`${name} was closed without a merge.`);
  }

  async function lookAtWorkflow(
    workflow: string,
    repository: string,
    commit: string,
  ): Promise<SignalLook> {
    const route = `repos/${repository}/actions/workflows/${encodeURIComponent(workflow)}/runs?head_sha=${commit}&per_page=${PAGE_SIZE}`;
    const found = await get(route, workflowRuns);
    if (!found) return failed(`${repository} has no workflow ${workflow} this Host can see.`);
    // Two runs can begin in the same second. The later one has the higher id.
    const newest = found.workflow_runs
      .toSorted(
        (left, right) =>
          Date.parse(left.created_at) - Date.parse(right.created_at) || left.id - right.id,
      )
      .at(-1);
    if (newest?.status !== "completed") return NOT_YET;
    const summary = `${workflow} ended with "${newest.conclusion}": ${newest.html_url}`;
    return newest.conclusion === "success" ? { kind: "passed", summary } : failed(summary);
  }

  /** The conclusion of the newest check of that name. Null while it is not there or at work. */
  async function conclusionOf(
    name: string,
    repository: string,
    commit: string,
  ): Promise<string | null> {
    const at = `repos/${repository}/commits/${commit}`;
    const runs = await get(
      `${at}/check-runs?check_name=${encodeURIComponent(name)}&filter=latest&per_page=${PAGE_SIZE}`,
      checkRuns,
    );
    const newest = runs?.check_runs.toSorted((left, right) => left.id - right.id).at(-1);
    if (newest) return newest.status === "completed" ? newest.conclusion : null;
    // An older kind of check. GitHub gives the newest one of each name, a page at a time.
    for (let page = 1; ; page += 1) {
      const route = `${at}/status?per_page=${PAGE_SIZE}&page=${page}`;
      const statuses = (await get(route, commitStatus))?.statuses ?? [];
      const state = statuses.find(({ context }) => context === name)?.state;
      if (state !== undefined) return state === "pending" ? null : state;
      if (statuses.length < PAGE_SIZE) return null;
    }
  }

  async function lookAtChecks(
    names: string[],
    repository: string,
    commit: string,
  ): Promise<SignalLook> {
    const checks = await Promise.all(
      names.map(async (name) => ({
        name,
        conclusion: await conclusionOf(name, repository, commit),
      })),
    );
    const bad = checks.filter(({ conclusion }) => conclusion && !PASSING.has(conclusion));
    if (bad.length) {
      const list = bad.map(({ name, conclusion }) => `${name} ("${conclusion}")`).join(", ");
      return failed(`These checks did not pass on ${commit}: ${list}.`);
    }
    if (checks.some(({ conclusion }) => conclusion === null)) return NOT_YET;
    return { kind: "passed", summary: `Every named check passed on ${commit}.` };
  }

  return {
    commitOf: (directory) => git(directory, ["rev-parse", "--verify", "HEAD"]),

    async repositoryOf(directory) {
      const origin = await git(directory, ["config", "--get", "remote.origin.url"]);
      return (origin ? parseGitHubRemoteUrl(origin)?.repo : null) ?? null;
    },

    async look(signal, { repository, commit }) {
      if (!repository) return failed("The run's directory is not a clone of a GitHub repository.");
      if (!isValidGitHubRepository(repository)) {
        return failed(`"${repository}" is not a valid GitHub repository.`);
      }
      if (signal.kind === "pull-request") return lookAtPullRequest(signal, repository);
      if (signal.commit && commit && signal.commit.toLowerCase() !== commit.toLowerCase()) {
        return failed(
          `Wait target pins commit ${signal.commit}, which conflicts with commit ${commit}.`,
        );
      }
      const targetCommit = commit ?? signal.commit ?? null;
      if (!targetCommit) return failed("The run's directory stands at no commit.");
      if (!isValidCommitSha(targetCommit)) {
        return failed(`"${targetCommit}" is not a valid commit id.`);
      }
      return signal.kind === "workflow-run"
        ? lookAtWorkflow(signal.workflow, repository, targetCommit.toLowerCase())
        : lookAtChecks(signal.names, repository, targetCommit.toLowerCase());
    },
  };
}
