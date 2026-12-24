import { createGitRefs, type GitRefsOptions } from "../../../runs/locks/git-refs.js";
import { claimRefOf } from "../../../runs/locks/work-item.js";
import type { ClaimRefStore } from "./claims.js";

export interface GitClaimStoreOptions extends GitRefsOptions {
  namespace?: "claims" | "gate-batches";
}

/** Lean's refs, keyed by issue number: the claims, and the gate batches kept the same way. */
export function createGitClaimStore({
  namespace = "claims",
  ...options
}: GitClaimStoreOptions): ClaimRefStore & {
  listIssues(): Promise<Array<{ issue: number; revision: string }>>;
} {
  const refs = createGitRefs(options);

  function refOf(issue: number): string {
    const claim = claimRefOf({ kind: "issue", repository: options.repository, number: issue });
    return namespace === "claims" ? claim : `refs/vorteo/gate-batches/${issue}`;
  }

  return {
    async listIssues() {
      const prefix = `refs/vorteo/${namespace}/`;
      return (await refs.list(prefix))
        .flatMap(({ ref, revision }) => {
          const issue = Number(ref.slice(prefix.length));
          if (!Number.isSafeInteger(issue) || issue <= 0 || refOf(issue) !== ref) return [];
          return [{ issue, revision }];
        })
        .sort((a, b) => a.issue - b.issue);
    },
    read: async (issue) => refs.read(refOf(issue)),
    async compareAndSwapWork(issue, expectedClaim, nextBody, work) {
      if (namespace !== "claims") throw new Error("Invalid Factory atomic work-ref update.");
      return refs.compareAndSwapWork(refOf(issue), expectedClaim, nextBody, {
        ...work,
        ref: `refs/heads/factory/issue-${issue}`,
      });
    },
    compareAndSwap: async (issue, expected, body) =>
      refs.compareAndSwap(refOf(issue), expected, body),
  };
}
