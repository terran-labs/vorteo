import { describe, expect, it } from "vitest";
import { resumeIssueChoice } from "../issue-judgment.js";
import {
  approvesPlan,
  asksForNewPlan,
  at,
  builds,
  checks,
  go,
  issue,
  plans,
  SENSITIVE,
  TEST,
  waitsInMergeQueue,
  type Event,
} from "../practice/test-utils/made-up-issue.js";
import type { PullFileChange } from "../types.js";
import {
  checksBeforeReview,
  checksComplete,
  existingTestsChanged,
  sensitiveFilesTouched,
} from "./at-commit.js";
import { clearToBuild } from "./clear-to-build.js";
import { CutOff } from "./cut-off.js";
import { mergeThroughGate, type HandOver } from "./merge.js";
import type { ActionAnswer, FactoryActionPorts } from "./ports.js";
import { HEAD, liveIssue, MERGE, NEXT } from "./test-utils/live-issue.js";

type Live = ReturnType<typeof liveIssue>;
type World = Live["world"];

const OTHER = 8;
const PLANNED = ["src/login.ts"];

const reviewable: Event = ({ facts }) => {
  facts.pulls[0].reviewEligible = true;
};
const labelled =
  (label: string): Event =>
  ({ facts }) => {
    facts.issues[0].labels.push(label);
  };
const untrusted: Event = ({ facts }) => {
  facts.issues[0].trust = { trusted: false, reason: "Someone else changed the text." };
};
const heldElsewhere: Event = ({ facts }) => {
  facts.leases[0].installation = "other/project";
};
const closed: Event = ({ facts }) => {
  facts.issues = [];
};
const asksTheOwner: Event = ({ ledger }) => {
  ledger.issueHolds = { [issue]: { kind: "block", reason: "Unclear", escalationId: "ask" } };
  ledger.escalations.push({
    id: "ask",
    kind: "escalation",
    question: "Go on?",
    why: "Unclear",
    options: [resumeIssueChoice],
    recommended: resumeIssueChoice,
    blocksIssues: [issue],
    eventIds: [],
    openedAt: at,
    answeredAt: null,
    answer: null,
  });
};
const unclaimed: Event = ({ facts }) => {
  facts.leases = [];
};
/** The issue had its go for the plan before this one. */
const hadItsGo: Event = ({ facts, ledger }) => {
  ledger.leases[issue] = facts.leases[0];
  facts.issues[0].go = null;
};
/** GitHub's facts, and not this Host's record, name another build of the files. */
const overlapsOnGitHub: Event = ({ facts }) => {
  const other = { ...facts.issues[0], number: OTHER, go: { at, files: PLANNED } };
  facts.issues.push(other);
};
/** Another issue has its go here and changes the files. */
const anotherBuilds =
  (files: string[], released = false): Event =>
  ({ facts, ledger }) => {
    const lease = { ...facts.leases[0], issue: OTHER, branch: `factory/issue-${OTHER}`, released };
    ledger.leases[OTHER] = lease;
    const plan = { revision: "other", files, heavy: false, postedAt: at };
    ledger.runtimeGo = { ...ledger.runtimeGo, [OTHER]: { plan, at } };
  };
const changes =
  (...list: [status: string | null, path: string, previousPath?: string][]): Event =>
  ({ facts }) => {
    const all = list.map(
      ([status, path, previousPath = null]): PullFileChange => ({ path, previousPath, status }),
    );
    facts.pulls[0].changes = all;
  };

/** The step lets every change be made. */
const handOver: HandOver = (change) => change();

/** A short word for an answer, so a table can be read. */
function short(answer: ActionAnswer): string {
  return answer.kind === "done" ? answer.outcome : answer.kind;
}

