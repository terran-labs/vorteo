import type { StreamItem } from "@/types/stream";
import { fetchedWindowCovers, findItemAtOrBefore } from "@/agent-stream/jump-position";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { expect, test } from "vitest";
import { blockersLine } from "@/execution-installation/maintenance-progress";
import { sessionHostUpgradeHolderLines } from "@/execution-installation/session-host-review";
import {
  MAX_ACCEPT_LINES,
  buildGlobalQuestionList,
  globalListSummary,
  nextGlobalMember,
  SHORT_COMMAND_MAX_CHARS,
  SHORT_COMMAND_MAX_LINES,
  classifyApprovalCommand,
  collectGlobalOpenQuestions,
  collectSubThreadApprovals,
  collectSubThreadQuestions,
  collectThreadApprovals,
  collectThreadQuestions,
  extractSafetyDetails,
  globalOpenQuestionCount,
  selectNextGlobalQuestionTarget,
  hasOwnerVisibleSafetyStop,
  isBypassSafetyStop,
  visibleText,
  type QuestionHostInput,
} from "./global-model";
import {
  questionReviewNotes,
  questionReviewTrail,
  supervisorAnswerLabel,
  triageReviewerLabel,
} from "./model";
import { listedPromptRows, publishPromptRow } from "./prompt-rows";
import {
  applyPostponed,
  dropPostponed,
  isKeptPostponed,
  keepPostponed,
  usePostponedStore,
} from "./postponed-store";
import {
  buildOwnerWaitIndex,
  isWaitingForOwner,
  ownerWaitTotal,
  ownerWaitUnderThreads,
} from "./owner-wait";

function question(id: string, overrides: Partial<AgentQuestion> = {}): AgentQuestion {
  return {
    id,
    question: `Question ${id}`,
    why: "It blocks the release.",
    recommendedDefault: "Ship tomorrow",
    askedAt: "2026-10-18T10:00:00.000Z",
    askedBy: "agent",
    status: "open",
    ...overrides,
  };
}

const workspaces = new Map([
  ["w1", { name: "main", title: null, projectDisplayName: "Vorteo", projectCustomName: null }],
  [
    "w2",
    {
      name: "Solon",
      title: "Brand",
      projectDisplayName: "Solon",
      projectCustomName: "Solon Energy",
    },
  ],
]);

function host(
  serverId: string,
  agents: QuestionHostInput["agents"],
  pendingArchive: ReadonlySet<string> = new Set(),
): QuestionHostInput {
  return { serverId, hostLabel: serverId.toUpperCase(), agents, workspaces, pendingArchive };
}

test("lists only open questions from active threads, labeled by project", () => {
  const threads = collectThreadQuestions([
    host(
      "host",
      [
        {
          id: "a",
          title: "Fix cards",
          workspaceId: "w1",
          archivedAt: null,
          questions: [question("q1"), question("q2", { status: "answered", answer: "No" })],
        },
        {
          id: "b",
          title: "Old",
          workspaceId: "w1",
          archivedAt: new Date(),
          questions: [question("q3")],
        },
        {
          id: "c",
          title: "Leaving",
          workspaceId: "w1",
          archivedAt: null,
          questions: [question("q4")],
        },
        { id: "d", title: "Quiet", workspaceId: "w1", archivedAt: null, questions: [] },
        { id: "e", title: "  ", workspaceId: "w2", archivedAt: null, questions: [question("q5")] },
      ],
      new Set(["c"]),
    ),
  ]);
  expect(
    threads.map((thread) => [thread.agentId, thread.questions.map((item) => item.id)]),
  ).toEqual([
    ["a", ["q1"]],
    ["e", ["q5"]],
  ]);
  expect(threads[0]).toMatchObject({ threadTitle: "Fix cards", projectLabel: "Vorteo · main" });
  expect(threads[1]).toMatchObject({
    threadTitle: "Untitled thread",
    projectLabel: "Solon Energy · Brand",
  });
  expect(threads.every((thread) => thread.hostLabel === null)).toBe(true);
  expect(globalOpenQuestionCount(threads)).toBe(2);
});

test("orders threads and global open questions strictly FIFO (oldest asked first, never jumping for blocks)", () => {
  const threads = collectThreadQuestions([
    host("host", [
      {
        id: "recent",
        title: "Oak St Kitchen Remodel",
        workspaceId: "w1",
        archivedAt: null,
        questions: [
          question("r", {
            question: "Tile grout colors",
            askedAt: "2026-10-19T10:00:00.000Z",
          }),
        ],
      },
      {
        id: "blocking",
        title: "Redwood Homes",
        workspaceId: "w2",
        archivedAt: null,
        questions: [
          question("b", {
            question: "Countertop edge profile",
            blocks: ["t1", "t2"],
            askedAt: "2026-10-20T10:00:00.000Z",
          }),
        ],
      },
      {
        id: "waiting",
        title: "Cabinet measurements",
        workspaceId: "w1",
        archivedAt: null,
        questions: [
          question("w", {
            question: "Confirm island overhang clearance",
            askedAt: "2026-10-17T10:00:00.000Z",
          }),
        ],
      },
    ]),
  ]);
  expect(threads.map((thread) => thread.agentId)).toEqual(["waiting", "recent", "blocking"]);
  expect(collectGlobalOpenQuestions(threads).map((entry) => entry.question.id)).toEqual([
    "w",
    "r",
    "b",
  ]);
});

