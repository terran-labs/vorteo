import { expect, test, vi } from "vitest";
import { z } from "zod";
import {
  QuestionMutationSchema,
  questionFingerprint,
  type AgentQuestion,
} from "@getpaseo/protocol/agent-questions";
import {
  answerJournalEntryId,
  answerJournalText,
  answerMessage,
  answerQuestion,
  dueDefaultNotice,
  reopenUndeliveredAnswer,
  escalateQuestion,
  markAnswerDelivered,
  markOwnerReminded,
  markDefaultNotice,
  mutateQuestions,
  ownerReminderDue,
  pendingQuestionBlockReason,
  QUESTION_GUIDANCE,
  QuestionError,
  questionHasOptionMedia,
  resolveQuestionBySupervisor,
  setQuestionPostponed,
  snapshotQuestions,
  snapshotTriageQuestions,
} from "./model.js";
import {
  DEFAULT_QUESTION_ESCALATION_TIMEOUT_MS,
  DEFAULT_QUESTION_ESCALATION_TOTAL_CAP_MS,
  formatSupervisorQuestionPrompt,
  isEligibleQuestionSupervisor,
  isQuestionReviewMessageId,
  questionEscalationDeadline,
  questionReviewMessageId,
} from "./escalation.js";
import { AGENT_LAUNCH_GUIDANCE } from "../system-prompt.js";
import type { StoredAgentRecord } from "../agent-storage.js";
import { remindWaitingQuestions } from "./reminder.js";
import { createQuestionTools } from "./tools.js";

test("every owner question uses the card when question tools are available", () => {
  expect(QUESTION_GUIDANCE).toMatch(/use update_questions for every question/i);
  const fallback = /ask in conversation only when question tools are unavailable/gi;
  expect(QUESTION_GUIDANCE).toMatch(fallback);
  expect(AGENT_LAUNCH_GUIDANCE).toContain(QUESTION_GUIDANCE);
  expect(AGENT_LAUNCH_GUIDANCE.match(fallback)).toHaveLength(1);
  const tools = createQuestionTools({ readQuestions: vi.fn(), mutateQuestions: vi.fn() });
  expect(tools.find((tool) => tool.name === "update_questions")?.description).toMatch(
    /every question.*including non-blocking questions/i,
  );
});

const id = "11111111-1111-4111-8111-111111111111";
const context = { askedBy: "agent", now: "2026-10-18T10:00:00.000Z", taskIds: new Set(["api"]) };
const ask = {
  operation: "ask" as const,
  id,
  question: "Ship the beta tonight?",
  why: "Release notes wait for this decision.",
  recommendedDefault: "Ship tomorrow morning",
  blocks: ["api"],
};

function asked(): AgentQuestion[] {
  return mutateQuestions([], ask, context);
}

test("ask requires a recommended default and agents have no answer operation", () => {
  const { recommendedDefault: _omitted, ...withoutDefault } = ask;
  expect(QuestionMutationSchema.safeParse(withoutDefault).success).toBe(false);
  expect(QuestionMutationSchema.safeParse({ ...ask, recommendedDefault: " " }).success).toBe(false);
  expect(QuestionMutationSchema.safeParse({ operation: "answer", id, answer: "Yes" }).success).toBe(
    false,
  );
  expect(QuestionMutationSchema.safeParse({ ...ask, status: "answered" }).success).toBe(false);
});

test("ask records an open question and retries are idempotent", () => {
  const questions = asked();
  expect(questions).toEqual([
    {
      id,
      question: ask.question,
      why: ask.why,
      recommendedDefault: ask.recommendedDefault,
      blocks: ["api"],
      askedAt: context.now,
      askedBy: "agent",
      status: "open",
    },
  ]);
  expect(mutateQuestions(questions, ask, { ...context, now: "2026-10-18T11:00:00.000Z" })).toBe(
    questions,
  );
  expect(() => mutateQuestions(questions, { ...ask, question: "Different?" }, context)).toThrow(
    QuestionError,
  );
});

// #660: the owner's client opens the conversation where a question was asked.
test("a new question records the thread's timeline position when one is known", () => {
  const [question] = mutateQuestions([], ask, { ...context, askedSeq: 42, askedEpoch: "e1" });
  expect(question).toMatchObject({ askedSeq: 42, askedEpoch: "e1" });
  expect(asked()[0]).not.toHaveProperty("askedSeq");
});

test("blocked tasks must exist in the thread checklist", () => {
  expect(() => mutateQuestions([], { ...ask, blocks: ["missing"] }, context)).toThrow(
    "Checklist task missing does not exist",
  );
});

