import AsyncStorage from "@/storage/app-storage";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { QuestionAnswerSource } from "@getpaseo/protocol/agent-questions";

export const OFFLINE_OUTBOX_STORAGE_KEY = "@vorteo:offline-outbox:v1";
export const MAX_OFFLINE_OUTBOX_ENTRIES = 50;
export const MAX_OFFLINE_OUTBOX_ATTEMPTS = 5;
export const OFFLINE_OUTBOX_TTL_MS = 24 * 60 * 60 * 1_000;

export type OfflineOutboxEntryStatus = "pending" | "failed";
export type OfflineComposerDeliveryRoute = "unset" | "direct" | "queue";

export class OfflineOutboxFullError extends Error {
  constructor() {
    super(
      `Offline queue is full (${MAX_OFFLINE_OUTBOX_ENTRIES} waiting items). Retry, restore, or cancel waiting items before adding more.`,
    );
    this.name = "OfflineOutboxFullError";
  }
}

export interface OfflineQuestionAnswerEntry {
  id: string;
  kind: "question_answer";
  serverId: string;
  agentId: string;
  questionId: string;
  questionText?: string;
  answer: string;
  source?: QuestionAnswerSource;
  optionIds?: string[];
  note?: string;
  shownFingerprint?: string;
  draftKey?: string;
  createdAt: number;
  attempts: number;
  status: OfflineOutboxEntryStatus;
  failureReason?: string | null;
}

export interface OfflineComposerMessageEntry {
  id: string;
  kind: "composer_message";
  serverId: string;
  agentId: string;
  text: string;
  createdAt: number;
  attempts: number;
  status: OfflineOutboxEntryStatus;
  failureReason?: string | null;
  /**
   * Pins the delivery path once attempted so retries never cross between direct send
   * (`messageReceipts`) and the shared message queue. Older stored entries without this field
   * normalize to `"direct"` so they cannot be double-delivered through the queue.
   */
  deliveryRoute: OfflineComposerDeliveryRoute;
}

export type OfflineOutboxEntry = OfflineQuestionAnswerEntry | OfflineComposerMessageEntry;

interface OfflineOutboxState {
  entries: OfflineOutboxEntry[];
  enqueueQuestionAnswer: (
    entry: Omit<
      OfflineQuestionAnswerEntry,
      "id" | "kind" | "createdAt" | "attempts" | "status" | "failureReason"
    > & { id?: string },
    now?: number,
  ) => OfflineQuestionAnswerEntry;
  enqueueComposerMessage: (
    entry: Omit<
      OfflineComposerMessageEntry,
      "id" | "kind" | "createdAt" | "attempts" | "status" | "failureReason" | "deliveryRoute"
    > & {
      id?: string;
      directSendAttempted?: boolean;
      deliveryRoute?: OfflineComposerDeliveryRoute;
    },
    now?: number,
  ) => OfflineComposerMessageEntry;
  removeEntry: (id: string) => void;
  setDeliveryRoute: (id: string, route: Exclude<OfflineComposerDeliveryRoute, "unset">) => void;
  markFailed: (id: string, reason: string) => void;
  retryEntry: (id: string, now?: number) => void;
  recordAttempt: (id: string, reason?: string) => void;
  markExpiredEntries: (now?: number) => void;
  clearServerEntries: (serverId: string) => void;
  rekeyServerEntries: (oldServerId: string, newServerId: string) => void;
  clearAll: () => void;
}