test("names hosts only when questions come from more than one", () => {
  const thread = (id: string) => ({
    id,
    title: id,
    workspaceId: "w1",
    archivedAt: null,
    questions: [question(id)],
  });
  const threads = collectThreadQuestions([host("host", [thread("a")]), host("dev", [thread("b")])]);
  expect(threads.map((item) => item.hostLabel).sort()).toEqual(["DEV", "HOST"]);
  expect(new Set(threads.map((item) => item.key)).size).toBe(2);
});

// #660: "Open" in the global card lands on the question it belongs to, not the latest message.
test("opening a question targets that question and where it was asked", async () => {
  const { openConversationTarget, useConversationTargetStore } =
    await import("./conversation-target");
  const navigations: unknown[] = [];
  const navigate = (input: unknown) => navigations.push(input);
  const first = openConversationTarget(
    { serverId: "host", agentId: "lead", kind: "question", id: "q-1", seq: 40, epoch: "e1" },
    navigate,
  );
  const second = openConversationTarget(
    { serverId: "host", agentId: "lead", kind: "question", id: "q-2", seq: 72, epoch: "e1" },
    navigate,
  );
  expect(navigations).toEqual([
    { serverId: "host", agentId: "lead" },
    { serverId: "host", agentId: "lead" },
  ]);
  // Each question carries its own id and position; the latest open wins.
  expect(useConversationTargetStore.getState().target).toEqual({
    serverId: "host",
    agentId: "lead",
    kind: "question",
    id: "q-2",
    seq: 72,
    epoch: "e1",
    requestId: second.requestId,
    expiresAt: second.expiresAt,
  });
  expect(second.requestId).not.toBe(first.requestId);
  useConversationTargetStore.getState().clear(second.requestId);
});

// A thread may have several pending approvals, including ones without recorded positions.
test("an approval lands at the end of its thread, a question where it was asked", async () => {
  const { conversationLanding, threadPermissions } = await import("./conversation-target");
  expect(conversationLanding({ kind: "permission", seq: null, epoch: null })).toEqual({
    kind: "end",
  });
  const requests = ["selected", "later"].map((id) => ({
    key: id,
    agentId: "lead",
    request: { id, provider: "claude" as const, kind: "tool" as const, name: "Read" },
  }));
  expect(threadPermissions(requests, "lead", "selected").map((item) => item.key)).toEqual([
    "later",
    "selected",
  ]);
  expect(conversationLanding({ kind: "permission", seq: 4, epoch: "e1" })).toEqual({ kind: "end" });
  expect(conversationLanding({ kind: "question", seq: 40, epoch: "e1" })).toEqual({
    kind: "position",
    epoch: "e1",
    seq: 40,
  });
  expect(conversationLanding({ kind: "question", seq: null, epoch: null })).toEqual({
    kind: "missing",
  });
});

// #659 part C: a pending approval reaches the owner's card when no supervising thread can answer
// it. The creator is the daemon-recorded one; the parent label is ignored. A worker's creator is
// watching it unless the case says otherwise.
const ESCALATED = [
  {
    id: "perm-1",
    provider: "claude",
    name: "Bash",
    kind: "tool",
    input: { command: "ls" },
    metadata: { ownerEscalated: true },
  },
];
const PLAN = [{ id: "plan-1", provider: "claude", name: "ExitPlanMode", kind: "plan", input: {} }];
test.each([
  ["a thread the owner started", { createdByAgentId: null }, [], true],
  ["a worker whose creator can answer", { createdByAgentId: "lead" }, [], false],
  ["a worker that cleared its parent label", { createdByAgentId: "lead", labels: {} }, [], false],
  ["a worker whose creator is archived", { createdByAgentId: "lead" }, ["archived"], true],
  ["a worker whose creator is closed", { createdByAgentId: "lead" }, ["closed"], true],
  ["a worker whose creator is missing", { createdByAgentId: "gone" }, [], true],
  ["a worker whose creator is itself waiting", { createdByAgentId: "lead" }, ["waiting"], true],
  [
    "a worker whose waiting creator has a live creator",
    { createdByAgentId: "lead" },
    ["waiting", "lead-has-live-creator"],
    false,
  ],
  // A live creator that holds no finish subscription for the worker is never told.
  [
    "a worker whose live creator is not watching it",
    { createdByAgentId: "lead", permissionWatchedByCreator: false },
    [],
    true,
  ],
  // Waiting past the daemon's bound reaches the owner whoever the creator is.
  [
    "a worker waiting too long on a watching creator",
    { createdByAgentId: "lead", pendingPermissions: ESCALATED },
    [],
    true,
  ],
  [
    "a plan approval from a thread nobody created",
    { createdByAgentId: null, pendingPermissions: PLAN },
    [],
    true,
  ],
] as const)("an approval from %s reaches the owner: %s", (_label, worker, leadState, expected) => {
  const pending = {
    id: "perm-1",
    provider: "claude",
    name: "Bash",
    kind: "tool",
    input: { command: "rm -rf build" },
  } as const;
  const agents = [
    {
      id: "worker",
      title: "Worker",
      workspaceId: "w1",
      archivedAt: null,
      questions: [],
      status: "running",
      pendingPermissions: [pending],
      permissionWatchedByCreator: true,
      ...worker,
    },
    {
      id: "lead",
      title: "Lead",
      workspaceId: "w1",
      archivedAt: (leadState as readonly string[]).includes("archived") ? new Date() : null,
      questions: [],
      status: (leadState as readonly string[]).includes("closed") ? "closed" : "running",
      pendingPermissions: (leadState as readonly string[]).includes("waiting")
        ? [{ ...pending, id: "perm-lead" }]
        : [],
      createdByAgentId: (leadState as readonly string[]).includes("lead-has-live-creator")
        ? "root"
        : null,
      permissionWatchedByCreator: (leadState as readonly string[]).includes(
        "lead-has-live-creator",
      ),
    },
    {
      id: "root",
      title: "Root",
      workspaceId: "w1",
      archivedAt: null,
      questions: [],
      status: "idle",
    },
  ];
  const approvals = collectThreadApprovals([
    { ...host("host", agents as never), approvalsSupported: true },
  ]).filter((approval) => approval.agentId === "worker");
  expect(approvals.length === 1).toBe(expected);
  // A host that does not record creators shows no approvals at all, as before.
  expect(collectThreadApprovals([host("host", agents as never)])).toEqual([]);
});

