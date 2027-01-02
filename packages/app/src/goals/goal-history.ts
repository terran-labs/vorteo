import AsyncStorage from "@/storage/app-storage";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useFetchQuery } from "@/data/query";
import { useCallback } from "react";

export interface ArchivedGoalEntry {
  id: string;
  objective: string;
  status: string;
  archivedAt: string;
}

const MAX_ARCHIVED_GOALS = 20;
const EMPTY_GOALS: ArchivedGoalEntry[] = [];

export function goalArchiveStorageKey(serverId: string, agentId: string): string {
  return `vorteo:goal-archive:${serverId}:${agentId}`;
}

export function parseArchivedGoals(raw: string | null): ArchivedGoalEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ArchivedGoalEntry =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        typeof item.objective === "string" &&
        typeof item.archivedAt === "string",
    );
  } catch {
    return [];
  }
}

export function useArchivedGoals(serverId: string | undefined, agentId: string | undefined) {
  const key = serverId && agentId ? goalArchiveStorageKey(serverId, agentId) : null;
  const queryKey = ["archived-goals", key];
  const queryClient = useQueryClient();

  const query = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 0,
    enabled: Boolean(key),
    queryKey,
    queryFn: async () => (key ? parseArchivedGoals(await AsyncStorage.getItem(key)) : []),
  });

  const saveMutation = useMutation({
    mutationFn: async (next: ArchivedGoalEntry[]) => {
      if (!key) return next;
      await AsyncStorage.setItem(key, JSON.stringify(next.slice(0, MAX_ARCHIVED_GOALS)));
      return next.slice(0, MAX_ARCHIVED_GOALS);
    },
    onSuccess: (next) => {
      if (key) queryClient.setQueryData(["archived-goals", key], next);
    },
  });

  const entries = query.data ?? EMPTY_GOALS;
  const { mutateAsync: saveEntries } = saveMutation;

  const pushArchived = useCallback(
    async (entry: Omit<ArchivedGoalEntry, "id" | "archivedAt">) => {
      const next: ArchivedGoalEntry[] = [
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          objective: entry.objective,
          status: entry.status,
          archivedAt: new Date().toISOString(),
        },
        ...entries,
      ];
      await saveEntries(next);
    },
    [entries, saveEntries],
  );

  const removeArchived = useCallback(
    async (id: string) => {
      await saveEntries(entries.filter((item) => item.id !== id));
    },
    [entries, saveEntries],
  );

  return {
    entries,
    pending: saveMutation.isPending,
    pushArchived,
    removeArchived,
  };
}
