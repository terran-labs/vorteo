import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
import { describe, expect, it } from "vitest";
import {
  filterReviews,
  nodesAddedToProfiles,
  planBulk,
  planFollowAddedNodes,
  planFix,
  reviewThread,
  reviewThreads,
  sharesNodesWithWorkers,
  withProfileRuleDrift,
  type CapabilityContext,
  type CapabilityThread,
} from "./model";

function thread(overrides: Partial<CapabilityThread> = {}): CapabilityThread {
  return {
    id: "t1",
    serverId: "host",
    title: "Thread",
    provider: "claude",
    model: "model-a",
    thinkingOptionId: "high",
    modeId: "default",
    profileId: "p1",
    profileName: "Profile",
    modifiedSinceLaunch: false,
    nodePolicy: { independent: false, shareWithWorkers: true },
    attachedNodeIds: ["n1"],
    hostExcluded: false,
    primaryNodeId: null,
    browserAccess: false,
    parentId: null,
    detached: false,
    withoutTools: false,
    running: false,
    ...overrides,
  };
}

function profile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: "p1",
    name: "Profile",
    provider: "claude",
    model: "model-a",
    thinkingOptionId: "high",
    permissionLevel: "ask-first",
    nodeAccess: { mode: "selected", nodeIds: ["n1"] },
    ...overrides,
  };
}

function context(
  threads: CapabilityThread[],
  overrides: Partial<CapabilityContext> = {},
): CapabilityContext {
  return {
    profiles: [profile()],
    registeredNodeIds: ["n1", "n2"],
    threads: new Map(threads.map((entry) => [entry.id, entry])),
    hostSharesByDefault: false,
    ...overrides,
  };
}

function fields(subject: CapabilityThread, ctx: CapabilityContext): string[] {
  return reviewThread(subject, ctx).differences.map((difference) => difference.field);
}

describe("sharesNodesWithWorkers", () => {
  it("follows the Host when the thread never chose, and keeps an explicit choice", () => {
    expect(sharesNodesWithWorkers(null, true)).toBe(true);
    expect(sharesNodesWithWorkers(undefined, false)).toBe(false);
    expect(sharesNodesWithWorkers({ shareWithWorkers: false }, true)).toBe(false);
    expect(sharesNodesWithWorkers({ shareWithWorkers: true }, false)).toBe(true);
  });
});

describe("reviewThread", () => {
  it("finds nothing on a thread that matches its profile", () => {
    const subject = thread();
    expect(reviewThread(subject, context([subject])).needsAttention).toBe(false);
  });

  it.each([
    ["nodes", {}, { nodeAccess: { mode: "selected" as const, nodeIds: ["n1", "n2"] } }],
    [
      "host",
      {},
      { nodeAccess: { mode: "selected" as const, nodeIds: ["n1"], includeMainHost: false } },
    ],
    [
      "primary",
      {},
      { nodeAccess: { mode: "selected" as const, nodeIds: ["n1"], primaryNodeId: "n1" } },
    ],
    ["sharing", { nodePolicy: null }, {}],
    ["browser", { browserAccess: false }, { featureValues: { chrome: true } }],
    ["model", { model: "model-b" }, {}],
    ["effort", { thinkingOptionId: "low" }, {}],
    ["permission", { modeId: "bypassPermissions" }, {}],
    ["profile", { profileId: "gone" }, {}],
  ])("reports a %s difference", (field, threadChange, profileChange) => {
    const subject = thread(threadChange);
    const ctx = context([subject], { profiles: [profile(profileChange)] });
    expect(fields(subject, ctx)).toContain(field);
  });

  it("never offers to change model, effort or permission from the review", () => {
    const subject = thread({ model: "model-b", modeId: "bypassPermissions" });
    const review = reviewThread(subject, context([subject]));
    expect(review.differences.every((difference) => !difference.fixable)).toBe(true);
    expect(planFix(review, "match-profile")).toBeNull();
  });

  it("expects a worker to hold what its sharing parent holds, bounded by that parent", () => {
    const parent = thread({ id: "parent", attachedNodeIds: ["n1"] });
    const worker = thread({
      id: "worker",
      parentId: "parent",
      attachedNodeIds: [],
      profileId: "p2",
    });
    const ctx = context([parent, worker], {
      profiles: [
        profile(),
        profile({ id: "p2", nodeAccess: { mode: "selected", nodeIds: ["n2"] } }),
      ],
    });
    const review = reviewThread(worker, ctx);
    expect(review.missingNodeIds).toEqual(["n1"]);
    expect(review.blockedNodeIds).toEqual(["n2"]);
  });

  it("leaves a Node the Host no longer has out of what a thread should hold", () => {
    const subject = thread();
    const ctx = context([subject], {
      profiles: [profile({ nodeAccess: { mode: "selected", nodeIds: ["n1", "retired"] } })],
    });
    const review = reviewThread(subject, ctx);
    expect(review.unregisteredNodeIds).toEqual(["retired"]);
    expect(review.missingNodeIds).toEqual([]);
  });
});