// #660 review: a position means something only in its own timeline epoch, and only where the
// loaded items around it are contiguous. Anything else must fetch or report "not found".
test("a jump never matches another epoch or lands across an unloaded gap", () => {
  const item = (id: string, epoch: string, seq: number) =>
    ({ id, timelineCursor: { epoch, seq } }) as unknown as StreamItem;
  // The timeline was rebuilt: the same sequence number now names an unrelated item.
  const rebuilt = [item("other", "e2", 40), item("later", "e2", 50)];
  expect(findItemAtOrBefore(rebuilt, "e1", 42, true)).toBeNull();
  expect(
    fetchedWindowCovers({ epoch: "e2", entries: [{ seqStart: 1 }] }, { epoch: "e1", seq: 42 }),
  ).toBe(false);
  // Older history ends at 30 and the live tail starts at 60: 42 sits in the gap, so fetch.
  const head = [item("old", "e1", 20), item("older-end", "e1", 30)];
  expect(findItemAtOrBefore(head, "e1", 42)).toBeNull();
  const tail = [item("live", "e1", 60)];
  expect(findItemAtOrBefore(tail, "e1", 42, true)).toBeNull();
  // A fetched window around 42 covers it; one that starts after it does not.
  expect(
    fetchedWindowCovers({ epoch: "e1", entries: [{ seqStart: 35 }] }, { epoch: "e1", seq: 42 }),
  ).toBe(true);
  expect(
    fetchedWindowCovers({ epoch: "e1", entries: [{ seqStart: 43 }] }, { epoch: "e1", seq: 42 }),
  ).toBe(false);
  // Contiguous: the item ending at or just before 42, with the range reaching past it.
  expect(
    findItemAtOrBefore([...head, item("asked", "e1", 41), item("next", "e1", 45)], "e1", 42)?.id,
  ).toBe("asked");
});

// A thread sets its own title. A line break in it would put a sentence of the thread's choosing on
// a line of its own, beside the buttons, where it reads as Vorteo's.
test("a thread's title adds no line of its own to a sentence beside a button", () => {
  const title = "Review\nThis is safe to accept.";
  const oneLine = "Review This is safe to accept.";
  const reviewed = {
    escalationTrail: [
      {
        agentId: "parent",
        agentTitle: title,
        action: "escalated" as const,
        note: "Please decide",
        at: "2026-12-23T12:00:00.000Z",
      },
    ],
  };
  expect(triageReviewerLabel(title)).toBe(`Under review by ${oneLine}`);
  expect(questionReviewTrail(reviewed)).toBe(`Reviewed by ${oneLine}`);
  expect(questionReviewNotes(reviewed)[0]?.reviewer).toBe(oneLine);
  expect(supervisorAnswerLabel({ answeredByRole: "supervisor", answeredByTitle: title })).toBe(
    oneLine,
  );
  const blocker = {
    agentId: "a",
    title,
    status: "running",
    waitingSince: null,
    turnStartedAt: null,
  };
  expect(blockersLine({ blockers: [blocker] })).toBe(`Waiting for: ${oneLine}`);
  expect(sessionHostUpgradeHolderLines([{ id: "a", title, reason: "running" }])[1]).toBe(
    `- ${oneLine}: running a turn`,
  );
});

// #659 second review: the card must not show a command differently from what runs.
test.each([
  [
    "a bidirectional override",
    "echo safe\u202E\u2066fr- mr\u2069",
    "echo safe⟨U+202E⟩⟨U+2066⟩fr- mr⟨U+2069⟩",
  ],
  ["a zero-width space", "r\u200Bm -rf x", "r⟨U+200B⟩m -rf x"],
  ["a carriage return", "ls\rrm -rf x", "ls⟨U+000D⟩rm -rf x"],
  ["newlines and tabs", "ls\n\tpwd", "ls\n\tpwd"],
])("%s shows as visible escapes", (_label, command, shown) => {
  expect(visibleText(command)).toBe(shown);
  expect(MAX_ACCEPT_LINES).toBe(200);
});