describe("clear to build", () => {
  const plan = plans("plan-1");
  const sensitivePlan = plans("plan-1", [SENSITIVE]);

  it.each<[name: string, events: Event[], answer: string, handedOn?: string[]]>([
    ["a plan nothing stands against", [plan], "clear"],
    ["a sensitive plan that was approved", [sensitivePlan, approvesPlan], "clear", [SENSITIVE]],
    ["another build of other files", [plan, anotherBuilds(["src/menu.ts"])], "clear"],
    ["another build that was given back", [plan, anotherBuilds(PLANNED, true)], "clear"],
    ["a plan that already has its go", [plan, go, anotherBuilds(PLANNED)], "clear"],
    ["a go for an earlier plan", [plan, go, plans("plan-2"), hadItsGo], "clear"],
    ["another build of the same file", [plan, anotherBuilds(PLANNED)], "waiting"],
    ["another build seen on GitHub", [plan, overlapsOnGitHub], "waiting"],
    ["a question to the owner", [plan, asksTheOwner], "waiting"],
    ["an issue that is blocked", [plan, labelled("factory:blocked")], "waiting"],
    ["a text nobody trusts", [plan, untrusted], "waiting"],
    ["an issue held by another Host", [plan, heldElsewhere], "failed"],
    ["an issue nobody holds", [plan, unclaimed], "failed"],
    ["a closed issue", [plan, closed], "failed"],
    ["a pull request that is there already", [plan, builds(HEAD)], "failed"],
  ])("answers %s", async (_name, events, answer, handedOn = PLANNED) => {
    const { ports } = liveIssue(...events);
    expect(short(await clearToBuild(ports, { issue, handedOn }))).toBe(answer);
  });

  it("clears nothing once the issue is merged", async () => {
    const { ports, world } = liveIssue(plan);
    const pr = { number: 9, headSha: HEAD, checks: "passing" as const };
    world.merged = [{ issue, pr, mergeSha: MERGE }];
    expect(short(await clearToBuild(ports, { issue, handedOn: PLANNED }))).toBe("failed");
  });

  it.each<[why: string, events: Event[], handedOn: string[], files: string[]]>([
    ["no plan", [plan, asksForNewPlan], PLANNED, []],
    ["another plan", [plan], ["src/menu.ts"], PLANNED],
    [
      "protected files",
      [plans("plan-1", ["src/login.ts", "scripts/release.sh", ".github/workflows/ci.yml"])],
      [".github/workflows/ci.yml", "scripts/release.sh", "src/login.ts"],
      ["scripts/release.sh", ".github/workflows/ci.yml"],
    ],
    ["needs judgment", [sensitivePlan], [SENSITIVE], [SENSITIVE]],
    ["needs judgment", [plan, labelled("factory:needs-plan-review")], PLANNED, PLANNED],
    // The approval was for the plan before this one.
    [
      "needs judgment",
      [
        sensitivePlan,
        approvesPlan,
        ({ facts: { issues } }) => {
          issues[0].plan = { ...issues[0].plan!, revision: "plan-2" };
        },
      ],
      [SENSITIVE],
      [SENSITIVE],
    ],
  ])("asks for a new plan: %s", async (why, events, handedOn, files) => {
    const { ports } = liveIssue(...events);
    expect(await clearToBuild(ports, { issue, handedOn })).toMatchObject({
      outcome: "plan again",
      values: { plan_again_because: why, plan_again_files: files },
    });
  });
});