describe("fix plans", () => {
  const wide = profile({ nodeAccess: { mode: "selected", nodeIds: ["n2"] } });

  it("grants missing Nodes without removing any, and only removes when asked for one thread", () => {
    const subject = thread();
    const review = reviewThread(subject, context([subject], { profiles: [wide] }));
    expect(planFix(review, "grant-missing")?.nodes?.attachedNodeIds).toEqual(["n1", "n2"]);
    expect(planFix(review, "match-profile")?.nodes?.attachedNodeIds).toEqual(["n1", "n2"]);
    expect(
      planFix(review, "match-profile", { removeExtraNodes: true })?.nodes?.attachedNodeIds,
    ).toEqual(["n2"]);
  });

  it("stores no sharing choice on a thread that never chose while granting a Node", () => {
    const subject = thread({ nodePolicy: null });
    const review = reviewThread(subject, context([subject], { profiles: [wide] }));
    expect(planFix(review, "grant-missing")?.nodes?.nodePolicy).toBeUndefined();
    expect(planFix(review, "share")?.nodes?.nodePolicy).toEqual({
      independent: false,
      shareWithWorkers: true,
    });

    const sharing = context([subject], { profiles: [wide], hostSharesByDefault: true });
    const shared = reviewThread(subject, sharing);
    expect(planFix(shared, "grant-missing")?.nodes?.nodePolicy).toBeUndefined();
    expect(planFix(shared, "stop-sharing")?.nodes?.nodePolicy?.shareWithWorkers).toBe(false);
    // Older Hosts pass a new Node to workers only when a stored On is sent with it.
    const chose = thread();
    const stored = reviewThread(chose, context([chose], { profiles: [wide] }));
    expect(planFix(stored, "grant-missing")?.nodes?.nodePolicy?.shareWithWorkers).toBe(true);
  });

  it("changes browser access only where the Host keeps the thread on its profile", () => {
    const subject = thread();
    const ctx = context([subject], { profiles: [profile({ featureValues: { chrome: true } })] });
    const review = reviewThread(subject, ctx);
    expect(planFix(review, "match-profile")).toBeNull();
    expect(planFix(review, "match-profile", { canSetBrowserAccess: true })?.browserAccess).toBe(
      true,
    );
  });

  it("leaves self-managed threads out of a bulk action until they are included", () => {
    const own = thread({ nodePolicy: { independent: true, shareWithWorkers: true } });
    const reviews = reviewThreads(context([own], { profiles: [wide] }));
    expect(planBulk(reviews, "grant-missing", { includeSelfManaged: false })).toMatchObject({
      plans: [],
      skippedSelfManaged: 1,
    });
    expect(planBulk(reviews, "grant-missing", { includeSelfManaged: true }).plans).toHaveLength(1);
  });

  it("orders parents before workers and filters to threads lacking a Node", () => {
    const parent = thread({ id: "parent" });
    const worker = thread({ id: "worker", parentId: "parent" });
    const reviews = reviewThreads(context([worker, parent], { profiles: [wide] }));
    expect(reviews.map((review) => review.thread.id)).toEqual(["parent", "worker"]);
    expect(filterReviews(reviews, "all", "n2").map((review) => review.thread.id)).toEqual([
      "parent",
      "worker",
    ]);
    expect(filterReviews(reviews, "attention", "n1")).toEqual([]);
  });
});

describe("following a profile", () => {
  const drift = { workerLinks: true, instructions: false, skills: false, reserve: false };

  it("re-applies drifted worker links through Match profile and leaves settings alone", () => {
    const subject = thread();
    const review = withProfileRuleDrift(reviewThread(subject, context([subject])), {
      ...drift,
      settings: true,
    });
    expect(review.needsAttention).toBe(true);
    const plan = planFix(review, "match-profile");
    expect(plan?.profileRules).toEqual(drift);
    expect(plan?.nodes).toBeUndefined();
    expect(review.differences.find((entry) => entry.field === "settings")?.fixable).toBe(false);
  });

  it("grants only the Node a profile gained, and not one taken off the thread earlier", () => {
    const before = [profile({ nodeAccess: { mode: "selected", nodeIds: ["n1", "n3"] } })];
    const after = [profile({ nodeAccess: { mode: "selected", nodeIds: ["n1", "n2", "n3"] } })];
    const added = nodesAddedToProfiles(before, after);
    expect(added.get("p1")).toEqual(["n2"]);
    const subject = thread();
    const ctx = context([subject], { profiles: after, registeredNodeIds: ["n1", "n2", "n3"] });
    const plans = planFollowAddedNodes(reviewThreads(ctx), added);
    expect(plans.map((plan) => plan.nodes?.attachedNodeIds)).toEqual([["n1", "n2"]]);
    expect(planFollowAddedNodes(reviewThreads(ctx), nodesAddedToProfiles(after, after))).toEqual(
      [],
    );
  });

  it("tries each thread once for a Node its profile gained, and only when changes are allowed", async () => {
    const { createProfileFollower } = await import("./follow-profile");
    const before = [profile()];
    const after = [profile({ nodeAccess: { mode: "selected", nodeIds: ["n1", "n2"] } })];
    const subject = thread();
    const host = (profiles: AgentProfile[]) => ({
      serverId: "host",
      ready: true,
      abilities: {} as never,
      reviews: reviewThreads(context([subject], { profiles })),
      folders: {},
      nodeLabels: {},
      profiles,
    });
    const applied: string[] = [];
    const reports: unknown[] = [];
    const follow = createProfileFollower({
      apply: async (plan) => void applied.push(plan.threadId),
      report: (outcome) => void reports.push(outcome),
    });
    follow(host(before), true);
    follow(host(after), false);
    expect(applied).toEqual([]);
    follow(host(after), true);
    follow(host(after), true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(applied).toEqual(["t1"]);
    expect(reports).toEqual([{ granted: 1, failed: 0 }]);
  });
});