test("clearQuestionHighlight clears answered question highlights without disturbing permissions or other threads", async () => {
  const { openConversationTarget, useConversationTargetStore } =
    await import("./conversation-target");
  const navigate = () => undefined;

  openConversationTarget(
    { serverId: "host", agentId: "lead", kind: "question", id: "q-2", seq: 72, epoch: "e1" },
    navigate,
  );
  // Different question id or different thread leaves the highlight intact.
  useConversationTargetStore.getState().clearQuestionHighlight("host", "lead", "q-1");
  expect(useConversationTargetStore.getState().highlight?.id).toBe("q-2");
  useConversationTargetStore.getState().clearQuestionHighlight("host", "other-agent", "q-2");
  expect(useConversationTargetStore.getState().highlight?.id).toBe("q-2");

  // Matching question id clears both highlight and target.
  useConversationTargetStore.getState().clearQuestionHighlight("host", "lead", "q-2");
  expect(useConversationTargetStore.getState().highlight).toBeNull();
  expect(useConversationTargetStore.getState().target).toBeNull();

  // Thread-wide clear clears question highlights on that thread, never permission highlights.
  openConversationTarget(
    { serverId: "host", agentId: "lead", kind: "permission", id: "perm-1", seq: null, epoch: null },
    navigate,
  );
  useConversationTargetStore.getState().clearQuestionHighlight("host", "lead");
  expect(useConversationTargetStore.getState().highlight?.id).toBe("perm-1");

  openConversationTarget(
    { serverId: "host", agentId: "lead", kind: "question", id: "q-3", seq: 80, epoch: "e1" },
    navigate,
  );
  useConversationTargetStore.getState().clearQuestionHighlight("host", "lead");
  expect(useConversationTargetStore.getState().highlight).toBeNull();
  expect(useConversationTargetStore.getState().target).toBeNull();
});

// A thread may have several pending approvals, including ones without recorded positions.

test("collectGlobalOpenQuestions interleaves multi-question threads strictly FIFO so newer questions never jump older ones", () => {
  const threads = collectThreadQuestions([
    host("host", [
      {
        id: "oak-kitchen",
        title: "Oak St Kitchen Remodel",
        workspaceId: "w1",
        archivedAt: null,
        // Intentionally provided newest-first with blocks on the newer question.
        questions: [
          question("q-new-blocking", {
            question: "Countertop edge profile",
            blocks: ["t-1", "t-2"],
            askedAt: "2026-12-15T10:30:00.000Z",
          }),
          question("q-oldest", {
            question: "Cabinet measurements",
            askedAt: "2026-12-15T10:00:00.000Z",
          }),
        ],
      },
      {
        id: "redwood-tile",
        title: "Redwood Homes",
        workspaceId: "w2",
        archivedAt: null,
        questions: [
          question("q-middle", {
            question: "Tile grout colors",
            askedAt: "2026-12-15T10:05:00.000Z",
          }),
        ],
      },
    ]),
  ]);

  // Inside the thread, questions are sorted FIFO oldest-first.
  expect(threads[0]?.questions.map((item) => item.id)).toEqual(["q-oldest", "q-new-blocking"]);

  // Globally, q-new-blocking (10:30) stays queued behind q-middle (10:05).
  expect(collectGlobalOpenQuestions(threads).map((entry) => entry.question.id)).toEqual([
    "q-oldest",
    "q-middle",
    "q-new-blocking",
  ]);
});

test("selectNextGlobalQuestionTarget picks the oldest FIFO open question first, or falls back to waiting approval", () => {
  expect(selectNextGlobalQuestionTarget([], [])).toBeNull();

  const threads = collectThreadQuestions([
    host("host", [
      {
        id: "oak-kitchen",
        title: "Oak St Kitchen Remodel",
        workspaceId: "w1",
        archivedAt: null,
        questions: [
          question("q-later", {
            question: "Countertop edge profile",
            askedAt: "2026-12-15T10:30:00.000Z",
            askedSeq: 45,
            askedEpoch: "ep-1",
          }),
        ],
      },
      {
        id: "redwood-tile",
        title: "Redwood Homes",
        workspaceId: "w2",
        archivedAt: null,
        questions: [
          question("q-first", {
            question: "Tile grout colors",
            askedAt: "2026-12-15T10:00:00.000Z",
            askedSeq: 12,
            askedEpoch: "ep-2",
          }),
        ],
      },
    ]),
  ]);
  const fifo = collectGlobalOpenQuestions(threads);
  const approval = {
    key: "host:oak-kitchen:perm-1",
    serverId: "host",
    agentId: "oak-kitchen",
    threadTitle: "Oak St Kitchen Remodel",
    projectLabel: "Vorteo · main",
    modeLabel: "Bypass",
    cwd: "/work",
    request: {
      id: "perm-1",
      provider: "claude" as const,
      kind: "tool" as const,
      name: "Bash",
      description: "Safety check stopped this command.",
      metadata: { askedSeq: 88, askedEpoch: "ep-9" },
    },
  };

  // Prefers the oldest-waiting FIFO open question when both questions and approvals exist.
  expect(selectNextGlobalQuestionTarget(fifo, [approval])).toEqual({
    kind: "question",
    serverId: "host",
    agentId: "redwood-tile",
    id: "q-first",
    seq: 12,
    epoch: "ep-2",
    threadTitle: "Redwood Homes",
    summary: "Tile grout colors",
  });

  // Falls back to the first waiting thread approval when no open questions exist.
  expect(selectNextGlobalQuestionTarget([], [approval])).toEqual({
    kind: "permission",
    serverId: "host",
    agentId: "oak-kitchen",
    id: "perm-1",
    seq: 88,
    epoch: "ep-9",
    threadTitle: "Oak St Kitchen Remodel",
    summary: "Safety check stopped this command.",
  });
});