test("agents update and withdraw open questions but cannot reopen answered ones", () => {
  const updated = mutateQuestions(
    asked(),
    { operation: "update", id, recommendedDefault: "Ship at noon" },
    context,
  );
  expect(updated[0]).toMatchObject({ recommendedDefault: "Ship at noon", question: ask.question });
  const withdrawn = mutateQuestions(updated, { operation: "withdraw", id }, context);
  expect(withdrawn[0]?.status).toBe("withdrawn");
  expect(mutateQuestions(withdrawn, { operation: "withdraw", id }, context)).toBe(withdrawn);
  expect(() =>
    mutateQuestions(withdrawn, { operation: "update", id, why: "Changed" }, context),
  ).toThrow("Only open questions can be updated");
  expect(() =>
    answerQuestion(withdrawn, { questionId: id, answer: "Yes", answeredBy: "owner", now: "x" }),
  ).toThrow("withdrew");
  // A daemon-built question (a lead launch confirmation) can be withdrawn but never reworded.
  const daemonAsked: AgentQuestion[] = [{ ...asked()[0]!, askedBy: "daemon:lead-launch" }];
  expect(() =>
    mutateQuestions(daemonAsked, { operation: "update", id, why: "Changed" }, context),
  ).toThrow("cannot be revised");
  expect(mutateQuestions(daemonAsked, { operation: "withdraw", id }, context)[0]?.status).toBe(
    "withdrawn",
  );
});

test("owner answers once; the same answer is idempotent and a different one conflicts", () => {
  const input = {
    questionId: id,
    answer: "Ship tomorrow morning",
    answeredBy: "owner",
    now: "2026-10-18T12:00:00.000Z",
  };
  const first = answerQuestion(asked(), input);
  expect(first.answered).toMatchObject({
    status: "answered",
    answer: input.answer,
    answeredAt: input.now,
    answeredBy: "owner",
  });
  expect(answerQuestion(first.questions, { ...input, now: "later" }).questions).toBe(
    first.questions,
  );
  expect(() => answerQuestion(first.questions, { ...input, answer: "Ship now" })).toThrow(
    "already answered",
  );
  expect(() => mutateQuestions(first.questions, { operation: "withdraw", id }, context)).toThrow(
    "already answered",
  );
});

test("the owner postpones an open question, and closing it ends the postponement", () => {
  const at = "2026-10-18T11:00:00.000Z";
  const postpone = { questionId: id, postponed: true, now: at };
  const postponed = setQuestionPostponed(asked(), postpone).questions;
  expect(postponed[0]).toMatchObject({ status: "open", postponedAt: at });
  expect(snapshotQuestions(postponed)).toHaveLength(1);
  // It still waits for the owner, so its thread stays unarchived.
  expect(pendingQuestionBlockReason(postponed)).toBe("open_question");
  // A retry keeps the first time, and an agent's own changes keep the owner's choice.
  expect(setQuestionPostponed(postponed, { ...postpone, now: "later" }).questions).toBe(postponed);
  const revised = mutateQuestions(postponed, { operation: "update", id, why: "New" }, context);
  expect(revised[0]).toMatchObject({ why: "New", postponedAt: at });
  expect(mutateQuestions(postponed, { ...ask, audience: "owner" }, context)).toBe(postponed);
  const returned = setQuestionPostponed(postponed, { ...postpone, postponed: false }).question;
  expect(returned).toEqual({ ...asked()[0], broughtBackAt: at });

  // Its default never goes ahead while it is put off, nor the moment it comes back.
  const timed = [{ ...postponed[0]!, defaultAppliesAfter: "2026-10-18T10:30:00.000Z" }];
  expect(dueDefaultNotice(timed[0]!, Date.parse(at))).toBeNull();
  const back = setQuestionPostponed(timed, { ...postpone, postponed: false }).question;
  expect(dueDefaultNotice(back, Date.parse(at) + 14 * 60_000)).toBeNull();
  expect(dueDefaultNotice(back, Date.parse(at) + 15 * 60_000)).not.toBeNull();

  const answer = { questionId: id, answer: "Yes", answeredBy: "owner", now: at };
  const answered = answerQuestion(postponed, answer).questions;
  const withdrawn = mutateQuestions(postponed, { operation: "withdraw", id }, context);
  const reviewed: AgentQuestion[] = [
    { ...postponed[0]!, audience: "supervisor", reviewerAgentId: "lead" },
  ];
  const resolved = resolveQuestionBySupervisor(reviewed, {
    questionId: id,
    supervisorAgentId: "lead",
    answer: "Yes",
    now: at,
  }).questions;
  for (const closed of [answered, withdrawn, resolved]) {
    expect(closed[0]).not.toHaveProperty("postponedAt");
    expect(() => setQuestionPostponed(closed, postpone)).toThrow("Only open questions");
  }
  expect(() => setQuestionPostponed(reviewed, postpone)).toThrow("still reviewing");
});

test("answer journal entry IDs are stable valid UUIDs", () => {
  const entryId = answerJournalEntryId(id);
  expect(z.string().uuid().safeParse(entryId).success).toBe(true);
  expect(answerJournalEntryId(id)).toBe(entryId);
  expect(answerJournalEntryId("22222222-2222-4222-8222-222222222222")).not.toBe(entryId);
});

