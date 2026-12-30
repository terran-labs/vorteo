import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { z } from "zod";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import AsyncStorage from "@/storage/app-storage";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import { isPostponedMember, type GlobalListItem } from "./global-model";
import { isPostponed } from "./model";

/**
 * Tracks which open questions and standalone question-list items the owner has already seen on
 * this device, so the Questions icon can show its green unread indicator only when something new
 * awaits review and drop it as soon as the owner opens the list.
 */

const ReadQuestionEntrySchema = z.object({
  at: z.string(),
  /**
   * Snapshot of the item when read (for thread questions `askedAt`, for standalone items the
   * current title). If an id is reused or a standalone item changes text, it becomes unread again.
   */
  stamp: z.string(),
});
export type ReadQuestionEntry = z.infer<typeof ReadQuestionEntrySchema>;

const PersistedSchema = z.object({
  entries: z.record(z.string(), ReadQuestionEntrySchema),
});

/** Drop oldest read receipts past this bound so storage never grows without limit. */
const MAX_ENTRIES = 500;

interface QuestionsReadState {
  entries: Readonly<Record<string, ReadQuestionEntry>>;
}

export const useQuestionsReadStore = create<QuestionsReadState>()(
  persist((): QuestionsReadState => ({ entries: {} }), {
    name: "read-questions",
    storage: createValidatedPersistStorage(AsyncStorage, PersistedSchema),
    partialize: (state) => ({ entries: { ...state.entries } }),
    version: 1,
  }),
);

export interface ReadQuestionMark {
  key: string;
  stamp: string;
}

/** Canonical read key for a thread question, matching `GlobalOpenQuestion.key`. */
export function questionReadKey(serverId: string, agentId: string, questionId: string): string {
  return `${serverId}:${agentId}:${questionId}`;
}

/** Stable stamp for a thread question so a replaced question under the same id becomes unread. */
export function questionReadStamp(question: Pick<AgentQuestion, "askedAt" | "question">): string {
  return question.askedAt || question.question;
}

/** Active waiting mark for a member of the unified global question list; null if postponed or uncounted. */
export function globalListMemberReadMark(member: GlobalListItem): ReadQuestionMark | null {
  if (isPostponedMember(member)) return null;
  if (member.source === "question") {
    return {
      key: member.key,
      stamp: questionReadStamp(member.entry.question),
    };
  }
  if (!member.item.counts) return null;
  return {
    key: member.key,
    stamp: member.item.title,
  };
}

/** Active waiting mark for a modal entry (works for both global and single-thread modals). */
export function expandedEntryReadMark(entry: {
  key: string;
  serverId: string;
  agentId: string;
  question: Pick<AgentQuestion, "id" | "askedAt" | "question">;
  standalone?: { counts?: boolean; postponed?: boolean };
}): ReadQuestionMark | null {
  if (entry.standalone) {
    if (entry.standalone.postponed === true || entry.standalone.counts === false) return null;
    return {
      key: entry.key,
      stamp: entry.question.question,
    };
  }
  if (isPostponed(entry.question as AgentQuestion)) return null;
  const key =
    entry.serverId && entry.agentId
      ? questionReadKey(entry.serverId, entry.agentId, entry.question.id)
      : entry.key;
  return {
    key,
    stamp: questionReadStamp(entry.question),
  };
}

export function isQuestionRead(
  entries: Readonly<Record<string, ReadQuestionEntry>>,
  mark: ReadQuestionMark,
): boolean {
  return entries[mark.key]?.stamp === mark.stamp;
}

export function countUnreadQuestions(
  entries: Readonly<Record<string, ReadQuestionEntry>>,
  list: readonly GlobalListItem[],
): number {
  let unread = 0;
  for (const member of list) {
    const mark = globalListMemberReadMark(member);
    if (mark && !isQuestionRead(entries, mark)) unread += 1;
  }
  return unread;
}

export function markQuestionsRead(marks: readonly ReadQuestionMark[]): void {
  if (marks.length === 0) return;
  useQuestionsReadStore.setState((state) => {
    let changed = false;
    for (const mark of marks) {
      if (state.entries[mark.key]?.stamp !== mark.stamp) {
        changed = true;
        break;
      }
    }
    if (!changed) return state;
    const at = new Date().toISOString();
    const next: Record<string, ReadQuestionEntry> = { ...state.entries };
    for (const mark of marks) {
      if (next[mark.key]?.stamp !== mark.stamp) {
        next[mark.key] = { at, stamp: mark.stamp };
      }
    }
    const kept = Object.entries(next);
    if (kept.length > MAX_ENTRIES) {
      kept.sort(([, left], [, right]) => right.at.localeCompare(left.at));
      kept.length = MAX_ENTRIES;
    }
    return { entries: Object.fromEntries(kept) };
  });
}