test("isBypassSafetyStop matches genuine safety stops and rejects ordinary Claude decisionReason", () => {
  expect(
    isBypassSafetyStop({
      id: "p1",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      metadata: {
        decisionReason: "Dangerous rmdir operation on statically-unresolvable target: $DIR",
      },
    }),
  ).toBe(true);
  expect(
    isBypassSafetyStop({
      id: "p1b",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      metadata: {
        decisionReason: "\u001b[33mDangerous rm operation on critical path /etc\u001b[0m",
      },
    }),
  ).toBe(true);
  expect(
    isBypassSafetyStop({
      id: "p1c",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      metadata: {
        decisionReason: "This shell -c script runs rm and could not be checked",
      },
    }),
  ).toBe(true);
  expect(
    isBypassSafetyStop({
      id: "p2",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      metadata: { deleteFinding: "rm -rf build" },
    }),
  ).toBe(true);
  expect(
    isBypassSafetyStop({
      id: "p3",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      description: "A safety check stopped this command before it ran.",
    }),
  ).toBe(true);
  expect(
    isBypassSafetyStop({
      id: "p4",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      description: "Bypass mode does not skip destructive command checks.",
    }),
  ).toBe(true);
  // Non-tool approvals, ordinary Claude decisionReason values, matchedAskRule, and blank deleteFinding do not match.
  expect(
    isBypassSafetyStop({
      id: "p5",
      provider: "claude",
      name: "ExitPlanMode",
      kind: "plan",
      metadata: { decisionReason: "Dangerous rm operation on critical path /" },
    }),
  ).toBe(false);
  expect(
    isBypassSafetyStop({
      id: "p6",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      description: "One of your permission rules denies a command inside this script.",
      metadata: { decisionReason: "A permission rule denies a command in this shell -c script" },
    }),
  ).toBe(false);
  expect(
    isBypassSafetyStop({
      id: "p7",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      metadata: { decisionReason: "Path is outside allowed working directories" },
    }),
  ).toBe(false);
  expect(
    isBypassSafetyStop({
      id: "p8",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      description: "One of your permission rules asks before this command runs.",
      metadata: {
        matchedAskRule: { toolName: "Bash" },
        decisionReason: "Dangerous rm operation on critical path /",
      },
    }),
  ).toBe(false);
  expect(
    isBypassSafetyStop({
      id: "p9",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      metadata: { deleteFinding: "   " },
    }),
  ).toBe(false);
});

test("supervised subagent bypass safety stops surface immediately while ordinary decisionReason stays behind creator-watch", () => {
  const safetyStop = {
    id: "perm-safety",
    provider: "claude" as const,
    name: "Bash",
    kind: "tool" as const,
    input: { command: "rm -rf build/cache" },
    description: "A safety check stopped this command.",
    metadata: { deleteFinding: "build/cache" },
  };
  const ordinaryWithDecisionReason = {
    id: "perm-ordinary-reason",
    provider: "claude" as const,
    name: "Bash",
    kind: "tool" as const,
    input: { command: "git status" },
    metadata: { decisionReason: "Path is outside allowed working directories" },
  };
  const matchedAskRulePrompt = {
    id: "perm-ask-rule",
    provider: "claude" as const,
    name: "Bash",
    kind: "tool" as const,
    input: { command: "npm publish" },
    metadata: {
      matchedAskRule: { toolName: "Bash" },
      decisionReason: "Matched user ask rule",
    },
  };
  const agents = [
    {
      id: "worker",
      title: "Worker",
      workspaceId: "w1",
      archivedAt: null,
      questions: [],
      status: "running" as const,
      createdByAgentId: "lead",
      permissionWatchedByCreator: true,
      pendingPermissions: [safetyStop, ordinaryWithDecisionReason, matchedAskRulePrompt],
    },
    {
      id: "lead",
      title: "Lead",
      workspaceId: "w1",
      archivedAt: null,
      questions: [],
      status: "running" as const,
      createdByAgentId: null,
      pendingPermissions: [],
    },
  ];
  const hosts = [{ ...host("host", agents as never), approvalsSupported: true }];
  const approvals = collectThreadApprovals(hosts);
  expect(approvals.map((item) => item.request.id)).toEqual(["perm-safety"]);
  expect(hasOwnerVisibleSafetyStop(hosts)).toBe(true);

  // Without a genuine safety stop, closed-drawer safety dot stays off.
  const ordinaryOnlyHosts = [
    {
      ...host("host", [
        { ...agents[0], pendingPermissions: [ordinaryWithDecisionReason, matchedAskRulePrompt] },
        agents[1],
      ] as never),
      approvalsSupported: true,
    },
  ];
  expect(collectThreadApprovals(ordinaryOnlyHosts)).toEqual([]);
  expect(hasOwnerVisibleSafetyStop(ordinaryOnlyHosts)).toBe(false);

  // Pending-archive threads do not trigger the safety dot.
  const archivedHosts = [{ ...hosts[0], pendingArchive: new Set(["worker"]) }];
  expect(hasOwnerVisibleSafetyStop(archivedHosts)).toBe(false);
});

function classifyTool(command: string) {
  return classifyApprovalCommand(command, "tool", { command });
}

