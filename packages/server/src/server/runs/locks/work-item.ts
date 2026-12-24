/**
 * What a claim is for. A claim is keyed by its work item, so an issue and a job that must run one
 * at a time use the same lock.
 */
export type WorkItem = IssueItem | JobItem;

export interface IssueItem {
  kind: "issue";
  /** `owner/name`. */
  repository: string;
  number: number;
}

/** Work only one Host may do at a time in a repository, such as `merge`, `release` or `intake`. */
export interface JobItem {
  kind: "job";
  repository: string;
  name: string;
}

/** Short, lower case and with no dots, so a name is always a valid last part of a Git ref. */
const JOB_NAME = /^[a-z][a-z0-9-]{0,62}$/u;

/**
 * The Git ref that holds the claim. Issue refs are live on GitHub and must not change. Jobs have
 * a namespace of their own, so the cleanup that scans issue claims never sees one.
 */
export function claimRefOf(item: WorkItem): string {
  if (item.kind === "issue") {
    if (!Number.isSafeInteger(item.number) || item.number <= 0)
      throw new Error("Invalid Factory issue number.");
    return `refs/vorteo/claims/${item.number}`;
  }
  if (!JOB_NAME.test(item.name)) throw new Error("Invalid job name.");
  return `refs/vorteo/jobs/${item.name}`;
}

export function sameRepository(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/** Names the item among all repositories. */
export function workItemKey(item: WorkItem): string {
  return `${item.repository.toLowerCase()} ${claimRefOf(item)}`;
}
