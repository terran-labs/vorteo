import { create } from "zustand";

/**
 * Tracks which open questions are currently visible inline in a thread's conversation stream.
 * Used ONLY by the bottom-docked ("inline") OpenQuestionsCard to avoid showing the exact same
 * question twice back-to-back above and below the stream tail. Sidebar cards (left & right)
 * ignore this store and show every waiting (non-postponed) open question.
 */
interface InlineQuestionVisibilityState {
  byThread: Record<string, ReadonlySet<string>>;
  setVisible: (threadKey: string, questionId: string, visible: boolean) => void;
}

const EMPTY_SET: ReadonlySet<string> = new Set();
const hideTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function inlineVisibilityThreadKey(serverId: string, agentId: string): string {
  return `${serverId}\n${agentId}`;
}

export const useInlineQuestionVisibilityStore = create<InlineQuestionVisibilityState>((set) => ({
  byThread: {},
  setVisible: (threadKey, questionId, visible) => {
    const timerKey = `${threadKey}\n${questionId}`;
    const existingTimer = hideTimers.get(timerKey);
    if (existingTimer) {
      clearTimeout(existingTimer);
      hideTimers.delete(timerKey);
    }
    const apply = (nextVisible: boolean) => {
      set((state) => {
        const current = state.byThread[threadKey] ?? EMPTY_SET;
        if (current.has(questionId) === nextVisible) return state;
        const next = new Set(current);
        if (nextVisible) next.add(questionId);
        else next.delete(questionId);
        const byThread = { ...state.byThread };
        if (next.size === 0) delete byThread[threadKey];
        else byThread[threadKey] = next;
        return { byThread };
      });
    };
    if (visible) {
      apply(true);
    } else {
      // Short hysteresis avoids flickering at the exact scroll viewport boundary.
      const timer = setTimeout(() => {
        hideTimers.delete(timerKey);
        apply(false);
        // If the user opened an early-answer form inline and scrolled it out of view, transfer
        // ownership atomically to the bottom dock so strictly one composer stays active.
        useTriageOverrideStore.getState().transferToDock(threadKey, questionId);
      }, 120);
      hideTimers.set(timerKey, timer);
    }
  },
}));

export function useVisibleInlineQuestionIds(
  serverId: string,
  agentId: string,
): ReadonlySet<string> {
  const key = inlineVisibilityThreadKey(serverId, agentId);
  return useInlineQuestionVisibilityStore((state) => state.byThread[key] ?? EMPTY_SET);
}

/** Which surface currently owns an expanded early "Answer now" composer for a triage question. */
export type TriageOverrideSurface = "dock" | "inline" | "sidebar";

interface TriageOverrideState {
  byQuestion: Record<string, TriageOverrideSurface>;
  dockByThread: Record<string, ReadonlySet<string>>;
  mountedDocks: Record<string, number>;
  registerDock: (threadKey: string) => void;
  unregisterDock: (threadKey: string) => void;
  open: (threadKey: string, questionId: string, surface: TriageOverrideSurface) => void;
  transferToDock: (threadKey: string, questionId: string) => void;
  close: (threadKey: string, questionId: string) => void;
  pruneThread: (threadKey: string, activeTriageIds: ReadonlySet<string>) => void;
}

export function triageOverrideKey(threadKey: string, questionId: string): string {
  return `${threadKey}\n${questionId}`;
}

function updateDockByThread(
  dockByThread: Record<string, ReadonlySet<string>>,
  threadKey: string,
  questionId: string,
  present: boolean,
): Record<string, ReadonlySet<string>> {
  const current = dockByThread[threadKey] ?? EMPTY_SET;
  if (current.has(questionId) === present) return dockByThread;
  const next = new Set(current);
  if (present) next.add(questionId);
  else next.delete(questionId);
  const updated = { ...dockByThread };
  if (next.size === 0) delete updated[threadKey];
  else updated[threadKey] = next;
  return updated;
}

/**
 * Keeps an active early-answer composer open when compact layouts hand a triage question between
 * the bottom-docked card and the inline timeline stream, and avoids mounting two open forms at once.
 */
