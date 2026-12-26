import { existingTestsTouched } from "../practice/test-files.js";
import { sensitiveFiles } from "../plan-rules.js";
import { checksWithRecipe, isReviewable } from "../pull-checks.js";
import { readPullAt, type AtCommit } from "./issue-now.js";
import { failed, named, waiting, type ActionAnswer, type FactoryActionPorts } from "./ports.js";

/** The actions that look at one exact commit of the issue's pull request and change nothing. */

const FILES_NOT_READ = "The pull request is in GitHub's merge queue, where its files are not read.";

/** Whether a Reviewer may read the commit. Its other checks may still be at work. */
export async function checksBeforeReview(
  ports: FactoryActionPorts,
  at: AtCommit,
): Promise<ActionAnswer> {
  const read = await readPullAt(ports, at);
  if (read.kind !== "pull") return read;
  const { pull } = read;
  const { head } = at;
  if (pull.checks === "failing") return failed(`Required checks failed on ${head}.`);
  if (!isReviewable(pull)) return waiting(`The checks before the review of ${head} are not done.`);
  const summary =
    pull.checks === "passing"
      ? `The checks before the review passed on ${head}.`
      : `${head} may be reviewed while its other checks run.`;
  return { kind: "done", outcome: "passed", summary, values: {}, commit: head };
}

/** Whether every check passed, as Factory requires before it lets the work be accepted. */
export async function checksComplete(
  ports: FactoryActionPorts,
  at: AtCommit,
): Promise<ActionAnswer> {
  const read = await readPullAt(ports, at);
  if (read.kind !== "pull") return read;
  const { issue, head } = at;
  const { checks } = read.pull;
  if (checks === "failing") return failed(`Required checks failed on ${head}.`);
  const verified = await ports.completeChecks(issue, head);
  if (checksWithRecipe(checks, verified) !== "passing") {
    return waiting(`Not every check of ${head} has passed yet.`);
  }
  if (!(await ports.heavyChecksReady(issue, head))) {
    return waiting(`The heavy checks have not passed on ${head} yet.`);
  }
  const summary = `Every check passed on ${head}.`;
  return { kind: "done", outcome: "passed", summary, values: {}, commit: head };
}

export async function sensitiveFilesTouched(
  ports: FactoryActionPorts,
  at: AtCommit,
): Promise<ActionAnswer> {
  const read = await readPullAt(ports, at);
  if (read.kind !== "pull") return read;
  if (!read.pull.changes) return waiting(FILES_NOT_READ);
  const { sensitivePaths } = await ports.readPolicy();
  const files = [...new Set(sensitiveFiles(read.pull.files, sensitivePaths))].sort();
  const summary = files.length
    ? `${at.head} changes sensitive files: ${named(files)}.`
    : `${at.head} changes no sensitive file.`;
  const values = { sensitive_files: files };
  const outcome = files.length ? "some" : "none";
  return { kind: "done", outcome, summary, values, commit: at.head };
}

export async function existingTestsChanged(
  ports: FactoryActionPorts,
  at: AtCommit,
): Promise<ActionAnswer> {
  const read = await readPullAt(ports, at);
  if (read.kind !== "pull") return read;
  if (!read.pull.changes) return waiting(FILES_NOT_READ);
  const files = existingTestsTouched(read.pull.changes);
  const summary = files.length
    ? `${at.head} edits, removes or renames existing tests: ${named(files)}.`
    : `${at.head} leaves every existing test as it was.`;
  const values = { changed_tests: files };
  const outcome = files.length ? "changed" : "unchanged";
  return { kind: "done", outcome, summary, values, commit: at.head };
}