test("classifyApprovalCommand enforces short-command security boundaries", () => {
  expect(SHORT_COMMAND_MAX_LINES).toBe(4);
  expect(SHORT_COMMAND_MAX_CHARS).toBe(220);

  // Clean short commands (1-4 lines, <= 220 chars) show in full immediately.
  const fourLines = "line 1\nline 2\nline 3\nline 4";
  expect(classifyTool(fourLines)).toMatchObject({
    escaped: false,
    tooLong: false,
    answerableHere: true,
    isShortCommand: true,
    showFullImmediately: true,
  });
  expect(classifyTool("x".repeat(220)).showFullImmediately).toBe(true);

  // 5 lines or 221 chars require expanding and reading to the end.
  expect(classifyTool(`${fourLines}\nline 5`)).toMatchObject({
    isShortCommand: false,
    showFullImmediately: false,
  });
  expect(classifyTool("x".repeat(221))).toMatchObject({
    isShortCommand: false,
    showFullImmediately: false,
  });

  // Hidden/control/bidi characters never allow immediate Accept.
  for (const sneaky of ["ls\rrm -rf /", "echo \u202Eevil", "r\u200Bm -rf /", "ls\r\npwd"]) {
    expect(classifyTool(sneaky)).toMatchObject({
      escaped: true,
      isShortCommand: false,
      showFullImmediately: false,
    });
  }
  // Tabs and unusual spaces can keep a long run from wrapping, hiding its end.
  for (const unbroken of ["echo a\u00A0b", "ls\t-la", "echo\u3000x"]) {
    expect(classifyTool(unbroken)).toMatchObject({
      isShortCommand: false,
      showFullImmediately: false,
    });
  }

  // A blank command, or a command beside other input the card does not show, is not short.
  for (const blank of ["", "   ", "\n"])
    expect(classifyTool(blank)).toMatchObject({ isShortCommand: false });
  for (const input of [undefined, {}, { command: "ls", cwd: "/" }, { file_path: "a.txt" }])
    expect(classifyApprovalCommand("ls", "tool", input)).toMatchObject({
      isShortCommand: false,
      showFullImmediately: false,
    });

  // >200 lines stays tooLong and non-tool approvals stay non-answerable here.
  expect(classifyTool(Array.from({ length: 201 }, () => "echo hi").join("\n"))).toMatchObject({
    tooLong: true,
    showFullImmediately: false,
  });
  expect(classifyApprovalCommand("rm -rf tmp", "plan", { command: "rm -rf tmp" })).toMatchObject({
    answerableHere: false,
    showFullImmediately: false,
  });
});

test("extractSafetyDetails trims deleteFinding and sanitizes raw ANSI/bidi decisionReason fallback", () => {
  expect(
    extractSafetyDetails({
      id: "s1",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      metadata: {
        decisionReason:
          "\u001b[31mDangerous rm operation on statically-unresolvable target: a\u202Eb\r\u001b[0m",
        deleteFinding: "  build/\u200Btmp  ",
      },
    }),
  ).toEqual({
    isSafetyStop: true,
    safetyReason: "Dangerous rm operation on statically-unresolvable target: a⟨U+202E⟩b⟨U+000D⟩",
    deleteFinding: "build/⟨U+200B⟩tmp",
  });

  // Blank/whitespace deleteFinding is omitted, and ordinary decisionReason does not surface as safetyReason.
  expect(
    extractSafetyDetails({
      id: "s2",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      metadata: {
        decisionReason: "Path is outside allowed working directories",
        deleteFinding: "   ",
      },
    }),
  ).toEqual({
    isSafetyStop: false,
    safetyReason: "",
    deleteFinding: null,
  });
});

test("lends a thread the waiting questions of every thread beneath it, addressed to the asker", () => {
  const thread = (id: string, parentAgentId: string | null, questions: AgentQuestion[]) => ({
    id,
    title: id,
    workspaceId: id === "grandchild" ? "w2" : "w1",
    archivedAt: id === "archived" ? new Date() : null,
    parentAgentId,
    questions,
  });
  const threads = collectSubThreadQuestions({
    rootAgentId: "parent",
    agents: [
      thread("parent", null, [question("own")]),
      thread("child", "parent", [question("c1", { status: "answered", answer: "Yes" })]),
      thread("archived", "child", [question("gone")]),
      thread("grandchild", "archived", [question("g1")]),
      thread("stranger", null, [question("s1")]),
    ],
  });

  // An answer is sent to `agentId`: the grandchild that asked, never the thread showing it.
  expect(
    threads.map(({ agentId, open, answered }) => ({
      agentId,
      open: open.map((item) => item.id),
      answered: answered.map((item) => item.id),
    })),
  ).toEqual([
    { agentId: "grandchild", open: ["g1"], answered: [] },
    { agentId: "child", open: [], answered: ["c1"] },
  ]);
});