test("the default needs at least fifteen minutes and an update can clear it", () => {
  const soon = "2026-10-18T10:10:00.000Z";
  const later = "2026-10-18T10:15:00.000Z";
  expect(() => mutateQuestions([], { ...ask, defaultAppliesAfter: soon }, context)).toThrow(
    "at least 15 minutes",
  );
  const questions = mutateQuestions([], { ...ask, defaultAppliesAfter: later }, context);
  expect(questions[0]?.defaultAppliesAfter).toBe(later);
  expect(() =>
    mutateQuestions(questions, { operation: "update", id, defaultAppliesAfter: soon }, context),
  ).toThrow("at least 15 minutes");
  const cleared = mutateQuestions(
    questions,
    { operation: "update", id, defaultAppliesAfter: null },
    context,
  );
  expect(cleared[0]).not.toHaveProperty("defaultAppliesAfter");
  // Only a new default time earns the thread another message; new wording does not.
  const due = dueDefaultNotice(questions[0]!, Date.parse(later))!;
  const told = markDefaultNotice(questions, due, "defaultNoticeDeliveredAt", later);
  const afterDefault = { ...context, now: later };
  const update = (change: { why: string } | { defaultAppliesAfter: string }) =>
    mutateQuestions(told, { operation: "update", id, ...change }, afterDefault)[0]!;
  const muchLater = "2026-10-18T11:00:00.000Z";
  expect(dueDefaultNotice(update({ why: "Clearer." }), Date.parse(muchLater))).toBeNull();
  const moved = update({ defaultAppliesAfter: muchLater });
  expect(dueDefaultNotice(moved, Date.parse(later))).toBeNull();
  expect(dueDefaultNotice(moved, Date.parse(muchLater))).not.toBeNull();
  // A question that reached the owner late still leaves the owner the shortest window.
  const promotedLate = { ...questions[0]!, escalatedToOwnerAt: later };
  expect(dueDefaultNotice(promotedLate, Date.parse(later))).toBeNull();
  // So does one that reopens, after its default passed, because its queued answer was deleted.
  const answered = { ...questions[0]!, status: "answered" as const, answeredAt: soon };
  const [reopened] = reopenUndeliveredAnswer([answered], id, soon, later)!;
  expect(reopened).toMatchObject({ status: "open", reopenedAt: soon });
  expect(dueDefaultNotice(reopened!, Date.parse(later))).toBeNull();
  expect(dueDefaultNotice(reopened!, Date.parse(later) + 15 * 60_000)).not.toBeNull();
  expect(
    QuestionMutationSchema.safeParse({ operation: "update", id, defaultAppliesAfter: null })
      .success,
  ).toBe(true);
});

test("agent tools cannot read a queued answer before delivery", async () => {
  const saved = answerQuestion(asked(), {
    questionId: id,
    answeredBy: "owner",
    answer: "Private decision",
    now: context.now,
  }).answered;
  let questions: AgentQuestion[] = [
    { ...saved, answerNote: "Private note", answerOptionIds: ["yes"], answerSource: "option" },
  ];
  const tools = createQuestionTools(
    { readQuestions: async () => questions, mutateQuestions: async () => questions },
    "agent",
  );
  for (const tool of tools) {
    const input = tool.name === "get_questions" ? {} : { mutation: ask };
    const result = await tool.handler(input);
    expect(result.structuredContent).toEqual({
      questions: [expect.objectContaining({ status: "answered" })],
    });
    expect(JSON.stringify(result)).not.toMatch(/Private|answerOptionIds|answerSource/);
  }
  expect(questions[0]?.answer).toBe("Private decision");
  questions = markAnswerDelivered(questions, id, context.now);
  expect(
    (await tools.find((tool) => tool.name === "get_questions")!.handler({})).structuredContent,
  ).toEqual({ questions });
});

test("delivered answers are marked once and old closed questions are pruned, never undelivered ones", () => {
  let questions: AgentQuestion[] = [];
  for (let index = 0; index < 23; index++) {
    const questionId = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    questions = mutateQuestions(questions, { ...ask, id: questionId }, context);
    questions = answerQuestion(questions, {
      questionId,
      answer: "Yes",
      answeredBy: "mobile:app",
      now: `2026-10-18T11:${String(index).padStart(2, "0")}:00.000Z`,
    }).questions;
  }
  const undelivered = questions[0]!.id;
  for (const question of questions.slice(1))
    questions = markAnswerDelivered(questions, question.id, "2026-10-18T12:00:00.000Z");
  expect(questions).toHaveLength(21);
  expect(questions[0]?.id).toBe(undelivered);
  const kept = questions.map((item) => item.id);
  expect(kept).not.toContain("00000000-0000-4000-8000-000000000001");
  expect(kept).not.toContain("00000000-0000-4000-8000-000000000002");
  const delivered = markAnswerDelivered(questions, undelivered, "2026-10-18T12:01:00.000Z");
  expect(delivered).toHaveLength(20);
  expect(markAnswerDelivered(delivered, delivered[0]!.id, "later")).toBe(delivered);
});

test("snapshots omit withdrawn questions", () => {
  const withdrawn = mutateQuestions(asked(), { operation: "withdraw", id }, context);
  expect(snapshotQuestions(withdrawn)).toEqual([]);
  expect(snapshotQuestions(asked())).toHaveLength(1);
  expect(snapshotQuestions(undefined)).toBeUndefined();
});

