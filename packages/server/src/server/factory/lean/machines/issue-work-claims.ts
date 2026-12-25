import type { HoldVerdict, WorkClaims } from "../../../runs/locks/work-claims.js";
import { sameRepository, type WorkItem } from "../../../runs/locks/work-item.js";
import type { MachineLeasePort } from "./claims.js";

/**
 * Lean's issue claims, as a graph run uses them. The trust and protected-file checks, the work
 * branch and the bytes of the claim all stay with Lean's port.
 */
export function createIssueWorkClaims(options: {
  repository: string;
  installation: string;
  port: Pick<MachineLeasePort, "acquire" | "renew" | "release" | "readClaim" | "publishWork">;
  now(): Date;
}): WorkClaims {
  const { repository, installation, port } = options;

  function issueOf(item: WorkItem): number {
    if (item.kind !== "issue" || !sameRepository(item.repository, repository))
      throw new Error("This claim store holds the issues of one repository.");
    return item.number;
  }

  async function held(issue: number, generation: string) {
    const claim = await port.readClaim(issue);
    const live =
      claim?.record.installation === installation &&
      claim.record.generation === generation &&
      !claim.record.released &&
      claim.record.expiresAt * 1000 > options.now().getTime();
    return live ? claim : null;
  }

  async function check(item: WorkItem, generation: string): Promise<HoldVerdict> {
    const claim = await held(issueOf(item), generation);
    return claim ? { kind: "held", expiresAtMs: claim.record.expiresAt * 1000 } : { kind: "lost" };
  }

  async function renew(item: WorkItem, generation: string): Promise<HoldVerdict> {
    try {
      const lease = await port.renew(issueOf(item), generation);
      return { kind: "held", expiresAtMs: Date.parse(lease.expiresAt) };
    } catch (error) {
      // The port throws both for a lost claim and for a failure to reach GitHub.
      if ((await check(item, generation)).kind === "lost") return { kind: "lost" };
      throw error;
    }
  }

  return {
    check,
    renew,
    async take(item, generation) {
      const taken = await port.acquire(issueOf(item), generation);
      if (taken.outcome === "refused") return { kind: "refused", reason: taken.reason };
      if (taken.outcome === "foreign")
        return { kind: "elsewhere", installation: taken.lease?.installation ?? null };
      let expiresAtMs = Date.parse(taken.lease.expiresAt);
      if (taken.outcome === "held") {
        // This run took it earlier, and nobody here knows how long ago.
        const renewed = await renew(item, generation);
        if (renewed.kind === "lost") return { kind: "elsewhere", installation: null };
        expiresAtMs = renewed.expiresAtMs;
      }
      return { kind: "taken", expiresAtMs, continueFrom: taken.continueFrom };
    },
    async release(item, generation) {
      const issue = issueOf(item);
      if (await held(issue, generation)) await port.release(issue, "done", generation);
    },
    async push(item, generation, work) {
      const issue = issueOf(item);
      if (work.ref !== `refs/heads/factory/issue-${issue}` || !work.expectedHead)
        throw new Error("An issue claim can push only its own work branch.");
      if (!work.builderProviderType)
        throw new Error("Name the provider that built the commit of an issue.");
      const claim = await held(issue, generation);
      if (!claim) return "lost";
      let mayHaveLanded = false;
      try {
        await port.publishWork({
          issue,
          claimRevision: claim.revision,
          claimGeneration: generation,
          expectedHead: work.expectedHead,
          head: work.head,
          sourceGitDirectory: work.sourceGitDirectory,
          builderProviderType: work.builderProviderType,
          async authorize() {
            await work.authorize?.();
            // The port refuses a claim that has run out here, so then nothing is sent.
            mayHaveLanded = claim.record.expiresAt * 1000 > options.now().getTime();
          },
        });
        return "pushed";
      } catch (error) {
        // The claim may have run out or changed since, which says nothing about the push.
        if (mayHaveLanded)
          throw new Error("Could not confirm the push. Look at the branch before trying again.", {
            cause: error,
          });
        if ((await check(item, generation)).kind === "lost") return "lost";
        throw error;
      }
    },
  };
}