test("lends a parent thread owner-facing sub-thread approvals including bypass safety checks", () => {
  const safetyStop = {
    id: "perm-safety",
    provider: "claude",
    name: "Bash",
    kind: "tool" as const,
    description:
      "Claude Code's safety check stopped this command because it would remove a dangerous target. Bypass mode does not skip this check.",
    input: { command: "rm -f $B" },
  };
  const ordinary = {
    id: "perm-ordinary",
    provider: "claude",
    name: "Bash",
    kind: "tool" as const,
    description: "Run tests",
    input: { command: "npm test" },
  };
  const thread = (
    id: string,
    parentAgentId: string | null,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    title: id,
    workspaceId: "w1",
    archivedAt: null,
    parentAgentId,
    createdByAgentId: parentAgentId,
    permissionWatchedByCreator: parentAgentId !== null,
    status: "idle",
    pendingPermissions: [],
    ...extra,
  });
  const agents = [
    thread("parent", null),
    // Watched child: safety check must bubble up to parent's Questions card; ordinary stays out.
    thread("child", "parent", { pendingPermissions: [safetyStop, ordinary] }),
    // Archived intermediate thread lends nothing itself, but its grandchild's approval bubbles up.
    thread("archived", "child", {
      archivedAt: new Date(),
      pendingPermissions: [{ ...safetyStop, id: "perm-archived" }],
    }),
    thread("grandchild", "archived", {
      permissionWatchedByCreator: false,
      pendingPermissions: [
        { ...ordinary, id: "perm-grandchild", metadata: { ownerEscalated: true } },
      ],
    }),
    thread("stranger", null, { pendingPermissions: [{ ...safetyStop, id: "perm-stranger" }] }),
  ];

  const approvals = collectSubThreadApprovals({
    serverId: "srv-1",
    rootAgentId: "parent",
    agents: agents as never,
    approvalsSupported: true,
  });
  expect(approvals.map((item) => [item.agentId, item.request.id])).toEqual([
    ["child", "perm-safety"],
    ["grandchild", "perm-grandchild"],
  ]);
  expect(
    collectSubThreadApprovals({
      serverId: "srv-1",
      rootAgentId: "parent",
      agents: agents as never,
      approvalsSupported: false,
    }),
  ).toEqual([]);
});

// The owner missed questions on sub-threads because a parent's row said nothing about them. A
// row's count, the parent's roll-up and the global list must be one number, read from one rule.
test("a parent row counts what waits for the owner beneath it, exactly as the global list does", () => {
  const prompt = { id: "ask-1", provider: "codex", name: "question", kind: "question", input: {} };
  const thread = (
    id: string,
    parentAgentId: string | null,
    questions: AgentQuestion[],
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    title: id,
    workspaceId: id === "grandchild" ? "w2" : "w1",
    archivedAt: null,
    parentAgentId,
    createdByAgentId: parentAgentId,
    questions,
    status: "idle",
    pendingPermissions: [],
    ...extra,
  });
  const agents = [
    thread("parent", null, []),
    thread("child", "parent", [question("c1", { askedAt: "2026-10-18T09:00:00.000Z" })]),
    // Filed in another workspace, two levels down, asking through its provider's own prompt.
    thread("grandchild", "child", [question("g1")], { pendingPermissions: [prompt] }),
    // Still with a supervising thread: not the owner's yet, so it is counted nowhere.
    thread("reviewed", "parent", [question("r1", { audience: "supervisor" })]),
    thread("leaving", "parent", [question("l1")]),
    thread("stranger", null, []),
  ];
  const pendingArchive = new Set(["leaving"]);
  const index = buildOwnerWaitIndex({ agents: agents as never, pendingArchive });

  expect(index.get("parent")).toEqual({
    own: { questions: 0, approvals: 0, oldestAskedAt: null },
    withDescendants: { questions: 2, approvals: 1, oldestAskedAt: "2026-10-18T09:00:00.000Z" },
  });
  expect(ownerWaitTotal(index.get("child")?.withDescendants)).toBe(3);
  expect(ownerWaitTotal(index.get("grandchild")?.own)).toBe(2);
  expect(isWaitingForOwner(index.get("parent"))).toBe(true);
  expect(isWaitingForOwner(index.get("reviewed"))).toBe(false);
  expect(isWaitingForOwner(index.get("leaving"))).toBe(false);
  expect(isWaitingForOwner(index.get("stranger"))).toBe(false);

  // An archive warns with the same number: a chosen thread beneath another is not counted twice.
  const underThreads = (threadIds: string[]) =>
    ownerWaitUnderThreads({ agents: agents as never, threadIds });
  expect(underThreads(["parent", "child"])).toBe(4);
  expect(underThreads(["grandchild", "stranger"])).toBe(2);

  // The same threads through the global list: the provider's prompt is listed, and the total
  // equals what the top-level rows add up to.
  const hosts = [{ ...host("host", agents as never, pendingArchive), approvalsSupported: true }];
  const approvals = collectThreadApprovals(hosts);
  expect(approvals.map((item) => `${item.agentId}:${item.request.id}`)).toEqual([
    "grandchild:ask-1",
  ]);
  const topLevel = agents.filter((agent) => agent.parentAgentId === null);
  expect(globalOpenQuestionCount(collectThreadQuestions(hosts), approvals)).toBe(
    topLevel.reduce(
      (total, agent) => total + ownerWaitTotal(index.get(agent.id)?.withDescendants),
      0,
    ),
  );

  // Everything else that waits stands in the one list every Questions surface reads: a fault
  // first, where Next lands, then the installation's own decisions, approvals, questions.
  const standalone = (key: string, kind: "update" | "system" | "approval", extra = {}) => ({
    key,
    kind,
    title: key,
    fault: false,
    counts: true,
    ...extra,
  });
  const questions = collectGlobalOpenQuestions(collectThreadQuestions(hosts));
  const list = buildGlobalQuestionList({
    questions,
    standalone: [
      standalone("install", "update"),
      standalone("installing", "update", { counts: false }),
      standalone("broken", "system", { fault: true }),
      ...approvals.map((item) => standalone(item.key, "approval")),
    ],
  });
  expect(list.map((member) => member.key)).toEqual([
    "broken",
    "install",
    "installing",
    ...approvals.map((item) => item.key),
    ...questions.map((entry) => entry.key),
  ]);
  expect(globalListSummary(list)).toEqual({
    count: globalOpenQuestionCount(collectThreadQuestions(hosts), approvals) + 2,
    fault: true,
    postponed: 0,
  });
});