test("typed questions need a valid recommendation and answers must fit their options", () => {
  const confirm = { ...ask, input: { kind: "confirm" as const }, recommendedOptionIds: ["yes"] };
  expect(() =>
    mutateQuestions([], { ...confirm, recommendedOptionIds: undefined }, context),
  ).toThrow(QuestionError);
  expect(() =>
    mutateQuestions([], { ...confirm, recommendedOptionIds: ["maybe"] }, context),
  ).toThrow(QuestionError);
  const questions = mutateQuestions([], confirm, context);
  const owner = { questionId: id, answeredBy: "browser:1", now: context.now };
  expect(() =>
    answerQuestion(questions, {
      ...owner,
      answer: "Maybe",
      optionIds: ["maybe"],
      source: "option",
    }),
  ).toThrow(QuestionError);
  // Older apps answer typed questions with text only; that must keep working.
  expect(
    answerQuestion(questions, { ...owner, answer: "Ship tomorrow morning" }).answered.answer,
  ).toBe("Ship tomorrow morning");
  const { answered } = answerQuestion(questions, {
    ...owner,
    answer: "No. Note: wait for QA",
    optionIds: ["no"],
    note: "wait for QA",
    source: "option",
  });
  expect(answered).toMatchObject({ answerOptionIds: ["no"], answerNote: "wait for QA" });
  const closed = mutateQuestions(
    [],
    { ...confirm, input: { kind: "confirm" as const, allowOther: false } },
    context,
  );
  expect(() => answerQuestion(closed, { ...owner, answer: "Neither", source: "other" })).toThrow(
    QuestionError,
  );
});

// The owner tapped "Change", nothing asked for words, and the agent got a bare "Change" (7 December).
test("an answer marked as needing words reaches the agent with them, and says so when they are missing", async () => {
  const mutations: unknown[] = [];
  const manager = {
    readQuestions: async () => [],
    mutateQuestions: async (_agentId: string, mutation: unknown) => {
      mutations.push(mutation);
      return [];
    },
  };
  const tool = createQuestionTools(manager, "agent").find(
    (item) => item.name === "update_questions",
  )!;
  const review = {
    ...ask,
    recommendedOptionIds: ["keep"],
    input: {
      kind: "choice" as const,
      options: [
        { id: "keep", label: "Keep" },
        { id: "change", label: "Change", needsNote: true },
      ],
    },
  };
  // The tool's own input schema runs first, as in the daemon; it must not strip the mark.
  await tool.handler(await (tool.inputSchema as z.ZodType).parseAsync({ mutation: review }));
  expect(mutations[0]).toMatchObject({ input: { options: [{ id: "keep" }, { needsNote: true }] } });

  const questions = mutateQuestions([], review, context);
  const owner = {
    questionId: id,
    answeredBy: "browser:1",
    now: context.now,
    source: "option" as const,
  };
  const bare = answerQuestion(questions, { ...owner, answer: "Change", optionIds: ["change"] });
  expect(answerMessage(bare.answered)).toContain("No words came with Change");
  const said = answerQuestion(questions, {
    ...owner,
    answer: "Change. Note: Say Done",
    optionIds: ["change"],
    note: "Say Done",
  });
  expect(answerMessage(said.answered)).not.toContain("No words came");
  expect(said.answered).toMatchObject({ answerOptionIds: ["change"], answerNote: "Say Done" });

  // Tick boxes share one note, so the mark means nothing there.
  const multi = { ...review, input: { ...review.input, kind: "multi" as const } };
  expect(() => mutateQuestions([], multi, context)).toThrow("needsNote");
});

test("pendingQuestionBlockReason detects open questions and undelivered answers only", () => {
  expect(pendingQuestionBlockReason(undefined)).toBeNull();
  expect(pendingQuestionBlockReason([])).toBeNull();

  const open = asked();
  expect(pendingQuestionBlockReason(open)).toBe("open_question");

  const answered = answerQuestion(open, {
    questionId: id,
    answer: "Ship tomorrow morning",
    answeredBy: "owner",
    now: "2026-10-18T12:00:00.000Z",
  }).questions;
  expect(pendingQuestionBlockReason(answered)).toBe("undelivered_answer");

  const delivered = markAnswerDelivered(answered, id, "2026-10-18T12:01:00.000Z");
  expect(pendingQuestionBlockReason(delivered)).toBeNull();

  const withdrawn = mutateQuestions(open, { operation: "withdraw", id }, context);
  expect(pendingQuestionBlockReason(withdrawn)).toBeNull();

  // An open question takes precedence over an undelivered answer on another question.
  const secondId = "22222222-2222-4222-8222-222222222222";
  const mixed = mutateQuestions(answered, { ...ask, id: secondId }, context);
  expect(pendingQuestionBlockReason(mixed)).toBe("open_question");
});

