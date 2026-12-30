import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { beforeEach, describe, expect, it } from "vitest";
import type { GlobalListItem, ThreadQuestions } from "./global-model";
import {
  countUnreadQuestions,
  expandedEntryReadMark,
  globalListMemberReadMark,
  markQuestionsRead,
  questionReadKey,
  questionReadStamp,
  useQuestionsReadStore,
} from "./read-store";

function makeQuestion(overrides: Partial<AgentQuestion> = {}): AgentQuestion {
  return {
    id: "q-1",
    question: "Ship this release now?",
    why: "Needs confirmation before merge.",
    recommendedDefault: "Yes",
    askedAt: "2026-12-29T16:00:00.000Z",
    askedBy: "agent-1",
    status: "open",
    ...overrides,
  };
}

function makeThread(question: AgentQuestion): ThreadQuestions {
  return {
    key: "srv-1:agent-1",
    serverId: "srv-1",
    agentId: "agent-1",
    threadTitle: "Release thread",
    projectLabel: "Vorteo",
    hostLabel: null,
    questions: [question],
    tasks: [],
  };
}

function makeQuestionMember(question: AgentQuestion): GlobalListItem {
  const thread = makeThread(question);
  return {
    source: "question",
    key: questionReadKey(thread.serverId, thread.agentId, question.id),
    entry: {
      key: questionReadKey(thread.serverId, thread.agentId, question.id),
      thread,
      question,
    },
  };
}

describe("questions read-store", () => {
  beforeEach(() => {
    useQuestionsReadStore.setState({ entries: {} });
  });

  it("counts waiting questions as unread until marked read and ignores postponed items", () => {
    const waiting = makeQuestion({ id: "q-waiting" });
    const postponed = makeQuestion({
      id: "q-postponed",
      postponedAt: "2026-12-29T16:05:00.000Z",
    } as AgentQuestion);
    const list: GlobalListItem[] = [
      makeQuestionMember(waiting),
      makeQuestionMember(postponed),
      {
        source: "standalone",
        key: "approval:srv-1:agent-2:req-1",
        item: {
          key: "approval:srv-1:agent-2:req-1",
          kind: "approval",
          title: "Allow git push",
          fault: false,
          counts: true,
          postponed: false,
        },
      },
      {
        source: "standalone",
        key: "installation:update",
        item: {
          key: "installation:update",
          kind: "update",
          title: "Update downloading",
          fault: false,
          counts: false,
          postponed: false,
        },
      },
    ];

    expect(countUnreadQuestions(useQuestionsReadStore.getState().entries, list)).toBe(2);

    // Single-thread modal entry uses bare question.id as key, yet normalizes to the same global key.
    const modalMark = expandedEntryReadMark({
      key: waiting.id,
      serverId: "srv-1",
      agentId: "agent-1",
      question: waiting,
    });
    expect(modalMark).toEqual({
      key: "srv-1:agent-1:q-waiting",
      stamp: questionReadStamp(waiting),
    });
    markQuestionsRead([modalMark!]);

    expect(countUnreadQuestions(useQuestionsReadStore.getState().entries, list)).toBe(1);

    // Standalone approval mark matches globalListMemberReadMark identically.
    const standaloneMark = expandedEntryReadMark({
      key: "approval:srv-1:agent-2:req-1",
      serverId: "",
      agentId: "",
      question: makeQuestion({ id: "approval:srv-1:agent-2:req-1", question: "Allow git push" }),
      standalone: { counts: true, postponed: false },
    });
    expect(standaloneMark).toEqual(globalListMemberReadMark(list[2]!));
    markQuestionsRead([standaloneMark!]);

    expect(countUnreadQuestions(useQuestionsReadStore.getState().entries, list)).toBe(0);
  });

  it("treats a reused id with a new askedAt stamp as unread again", () => {
    const first = makeQuestion({ id: "q-reused", askedAt: "2026-12-29T16:00:00.000Z" });
    const second = makeQuestion({ id: "q-reused", askedAt: "2026-12-29T17:00:00.000Z" });

    markQuestionsRead([globalListMemberReadMark(makeQuestionMember(first))!]);
    expect(
      countUnreadQuestions(useQuestionsReadStore.getState().entries, [makeQuestionMember(first)]),
    ).toBe(0);
    expect(
      countUnreadQuestions(useQuestionsReadStore.getState().entries, [makeQuestionMember(second)]),
    ).toBe(1);
  });

  it("caps stored read receipts at 500 entries without growing unbounded", () => {
    const marks = Array.from({ length: 540 }, (_, index) => ({
      key: `srv-1:agent-1:q-${index}`,
      stamp: `2026-12-29T16:00:${String(index % 60).padStart(2, "0")}.000Z`,
    }));
    markQuestionsRead(marks);
    expect(Object.keys(useQuestionsReadStore.getState().entries).length).toBe(500);
  });
});