describe("the steps about one commit", () => {
  type AtCommitAction = typeof checksBeforeReview;
  const built = [plans("plan-1"), go, builds(HEAD)];
  const green = [...built, checks("passing")];

  it.each<[name: string, act: AtCommitAction, events: Event[], answer: string]>([
    ["passed", checksBeforeReview, green, "passed"],
    ["allowed to be read meanwhile", checksBeforeReview, [...built, reviewable], "passed"],
    ["at work", checksBeforeReview, built, "waiting"],
    ["failing", checksBeforeReview, [...built, reviewable, checks("failing")], "failed"],
    ["all passed", checksComplete, green, "passed"],
    ["only good for a review", checksComplete, [...built, reviewable], "waiting"],
    ["failing after the review", checksComplete, [...built, checks("failing")], "failed"],
  ])("reads checks that are %s", async (_name, act, events, answer) => {
    const { ports } = liveIssue(...events);
    expect(short(await act(ports, { issue, head: HEAD }))).toBe(answer);
  });

  it.each<[name: string, change: (world: World) => void]>([
    ["the owner's commands", (world) => (world.completeChecks = null)],
    ["the heavy checks", (world) => (world.heavyChecksReady = false)],
  ])("does not call the checks complete before %s passed", async (_name, change) => {
    const { ports, world } = liveIssue(...green);
    change(world);
    expect(short(await checksComplete(ports, { issue, head: HEAD }))).toBe("waiting");
    expect(short(await checksBeforeReview(ports, { issue, head: HEAD }))).toBe("passed");
  });

  it("names the sensitive files, with the earlier names of renamed ones", async () => {
    const files = ["src/login.ts", SENSITIVE, "secrets/old.ts", SENSITIVE];
    const some = liveIssue(...built, builds(HEAD, files));
    expect(await sensitiveFilesTouched(some.ports, { issue, head: HEAD })).toMatchObject({
      outcome: "some",
      commit: HEAD,
      values: { sensitive_files: [SENSITIVE, "secrets/old.ts"] },
    });
    const none = liveIssue(...built);
    expect(await sensitiveFilesTouched(none.ports, { issue, head: HEAD })).toMatchObject({
      outcome: "none",
      values: { sensitive_files: [] },
    });
  });

  it.each<[name: string, change: Event, files: string[]]>([
    ["edited", changes(["modified", TEST]), [TEST]],
    ["removed", changes(["removed", TEST]), [TEST]],
    ["renamed", changes(["renamed", "src/a.ts", TEST]), [TEST]],
    ["changed in a way GitHub does not name", changes([null, TEST]), [TEST]],
    ["new", changes(["added", TEST]), []],
    ["not touched", changes(["modified", "src/login.ts"]), []],
  ])("tells an existing test that is %s", async (_name, change, files) => {
    const { ports } = liveIssue(...built, change);
    expect(await existingTestsChanged(ports, { issue, head: HEAD })).toMatchObject({
      outcome: files.length ? "changed" : "unchanged",
      commit: HEAD,
      values: { changed_tests: files },
    });
  });

  const every: [string, AtCommitAction][] = [
    ["checks before the review", checksBeforeReview],
    ["complete checks", checksComplete],
    ["sensitive files", sensitiveFilesTouched],
    ["existing tests", existingTestsChanged],
    ["merge", (ports, about) => mergeThroughGate(ports, { ...about, handOver })],
  ];
  it.each(every)("says nothing about another commit: %s", async (_name, act) => {
    const { ports, world } = liveIssue(...built, builds(NEXT), checks("passing"));
    const about = { issue, head: HEAD };
    expect(short(await act(ports, about))).toBe("out of date");
    world.happens(({ facts }) => (facts.pulls = []));
    expect(short(await act(ports, about))).toBe("failed");
  });

  it.each(every)("waits while Factory itself would not go on: %s", async (_name, act) => {
    const about = { issue, head: HEAD };
    const inQueue = liveIssue(...green, waitsInMergeQueue);
    const inReview = act === checksBeforeReview;
    expect(short(await act(inQueue.ports, about))).toBe(inReview ? "passed" : "waiting");
    for (const stands of [asksTheOwner, labelled("factory:blocked"), untrusted]) {
      const { ports, world } = liveIssue(...green, stands);
      expect(short(await act(ports, about))).toBe("waiting");
      expect(world.submitted).toEqual([]);
    }
    const { ports, world } = liveIssue(...green);
    world.mayAct = false;
    expect(short(await act(ports, about))).toBe("waiting");
    expect(world.submitted).toEqual([]);
  });

  it("does not guess when the policy cannot be read", async () => {
    const { ports } = liveIssue(...green);
    const readPolicy = () => Promise.reject(new Error("no such file"));
    const blind: FactoryActionPorts = { ...ports, readPolicy };
    await expect(sensitiveFilesTouched(blind, { issue, head: HEAD })).rejects.toThrow("no such");
  });
});