test("ask accepts an omitted id and generates a UUID while keeping explicit UUID idempotency", async () => {
  const { id: _omitted, ...askWithoutId } = ask;
  expect(QuestionMutationSchema.safeParse(askWithoutId).success).toBe(true);
  expect(QuestionMutationSchema.safeParse({ operation: "update", why: "x" }).success).toBe(false);
  expect(QuestionMutationSchema.safeParse({ operation: "withdraw" }).success).toBe(false);

  const created = mutateQuestions([], askWithoutId, context);
  expect(created).toHaveLength(1);
  expect(created[0]?.id).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );

  // Explicit UUID still deduplicates identical retries and rejects conflicting rewrites.
  const withExplicit = mutateQuestions([], ask, context);
  expect(mutateQuestions(withExplicit, ask, context)).toBe(withExplicit);
  expect(() => mutateQuestions(withExplicit, { ...ask, question: "Other?" }, context)).toThrow(
    "already used",
  );

  // The MCP tool also generates a valid UUID when the caller omits id on ask.
  const captured: unknown[] = [];
  const tool = createQuestionTools(
    {
      readQuestions: async () => [],
      mutateQuestions: async (_agentId, mutation) => {
        captured.push(mutation);
        return [];
      },
    },
    "agent",
  ).find((item) => item.name === "update_questions")!;
  await tool.handler(await (tool.inputSchema as z.ZodType).parseAsync({ mutation: askWithoutId }));
  expect(captured[0]).toMatchObject({
    operation: "ask",
    id: expect.stringMatching(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    ),
    question: ask.question,
  });
});

test("reject supervisor resolve on option media, auto-promote media updates, and bound deadlines", () => {
  expect(QUESTION_GUIDANCE).toMatch(/audience "owner"/i);
  expect(DEFAULT_QUESTION_ESCALATION_TIMEOUT_MS).toBe(3 * 60_000);
  expect(DEFAULT_QUESTION_ESCALATION_TOTAL_CAP_MS).toBe(5 * 60_000);

  // Explicit audience: "owner" routing is recorded cleanly and visible to owner.
  const directOwner = mutateQuestions(
    [],
    { ...ask, audience: "owner" },
    { ...context, routing: { audience: "owner" } },
  );
  expect(directOwner[0]?.audience).toBe("owner");
  expect(snapshotQuestions(directOwner)).toHaveLength(1);
  expect(snapshotTriageQuestions(directOwner)).toBeUndefined();
  expect(() =>
    resolveQuestionBySupervisor(directOwner, {
      questionId: id,
      supervisorAgentId: "supervisor-1",
      answer: "Nope",
      now: "2026-10-18T10:05:00.000Z",
    }),
  ).toThrow(QuestionError);

  // Defense in depth: resolveQuestionBySupervisor rejects option-media questions even if somehow routed to supervisor.
  const mediaInput = {
    kind: "choice" as const,
    options: [
      { id: "a", label: "Mock A", media: [{ id: "media_token_1234567890" }] },
      { id: "b", label: "Mock B" },
    ],
  };
  expect(questionHasOptionMedia(mediaInput)).toBe(true);
  const routedWithMedia = mutateQuestions(
    [],
    { ...ask, input: mediaInput, recommendedOptionIds: ["a"] },
    { ...context, routing: { audience: "supervisor", reviewerAgentId: "supervisor-1" } },
  );
  expect(() =>
    resolveQuestionBySupervisor(routedWithMedia, {
      questionId: id,
      supervisorAgentId: "supervisor-1",
      answer: "Mock A",
      optionIds: ["a"],
      now: "2026-10-18T10:05:00.000Z",
    }),
  ).toThrow("option media require owner review");

  // Updating a supervisor-stage question to add option media immediately promotes it to owner.
  const routedText = mutateQuestions([], ask, {
    ...context,
    routing: { audience: "supervisor", reviewerAgentId: "supervisor-1" },
  });
  const promotedByMediaUpdate = mutateQuestions(
    routedText,
    { operation: "update", id, input: mediaInput, recommendedOptionIds: ["a"] },
    { ...context, now: "2026-10-18T10:02:00.000Z" },
  );
  expect(promotedByMediaUpdate[0]).toMatchObject({
    audience: "owner",
    escalatedToOwnerAt: "2026-10-18T10:02:00.000Z",
  });
  expect(promotedByMediaUpdate[0]?.reviewerAgentId).toBeUndefined();

  // Live-only, available supervisor eligibility rejects closed threads and out-of-use providers.
  expect(isEligibleQuestionSupervisor({ status: "idle" })).toBe(true);
  expect(isEligibleQuestionSupervisor({ status: "running" })).toBe(true);
  expect(isEligibleQuestionSupervisor({ status: "closed" })).toBe(false);
  expect(isEligibleQuestionSupervisor({ status: "error" })).toBe(false);
  expect(isEligibleQuestionSupervisor({ status: "idle", providerOutOfUse: true })).toBe(false);

  // Deadline caps each hop at 3m and total time from askedAt at 5m.
  const hop2 = questionEscalationDeadline(
    {
      askedAt: "2026-10-18T10:00:00.000Z",
      reviewerAssignedAt: "2026-10-18T10:03:00.000Z",
    },
    3 * 60_000,
    5 * 60_000,
  );
  expect(hop2).toEqual({
    deadlineMs: Date.parse("2026-10-18T10:05:00.000Z"),
    totalCapDeadlineMs: Date.parse("2026-10-18T10:05:00.000Z"),
  });

  // Review message ID helper & hardened supervisor prompt boundary.
  const msgId = questionReviewMessageId(id, "supervisor-1");
  expect(isQuestionReviewMessageId(msgId)).toBe(true);
  expect(isQuestionReviewMessageId("other-message-id")).toBe(false);
  const prompt = formatSupervisorQuestionPrompt({
    agentId: "helper-1",
    agentTitle: "Helper",
    workspaceId: "wks-1",
    question: routedText[0]!,
  });
  expect(prompt).toMatch(/NEVER call resolve on product, UX, visual, priority, or authorization/i);
  expect(prompt).toMatch(/auto-escalate when your turn finishes/i);
});