function generateEntryId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `offline-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function normalizePersistedOutboxEntry(entry: OfflineOutboxEntry): OfflineOutboxEntry {
  const withStatus =
    entry.status === "pending" || entry.status === "failed"
      ? entry
      : { ...entry, status: "pending" as const, failureReason: null };
  if (withStatus.kind !== "composer_message") return withStatus;
  const route = withStatus.deliveryRoute;
  if (route === "unset" || route === "direct" || route === "queue") return withStatus;
  // Older persisted entries predating deliveryRoute must count as already attempted directly.
  return { ...withStatus, deliveryRoute: "direct" };
}

function isEntryExpired(entry: OfflineOutboxEntry, now: number): boolean {
  return entry.status === "pending" && now - entry.createdAt > OFFLINE_OUTBOX_TTL_MS;
}

export const useOfflineOutboxStore = create<OfflineOutboxState>()(
  persist(
    (set, get) => ({
      entries: [],
      enqueueQuestionAnswer: (input, now = Date.now()) => {
        const existing = get().entries;
        const filtered = existing.filter(
          (entry) =>
            !(
              entry.kind === "question_answer" &&
              entry.serverId === input.serverId &&
              entry.agentId === input.agentId &&
              entry.questionId === input.questionId
            ),
        );
        // Never silently evict older waiting text when the queue is full.
        if (filtered.length >= MAX_OFFLINE_OUTBOX_ENTRIES) {
          throw new OfflineOutboxFullError();
        }
        const created: OfflineQuestionAnswerEntry = {
          ...input,
          id: input.id ?? generateEntryId(),
          kind: "question_answer",
          createdAt: now,
          attempts: 0,
          status: "pending",
          failureReason: null,
        };
        set({ entries: [...filtered, created] });
        return created;
      },
      enqueueComposerMessage: (input, now = Date.now()) => {
        const existing = get().entries;
        const id = input.id ?? generateEntryId();
        const filtered = existing.filter((entry) => entry.id !== id);
        if (filtered.length >= MAX_OFFLINE_OUTBOX_ENTRIES) {
          throw new OfflineOutboxFullError();
        }
        const { directSendAttempted, deliveryRoute: explicitRoute, ...rest } = input;
        const deliveryRoute: OfflineComposerDeliveryRoute =
          explicitRoute ?? (directSendAttempted ? "direct" : "unset");
        const created: OfflineComposerMessageEntry = {
          ...rest,
          id,
          kind: "composer_message",
          createdAt: now,
          attempts: 0,
          status: "pending",
          failureReason: null,
          deliveryRoute,
        };
        set({ entries: [...filtered, created] });
        return created;
      },
      removeEntry: (id) => {
        set((state) => {
          const next = state.entries.filter((entry) => entry.id !== id);
          return next.length === state.entries.length ? state : { entries: next };
        });
      },
      setDeliveryRoute: (id, route) => {
        set((state) => {
          let changed = false;
          const next = state.entries.map((entry) => {
            if (entry.id !== id || entry.kind !== "composer_message") return entry;
            if (entry.deliveryRoute === route) return entry;
            changed = true;
            return { ...entry, deliveryRoute: route };
          });
          return changed ? { entries: next } : state;
        });
      },
      markFailed: (id, reason) => {
        set((state) => ({
          entries: state.entries.map((entry) =>
            entry.id === id
              ? { ...entry, status: "failed", failureReason: reason || "Not sent." }
              : entry,
          ),
        }));
      },
      retryEntry: (id, now = Date.now()) => {
        set((state) => ({
          entries: state.entries.map((entry) =>
            entry.id === id
              ? {
                  ...entry,
                  status: "pending",
                  failureReason: null,
                  attempts: 0,
                  createdAt: now,
                }
              : entry,
          ),
        }));
      },
      recordAttempt: (id, reason) => {
        set((state) => ({
          entries: state.entries.map((entry) => {
            if (entry.id !== id) return entry;
            const attempts = entry.attempts + 1;
            if (attempts >= MAX_OFFLINE_OUTBOX_ATTEMPTS) {
              return {
                ...entry,
                attempts,
                status: "failed",
                failureReason: reason || "Could not send after multiple attempts. Retry or edit.",
              };
            }
            return { ...entry, attempts };
          }),
        }));
      },
      markExpiredEntries: (now = Date.now()) => {
        set((state) => {
          let changed = false;
          const next = state.entries.map((entry) => {
            if (!isEntryExpired(entry, now)) return entry;
            changed = true;
            return {
              ...entry,
              status: "failed" as const,
              failureReason: "Waiting over 24 hours without connecting. Retry or restore to send.",
            };
          });
          return changed ? { entries: next } : state;
        });
      },
      clearServerEntries: (serverId) => {
        if (!serverId) return;
        set((state) => {
          const next = state.entries.filter((entry) => entry.serverId !== serverId);
          return next.length === state.entries.length ? state : { entries: next };
        });
      },
      rekeyServerEntries: (oldServerId, newServerId) => {
        if (!oldServerId || !newServerId || oldServerId === newServerId) return;
        set((state) => {
          let changed = false;
          const next = state.entries.map((entry) => {
            if (entry.serverId !== oldServerId) return entry;
            changed = true;
            return { ...entry, serverId: newServerId };
          });
          return changed ? { entries: next } : state;
        });
      },
      clearAll: () => set({ entries: [] }),
    }),
    {
      name: OFFLINE_OUTBOX_STORAGE_KEY,
      storage: createJSONStorage(() => AsyncStorage),
      partialize: (state) => ({ entries: state.entries }),
      merge: (persisted, current) => {
        const raw = persisted as Partial<OfflineOutboxState> | undefined;
        const entries = Array.isArray(raw?.entries)
          ? raw.entries.map((entry) => normalizePersistedOutboxEntry(entry))
          : current.entries;
        return { ...current, entries };
      },
    },
  ),
);

export function listOfflineEntriesForServer(
  serverId: string,
  entries: readonly OfflineOutboxEntry[] = useOfflineOutboxStore.getState().entries,
): OfflineOutboxEntry[] {
  return entries.filter((entry) => entry.serverId === serverId);
}

export function listPendingOfflineEntriesForServer(
  serverId: string,
  entries: readonly OfflineOutboxEntry[] = useOfflineOutboxStore.getState().entries,
): OfflineOutboxEntry[] {
  return entries.filter((entry) => entry.serverId === serverId && entry.status === "pending");
}

export function selectOfflineOutboxCountForAgent(
  serverId: string,
  agentId: string,
): (state: OfflineOutboxState) => number {
  return (state) =>
    state.entries.filter((entry) => entry.serverId === serverId && entry.agentId === agentId)
      .length;
}