describe("merge", () => {
  const ready = [plans("plan-1"), go, builds(HEAD), checks("passing")];
  const merge = ({ ports }: Live) => mergeThroughGate(ports, { issue, head: HEAD, handOver });

  it("merges what the gate approves, once, and writes it down", async () => {
    const live = liveIssue(...ready);
    const merged = { kind: "done", outcome: "merged", commit: MERGE };
    expect(await merge(live)).toMatchObject(merged);
    // Made again after a restart: the merge is there, and only the gate may confirm it.
    expect(await merge(live)).toMatchObject(merged);
    expect(live.world.submitted).toEqual([HEAD]);
    expect(live.world.recorded).toEqual(Array(2).fill(`#${issue} ${HEAD} ${MERGE}`));
  });

  const other = { sha: NEXT };
  it.each<[name: string, change: (world: World, live: Live) => void]>([
    [
      "the text is not trusted",
      (w) => (w.evidence.trust = { trusted: false, reason: "It was changed." }),
    ],
    ["the issue is blocked", (w) => (w.evidence.blocked = true)],
    ["the claim is gone", (w) => (w.evidence.lease = null)],
    [
      "owner-only files are touched",
      (w) => (w.evidence.ownerOnly = { checkedHeadSha: HEAD, touched: ["AGENTS.md"] }),
    ],
    [
      "owner-only files were checked on another commit",
      (w) => (w.evidence.ownerOnly = { checkedHeadSha: NEXT, touched: [] }),
    ],
    ["the checks are of another commit", (w) => (w.evidence.checksHeadSha = NEXT)],
    ["a review thread is open", (w) => (w.evidence.trustedThreadsOpen = 1)],
    ["GitHub cannot merge it", (w) => (w.evidence.mergeable = false)],
    ["nobody reviewed it", (w) => (w.evidence.verdict = null)],
    ["the Reviewer is unknown", (w) => (w.evidence.reviewer = null)],
    ["nobody accepted it", (w) => (w.evidence.acceptance = null)],
    ["the Foreman's session is unknown", (w) => (w.evidence.acceptanceSession = null)],
    ["this Host does not hold the merge lane", (w) => (w.epoch = null)],
    ["the merge lane is lost on the way", (w) => (w.fenced = false)],
    [
      "the approval cannot be written down",
      (_w, { gateDeps }) =>
        (gateDeps.recordIntent = async () => ({ done: false, reason: "Another approval stands." })),
    ],
  ])("fails, and merges nothing, when %s", async (_name, change) => {
    const live = liveIssue(...ready);
    change(live.world, live);
    expect(await merge(live)).toMatchObject({ kind: "failed" });
    expect(live.world.submitted).toEqual([]);
    expect(live.world.recorded).toEqual([]);
  });

  it.each<[name: string, change: (open: NonNullable<ReturnType<typeof approvals>>) => object]>([
    ["the review found faults", ({ verdict }) => ({ verdict: { ...verdict, approved: false } })],
    ["the review is of another commit", ({ verdict }) => ({ verdict: { ...verdict, ...other } })],
    [
      "the acceptance is of another commit",
      ({ acceptance }) => ({ acceptance: { ...acceptance, ...other } }),
    ],
    [
      "the work was sent back",
      ({ acceptance }) => ({ acceptance: { ...acceptance, outcome: "sent-back" } }),
    ],
    ["the Builder reviewed it", ({ reviewer }) => ({ lead: { ...reviewer, role: "lead" } })],
  ])("fails, and merges nothing, when %s", async (_name, change) => {
    const live = liveIssue(...ready);
    Object.assign(live.world.evidence, change(approvals(await live.gateDeps.read(issue))));
    expect(await merge(live)).toMatchObject({ kind: "failed" });
    expect(live.world.submitted).toEqual([]);
  });

  it("fails when the approval changes between the gate's yes and the merge", async () => {
    const live = liveIssue(...ready);
    const { mergeGate } = live.ports;
    live.ports.mergeGate = {
      ...mergeGate,
      async evaluate(number) {
        const decision = await mergeGate.evaluate(number);
        const { acceptance } = approvals(await live.gateDeps.read(issue));
        live.world.evidence.acceptance = { ...acceptance, at: "2026-12-25T00:00:00.000Z" };
        return decision;
      },
    };
    expect(await merge(live)).toMatchObject({ kind: "failed" });
    expect(live.world.submitted).toEqual([]);
  });

  it("is out of date when the commit moves while the gate decides", async () => {
    const live = liveIssue(...ready);
    const { mergeGate } = live.ports;
    live.ports.mergeGate = {
      ...mergeGate,
      evaluate(number) {
        live.world.happens(builds(NEXT), checks("passing"));
        return mergeGate.evaluate(number);
      },
    };
    expect(short(await merge(live))).toBe("out of date");
    expect(live.world.submitted).toEqual([]);
  });

  it("fails when GitHub refuses, and waits while GitHub is not done with it", async () => {
    const refused = liveIssue(...ready);
    refused.gateDeps.submit = async () => ({ kind: "refused", reason: "The base has moved." });
    expect(await merge(refused)).toEqual({ kind: "failed", reason: "The base has moved." });

    const queued = liveIssue(...ready);
    const { submit } = queued.gateDeps;
    queued.gateDeps.submit = async () => {
      queued.world.happens(waitsInMergeQueue);
      return { kind: "queued" };
    };
    expect(short(await merge(queued))).toBe("waiting");
    expect(queued.world.recorded).toEqual([]);
    // The queue has merged it since.
    await submit({ issue, number: 9, headSha: HEAD });
    expect(short(await merge(queued))).toBe("merged");

    const undecided = liveIssue(...ready, ({ facts }) => (facts.pulls[0].mergeable = null));
    expect(short(await merge(undecided))).toBe("waiting");
    expect(undecided.world.submitted).toEqual([]);
  });

  it("takes up no merge the gate cannot confirm", async () => {
    const pr = { number: 9, headSha: HEAD, checks: "passing" as const };
    const byHand = liveIssue(...ready);
    byHand.world.merged = [{ issue, pr, mergeSha: MERGE }];
    expect(short(await merge(byHand))).toBe("failed");
    expect(byHand.world.recorded).toEqual([]);

    // The gate merged a commit that is not the one the step is about.
    const live = liveIssue(...ready);
    await merge(live);
    const about = { issue, head: NEXT, handOver };
    expect(short(await mergeThroughGate(live.ports, about))).toBe("failed");
    // The merge lane is elsewhere for the moment.
    live.world.epoch = null;
    expect(short(await merge(live))).toBe("waiting");
  });

  it("waits when GitHub merged and the gate could not finish", async () => {
    const live = liveIssue(...ready);
    const { complete } = live.gateDeps;
    live.gateDeps.complete = async () => ({ done: false, reason: "The issue is still open." });
    expect(short(await merge(live))).toBe("waiting");
    expect(live.world.recorded).toEqual([]);
    live.gateDeps.complete = complete;
    expect(short(await merge(live))).toBe("merged");
    expect(live.world.submitted).toEqual([HEAD]);
  });

  it("is made, and taken up, only where the step hands it over", async () => {
    const live = liveIssue(...ready);
    const tooLate = () => Promise.reject(new CutOff("out of time"));
    const about = { issue, head: HEAD, handOver: tooLate };
    await expect(mergeThroughGate(live.ports, about)).rejects.toThrow(CutOff);
    expect(live.world.submitted).toEqual([]);
    // GitHub has it. The gate completes such a merge, which is a change as well.
    await merge(live);
    live.world.recorded = [];
    await expect(mergeThroughGate(live.ports, about)).rejects.toThrow(CutOff);
    expect(live.world.recorded).toEqual([]);
  });
});

function approvals(read: Awaited<ReturnType<Live["gateDeps"]["read"]>>) {
  if (read.kind !== "open" || !read.verdict || !read.acceptance || !read.reviewer) {
    throw new Error("The made-up issue has its approvals.");
  }
  const { verdict, acceptance, reviewer } = read;
  return { verdict, acceptance, reviewer };
}
