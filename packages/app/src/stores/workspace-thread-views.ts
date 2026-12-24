import { z } from "zod";
import type { StateStorage } from "zustand/middleware";
import type { WorkspaceLayout } from "./workspace-layout-actions";
import { WorkspaceLayoutStorageSchema } from "./workspace-layout-storage";

/**
 * The tab layouts of the threads the owner is not looking at. Each thread reached from the
 * sidebar has its own view of its workspace; the view on screen lives in the layout store, and
 * the others wait here until the owner returns to them.
 *
 * Saved under its own key so the layout store's strict blob is unchanged: an older interface
 * never reads this key and keeps loading the layout it knows.
 */
export const THREAD_VIEWS_STORAGE_KEY = "workspace-thread-views";

const MAX_VIEWS_PER_WORKSPACE = 24;

const ThreadViewsSchema = z.record(z.string(), z.record(z.string(), WorkspaceLayoutStorageSchema));

export interface ThreadViewStash {
  peek: (workspaceKey: string, agentId: string) => WorkspaceLayout | null;
  put: (workspaceKey: string, agentId: string, layout: WorkspaceLayout) => void;
  drop: (workspaceKey: string, agentId: string) => void;
}

export function createThreadViewStash(storage: StateStorage): ThreadViewStash {
  let views: Record<string, Record<string, WorkspaceLayout>> = {};

  const save = () => {
    void Promise.resolve()
      .then(() => storage.setItem(THREAD_VIEWS_STORAGE_KEY, JSON.stringify(views)))
      .catch(() => {});
  };

  void Promise.resolve()
    .then(() => storage.getItem(THREAD_VIEWS_STORAGE_KEY))
    .then((raw) => {
      const parsed = raw ? ThreadViewsSchema.safeParse(JSON.parse(raw)) : null;
      if (parsed?.success) {
        // Views set aside before the read finished are newer than the saved ones.
        const merged: typeof views = { ...parsed.data };
        for (const [workspaceKey, current] of Object.entries(views)) {
          merged[workspaceKey] = { ...merged[workspaceKey], ...current };
        }
        views = merged;
      }
      return null;
    })
    .catch(() => {});

  return {
    peek: (workspaceKey, agentId) => views[workspaceKey]?.[agentId] ?? null,
    put: (workspaceKey, agentId, layout) => {
      const { [agentId]: _previous, ...rest } = views[workspaceKey] ?? {};
      // Insertion order is recency: the oldest views fall off first.
      const entries = [...Object.entries(rest), [agentId, layout] as const].slice(
        -MAX_VIEWS_PER_WORKSPACE,
      );
      views = { ...views, [workspaceKey]: Object.fromEntries(entries) };
      save();
    },
    drop: (workspaceKey, agentId) => {
      if (!views[workspaceKey]?.[agentId]) return;
      const { [agentId]: _dropped, ...rest } = views[workspaceKey];
      views = { ...views, [workspaceKey]: rest };
      save();
    },
  };
}