export const useTriageOverrideStore = create<TriageOverrideState>((set) => ({
  byQuestion: {},
  dockByThread: {},
  mountedDocks: {},
  registerDock: (threadKey) =>
    set((state) => ({
      mountedDocks: {
        ...state.mountedDocks,
        [threadKey]: (state.mountedDocks[threadKey] ?? 0) + 1,
      },
    })),
  unregisterDock: (threadKey) =>
    set((state) => {
      const current = state.mountedDocks[threadKey] ?? 0;
      if (current <= 0) return state;
      const nextMounted = { ...state.mountedDocks };
      if (current === 1) delete nextMounted[threadKey];
      else nextMounted[threadKey] = current - 1;
      if (current > 1) return { mountedDocks: nextMounted };

      // When the last bottom dock for this thread unmounts (e.g. resizing compact -> desktop),
      // hand any dock-owned composer back to inline so it is never stranded on an absent dock.
      const prefix = `${threadKey}\n`;
      let nextByQuestion: Record<string, TriageOverrideSurface> | null = null;
      let nextDockByThread = state.dockByThread;
      for (const [key, surface] of Object.entries(state.byQuestion)) {
        if (surface !== "dock" || !key.startsWith(prefix)) continue;
        nextByQuestion ??= { ...state.byQuestion };
        nextByQuestion[key] = "inline";
        nextDockByThread = updateDockByThread(
          nextDockByThread,
          threadKey,
          key.slice(prefix.length),
          false,
        );
      }
      return {
        mountedDocks: nextMounted,
        ...(nextByQuestion ? { byQuestion: nextByQuestion, dockByThread: nextDockByThread } : {}),
      };
    }),
  open: (threadKey, questionId, surface) =>
    set((state) => {
      const key = triageOverrideKey(threadKey, questionId);
      if (state.byQuestion[key] === surface) return state;
      return {
        byQuestion: { ...state.byQuestion, [key]: surface },
        dockByThread: updateDockByThread(
          state.dockByThread,
          threadKey,
          questionId,
          surface === "dock",
        ),
      };
    }),
  transferToDock: (threadKey, questionId) =>
    set((state) => {
      if ((state.mountedDocks[threadKey] ?? 0) === 0) return state;
      const key = triageOverrideKey(threadKey, questionId);
      if (state.byQuestion[key] !== "inline") return state;
      return {
        byQuestion: { ...state.byQuestion, [key]: "dock" },
        dockByThread: updateDockByThread(state.dockByThread, threadKey, questionId, true),
      };
    }),
  close: (threadKey, questionId) =>
    set((state) => {
      const key = triageOverrideKey(threadKey, questionId);
      if (!(key in state.byQuestion)) return state;
      const next = { ...state.byQuestion };
      delete next[key];
      return {
        byQuestion: next,
        dockByThread: updateDockByThread(state.dockByThread, threadKey, questionId, false),
      };
    }),
  pruneThread: (threadKey, activeTriageIds) =>
    set((state) => {
      const prefix = `${threadKey}\n`;
      let nextByQuestion: Record<string, TriageOverrideSurface> | null = null;
      let nextDockByThread = state.dockByThread;
      for (const key of Object.keys(state.byQuestion)) {
        if (!key.startsWith(prefix)) continue;
        const questionId = key.slice(prefix.length);
        if (activeTriageIds.has(questionId)) continue;
        nextByQuestion ??= { ...state.byQuestion };
        delete nextByQuestion[key];
        nextDockByThread = updateDockByThread(nextDockByThread, threadKey, questionId, false);
      }
      if (!nextByQuestion) return state;
      return {
        byQuestion: nextByQuestion,
        dockByThread: nextDockByThread,
      };
    }),
}));

export function useTriageOverrideOwner(
  serverId: string | undefined,
  agentId: string | undefined,
  questionId: string,
): TriageOverrideSurface | undefined {
  const key = triageOverrideKey(
    inlineVisibilityThreadKey(serverId ?? "", agentId ?? ""),
    questionId,
  );
  return useTriageOverrideStore((state) => state.byQuestion[key]);
}

export function useTriageDockOverrideIds(serverId: string, agentId: string): ReadonlySet<string> {
  const threadKey = inlineVisibilityThreadKey(serverId, agentId);
  return useTriageOverrideStore((state) => state.dockByThread[threadKey] ?? EMPTY_SET);
}