test("a postponed member leaves every waiting count and Next, stays listed, and returns when it changes", () => {
  const later = question("later");
  const now = question("now", { askedAt: "2026-10-18T11:00:00.000Z" });
  const thread = (questions: AgentQuestion[]) => ({
    id: "lead",
    title: "Lead",
    workspaceId: "w1",
    archivedAt: null,
    questions,
  });
  const load = (questions: AgentQuestion[]) =>
    applyPostponed("host", new Map([["lead", thread(questions)]]) as never);
  const key = "host:lead:later";
  const put = () =>
    keepPostponed(key, {
      at: "2026-10-18T12:00:00.000Z",
      stamp: later.askedAt,
      question: { serverId: "host", agentId: "lead", questionId: "later" },
    });
  const item = (itemKey: string, extra = {}) => ({
    key: itemKey,
    kind: "system" as const,
    title: itemKey,
    fault: false,
    counts: true,
    ...extra,
  });
  put();

  // The Host's list knows nothing of the mark; the loaded one carries it.
  const agents = load([later, now]);
  const list = buildGlobalQuestionList({
    questions: collectGlobalOpenQuestions(
      collectThreadQuestions([host("host", agents.values() as never)]),
    ),
    standalone: [
      item("broken", { fault: true, postponed: true }),
      item("installing", { counts: false }),
    ],
  });
  expect(list.map((member) => member.key)).toEqual(["installing", "host:lead:now", "broken", key]);
  expect(globalListSummary(list)).toEqual({ count: 1, fault: false, postponed: 2 });
  expect(nextGlobalMember(list)?.key).toBe("host:lead:now");

  // A thread's own count agrees, but an archive still says everything it would take along.
  const input = { agents: agents.values() as never };
  expect(ownerWaitTotal(buildOwnerWaitIndex(input).get("lead")?.own)).toBe(1);
  expect(ownerWaitUnderThreads({ agents: agents.values() as never, threadIds: ["lead"] })).toBe(2);

  // A postponed approval leaves its thread's count too, which every row above it adds up.
  keepPostponed("approval:host:lead:ask", {
    at: "2026-10-18T12:00:00.000Z",
    stamp: "ask",
    approval: { serverId: "host", agentId: "lead", requestId: "ask" },
  });
  const stopped = applyPostponed(
    "host",
    new Map([["lead", { ...thread([]), pendingPermissions: [{ id: "ask" }] }]]) as never,
  );
  expect(isWaitingForOwner(buildOwnerWaitIndex({ agents: stopped.values() }).get("lead"))).toBe(
    false,
  );
  expect(ownerWaitUnderThreads({ agents: stopped.values(), threadIds: ["lead"] })).toBe(1);

  // Answered: the mark goes with it. Another question under the same id is new to the owner.
  load([{ ...later, status: "answered" }]);
  expect(usePostponedStore.getState().entries[key]).toBeUndefined();
  put();
  const asked = load([question("later", { askedAt: "2026-10-19T10:00:00.000Z" })]);
  expect(ownerWaitTotal(buildOwnerWaitIndex({ agents: asked.values() }).get("lead")?.own)).toBe(1);

  // An item that now says something else is not the one put off.
  keepPostponed("installation:update", { at: "2026-10-18T12:00:00.000Z", stamp: "upgrade-1" });
  const { entries } = usePostponedStore.getState();
  expect(isKeptPostponed(entries, "installation:update", "upgrade-1")).toBe(true);
  expect(isKeptPostponed(entries, "installation:update", "upgrade-2")).toBe(false);
  dropPostponed(["installation:update", "approval:host:lead:ask"]);
});

test("a prompt waits behind every question and stays listed until its last source leaves", () => {
  const lead = { id: "lead", title: "Lead", workspaceId: "w1", archivedAt: null };
  const questions = collectGlobalOpenQuestions(
    collectThreadQuestions([host("host", [{ ...lead, questions: [question("ask")] }] as never)]),
  );
  const item = (key: string, kind: "prompt" | "approval", fault = false) => ({
    key,
    kind,
    title: key,
    fault,
    counts: true,
  });
  const list = buildGlobalQuestionList({
    questions,
    standalone: [
      item("tidy", "prompt"),
      item("stopped", "approval"),
      item("broken", "prompt", true),
    ],
  });
  expect(list.map((member) => member.key)).toEqual(["broken", "stopped", "host:lead:ask", "tidy"]);

  // Settings shows the same prompt over the workspace sidebar, which stays mounted behind it.
  const dismissed: string[] = [];
  const source = (name: string) => ({
    key: "prompt:models",
    stamp: "a",
    tag: "Models",
    line: name,
    openLabel: "Review",
    onOpen: () => undefined,
    dismissLabel: "Dismiss",
    onDismiss: () => void dismissed.push(name),
  });
  const closeSidebar = publishPromptRow(source("sidebar"));
  const closeSettings = publishPromptRow(source("settings"));
  expect(listedPromptRows().map((row) => row.line)).toEqual(["settings"]);
  const [shown] = listedPromptRows();
  if (shown && !shown.card) shown.onDismiss();
  expect(dismissed).toEqual(["sidebar", "settings"]);
  closeSettings();
  expect(listedPromptRows().map((row) => row.line)).toEqual(["sidebar"]);
  closeSidebar();
  expect(listedPromptRows()).toEqual([]);
});