test("owner early-answer overrides an in-flight supervisor review cleanly", () => {
  const routed = mutateQuestions([], ask, {
    ...context,
    routing: { audience: "supervisor", reviewerAgentId: "supervisor-1" },
  });
  const answered = answerQuestion(routed, {
    questionId: id,
    answer: "Ship tonight",
    answeredBy: "mobile:owner",
    now: "2026-10-18T10:05:00.000Z",
  });
  expect(answered.answered).toMatchObject({
    status: "answered",
    audience: "owner",
    answeredByRole: "owner",
    answer: "Ship tonight",
  });
  expect(answered.answered.reviewerAgentId).toBeUndefined();
  expect(snapshotTriageQuestions(answered.questions)).toBeUndefined();
  expect(snapshotQuestions(answered.questions)).toHaveLength(1);
});

test("supervisor resolution answers the originator directly and keeps owner inbox quiet", () => {
  const routed = mutateQuestions([], ask, {
    ...context,
    routing: { audience: "supervisor", reviewerAgentId: "supervisor-1" },
  });
  expect(() =>
    resolveQuestionBySupervisor(routed, {
      questionId: id,
      supervisorAgentId: "wrong-supervisor",
      answer: "Wait until morning",
      now: "2026-10-18T10:05:00.000Z",
    }),
  ).toThrow(QuestionError);

  const resolved = resolveQuestionBySupervisor(routed, {
    questionId: id,
    supervisorAgentId: "supervisor-1",
    supervisorTitle: "Coordinator",
    answer: "Wait until morning",
    now: "2026-10-18T10:05:00.000Z",
  });
  expect(resolved.answered).toMatchObject({
    status: "answered",
    answeredBy: "supervisor-1",
    answeredByRole: "supervisor",
    answeredByTitle: "Coordinator",
    answer: "Wait until morning",
  });
  expect(resolved.answered.reviewerAgentId).toBeUndefined();
  expect(snapshotTriageQuestions(resolved.questions)).toBeUndefined();
  expect(answerMessage(resolved.answered)).toContain("Your supervisor (Coordinator) answered");
  expect(answerJournalText(resolved.answered)).toContain("Supervisor (Coordinator) answered");

  // Retrying the identical supervisor answer is idempotent.
  expect(
    resolveQuestionBySupervisor(resolved.questions, {
      questionId: id,
      supervisorAgentId: "supervisor-1",
      answer: "Wait until morning",
      now: "2026-10-18T10:06:00.000Z",
    }).questions,
  ).toBe(resolved.questions);
});

test("supervisor-routed questions stay out of snapshotQuestions until promoted to owner", () => {
  const routed = mutateQuestions([], ask, {
    ...context,
    askedSeq: 12,
    askedEpoch: "ep-1",
    routing: { audience: "supervisor", reviewerAgentId: "task-1", askedByTitle: "Builder" },
  });
  expect(routed[0]).toMatchObject({
    audience: "supervisor",
    reviewerAgentId: "task-1",
    reviewerAssignedAt: context.now,
    escalationTrail: [
      { agentId: "agent", agentTitle: "Builder", action: "asked", at: context.now },
    ],
  });
  // Old clients reading snapshotQuestions must never see supervisor-stage open questions.
  expect(snapshotQuestions(routed)).toEqual([]);
  expect(snapshotTriageQuestions(routed)).toHaveLength(1);
  // Archive guard still treats supervisor-stage open questions as blocking.
  expect(pendingQuestionBlockReason(routed)).toBe("open_question");

  // Supervisor 1 reframes and climbs to Supervisor 2 (still out of owner inbox).
  const hop1 = escalateQuestion(routed, {
    questionId: id,
    reviewerAgentId: "task-1",
    reviewerTitle: "Sidebar Task",
    nextReviewerAgentId: "coord-1",
    question: "Ship tonight or wait for morning?",
    why: "Polished context from Sidebar Task.",
    note: "Needs coordinator call across projects.",
    now: "2026-10-18T10:02:00.000Z",
  });
  expect(hop1.escalated).toMatchObject({
    audience: "supervisor",
    reviewerAgentId: "coord-1",
    askedBy: "agent",
    askedSeq: 12,
    askedEpoch: "ep-1",
    question: "Ship tonight or wait for morning?",
    why: "Polished context from Sidebar Task.",
  });
  expect(snapshotQuestions(hop1.questions)).toEqual([]);
  expect(snapshotTriageQuestions(hop1.questions)).toHaveLength(1);

  // Wrong reviewer cannot touch a question that already moved up.
  expect(() =>
    escalateQuestion(hop1.questions, {
      questionId: id,
      reviewerAgentId: "task-1",
      nextReviewerAgentId: null,
      now: "2026-10-18T10:03:00.000Z",
    }),
  ).toThrow(QuestionError);

  // Supervisor 2 passes past top supervisor -> flips into owner inbox, still pinned to originator.
  const hop2 = escalateQuestion(hop1.questions, {
    questionId: id,
    reviewerAgentId: "coord-1",
    reviewerTitle: "Coordinator",
    nextReviewerAgentId: null,
    note: "Owner product call.",
    now: "2026-10-18T10:04:00.000Z",
  });
  expect(hop2.escalated).toMatchObject({
    audience: "owner",
    escalatedToOwnerAt: "2026-10-18T10:04:00.000Z",
    askedBy: "agent",
    askedSeq: 12,
  });
  expect(hop2.escalated.reviewerAgentId).toBeUndefined();
  expect(hop2.escalated.escalationTrail).toHaveLength(3);
  expect(snapshotQuestions(hop2.questions)).toHaveLength(1);
  expect(snapshotTriageQuestions(hop2.questions)).toBeUndefined();
});

test("an owner answer binds to the question version the owner saw", () => {
  const supervisorContext = {
    ...context,
    routing: { audience: "supervisor" as const, reviewerAgentId: "supervisor" },
  };
  const confirm = {
    ...ask,
    question: "Keep the drafts?",
    input: { kind: "confirm" as const },
    recommendedOptionIds: ["yes"],
  };
  const original = mutateQuestions([], confirm, supervisorContext);
  const shown = questionFingerprint(original[0]!);
  // The reviewer rewrites the question before the owner's earlier reply arrives.
  const { questions: rewritten } = escalateQuestion(original, {
    questionId: id,
    reviewerAgentId: "supervisor",
    nextReviewerAgentId: null,
    question: "Remove the drafts?",
    now: "2026-10-18T10:05:00.000Z",
  });
  const stale = {
    questionId: id,
    answer: "Yes",
    optionIds: ["yes"],
    answeredBy: "browser:owner",
    now: "2026-10-18T10:06:00.000Z",
  };
  expect(() => answerQuestion(rewritten, { ...stale, shownFingerprint: shown })).toThrow(
    /changed after you opened it/,
  );
  // The same answer for the version now on screen, and an older client without a fingerprint.
  const current = questionFingerprint(rewritten[0]!);
  expect(answerQuestion(rewritten, { ...stale, shownFingerprint: current }).answered.answer).toBe(
    "Yes",
  );
  expect(answerQuestion(rewritten, stale).answered.status).toBe("answered");
  // An update by the asking thread changes the version too.
  const updated = mutateQuestions(
    original,
    { operation: "update", id, why: "New reason." },
    context,
  );
  expect(() => answerQuestion(updated, { ...stale, shownFingerprint: shown })).toThrow(
    /changed after you opened it/,
  );
});

test("escalation cannot reverse the recommendation of a question with options", () => {
  const routed = mutateQuestions(
    [],
    { ...ask, input: { kind: "confirm" as const }, recommendedOptionIds: ["yes"] },
    { ...context, routing: { audience: "supervisor" as const, reviewerAgentId: "supervisor" } },
  );
  const escalate = {
    questionId: id,
    reviewerAgentId: "supervisor",
    nextReviewerAgentId: null,
    now: "2026-10-18T10:05:00.000Z",
  };
  expect(() => escalateQuestion(routed, { ...escalate, recommendedDefault: "No" })).toThrow(
    /recommended option/,
  );
  // Rewording the question itself stays allowed.
  expect(escalateQuestion(routed, { ...escalate, why: "Clearer reason." }).escalated.why).toBe(
    "Clearer reason.",
  );
});

test("the owner's reminder is due once, thirty minutes after the question reached them", () => {
  const at = (minutes: number) => Date.parse(context.now) + minutes * 60_000;
  const since = "2026-10-18T09:00:00.000Z";
  const [open] = asked();
  expect(ownerReminderDue(open!, at(29), since)).toBe(false);
  expect(ownerReminderDue(open!, at(30), since)).toBe(true);
  // Asked before reminders were switched on: left alone.
  expect(ownerReminderDue(open!, at(30), "2026-10-18T10:00:01.000Z")).toBe(false);

  const reminded = markOwnerReminded(asked(), id, at(30), since);
  expect(reminded[0]).toMatchObject({ ownerRemindedAt: new Date(at(30)).toISOString() });
  expect(markOwnerReminded(reminded, id, at(90), since)).toBe(reminded);

  const withdrawn = mutateQuestions(asked(), { operation: "withdraw", id }, context);
  expect(ownerReminderDue(withdrawn[0]!, at(30), since)).toBe(false);

  // A passed default time ends the wait only once the thread was told: a stopped or paused thread
  // is not told, and without a reminder nobody would come back to its question.
  const passed = { ...open!, defaultAppliesAfter: new Date(at(15)).toISOString() };
  expect(ownerReminderDue(passed, at(30), since)).toBe(true);
  const notice = dueDefaultNotice(passed, at(15))!;
  const told = markDefaultNotice([passed], notice, "defaultNoticeDeliveredAt", context.now);
  expect(ownerReminderDue(told[0]!, at(30), since)).toBe(false);

  // Not while the owner has postponed it. Brought back, it waits another thirty minutes.
  const setPostponed = (questions: AgentQuestion[], postponed: boolean, minutes: number) => {
    const now = new Date(at(minutes)).toISOString();
    return setQuestionPostponed(questions, { questionId: id, postponed, now }).questions;
  };
  const postponed = setPostponed(asked(), true, 5);
  expect(ownerReminderDue(postponed[0]!, at(60), since)).toBe(false);
  const broughtBack = setPostponed(postponed, false, 120);
  expect(ownerReminderDue(broughtBack[0]!, at(149), since)).toBe(false);
  expect(ownerReminderDue(broughtBack[0]!, at(150), since)).toBe(true);

  // A question that reopened because its unread answer was deleted waits another thirty minutes.
  const reopened = { ...open!, reopenedAt: new Date(at(40)).toISOString() };
  expect(ownerReminderDue(reopened, at(69), since)).toBe(false);
  expect(ownerReminderDue(reopened, at(70), since)).toBe(true);

  // A question a supervisor is reviewing has not reached the owner; the wait starts when it does.
  const routed = mutateQuestions([], ask, {
    ...context,
    routing: { audience: "supervisor" as const, reviewerAgentId: "supervisor" },
  });
  expect(ownerReminderDue(routed[0]!, at(60), since)).toBe(false);
  const passedUp = escalateQuestion(routed, {
    questionId: id,
    reviewerAgentId: "supervisor",
    nextReviewerAgentId: null,
    now: new Date(at(20)).toISOString(),
  }).questions;
  expect(ownerReminderDue(passedUp[0]!, at(49), since)).toBe(false);
  expect(ownerReminderDue(passedUp[0]!, at(50), since)).toBe(true);
});

test("a reminder pass waits while the thread is on screen, then reminds once even when sending fails", async () => {
  const since = "2026-10-18T09:00:00.000Z";
  let now = Date.parse(context.now) + 30 * 60_000;
  let onScreen = true;
  let questions = asked();
  const sent: string[] = [];
  const failures: unknown[] = [];
  const pass = () =>
    remindWaitingQuestions({
      setting: async () => ({ enabled: true, since }),
      records: async () =>
        [
          { id: "asks", questions },
          { id: "archived", archivedAt: context.now, questions: asked() },
          { id: "internal", internal: true, questions: asked() },
        ] as unknown as StoredAgentRecord[],
      threadOnScreen: () => onScreen,
      // Stands in for storage: the mark is saved before anything is sent.
      claim: async (agentId, questionId, at, from) => {
        const marked = markOwnerReminded(questions, questionId, at, from);
        if (agentId !== "asks" || marked === questions) return null;
        questions = marked;
        return marked[0]!;
      },
      send: async ({ agentId }) => {
        sent.push(agentId);
        throw new Error("push service unreachable");
      },
      sendTogether: async () => {
        throw new Error("One reminder is not sent as a group");
      },
      now: () => now,
      warn: (error) => failures.push(error),
    });
  await pass();
  expect(sent).toEqual([]);
  expect(questions[0]).not.toHaveProperty("ownerRemindedAt");

  onScreen = false;
  await pass();
  now += 60_000;
  await pass();
  expect(sent).toEqual(["asks"]);
  expect(failures).toHaveLength(1);
});

test("more than three reminders due in one pass are all marked and sent as one notice", async () => {
  const asksAt = (minute: number) => Date.parse(context.now) + minute * 60_000;
  // Five threads asked a minute apart, and the Host was off when their reminders came due.
  const threads = [4, 0, 3, 1, 2].map((minute) => ({
    id: `thread-${minute}`,
    title: `Thread ${minute}`,
    questions: [{ ...asked()[0]!, askedAt: new Date(asksAt(minute)).toISOString() }],
  }));
  const marked: string[] = [];
  const alone: string[] = [];
  const together: string[][] = [];
  await remindWaitingQuestions({
    setting: async () => ({ enabled: true, since: "2026-10-18T09:00:00.000Z" }),
    records: async () => threads as unknown as StoredAgentRecord[],
    threadOnScreen: () => false,
    claim: async (agentId) => {
      marked.push(agentId);
      return threads.find((thread) => thread.id === agentId)!.questions[0]!;
    },
    send: async ({ agentId }) => {
      alone.push(agentId);
    },
    sendTogether: async (reminders) => {
      together.push(reminders.map((reminder) => reminder.agentId));
    },
    now: () => asksAt(45),
    warn: () => {},
  });
  expect(marked).toHaveLength(5);
  expect(alone).toEqual([]);
  // One notice, the longest-waiting first: a tap opens that one.
  expect(together).toEqual([["thread-0", "thread-1", "thread-2", "thread-3", "thread-4"]]);
});
