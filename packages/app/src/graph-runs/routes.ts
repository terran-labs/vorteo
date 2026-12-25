import { router } from "expo-router";

const RUN_PATH = /^\/h\/([^/]+)\/run\/([^/?#]+)/;

/** The page with one run's drawing. */
export function openGraphRun({ serverId, runId }: { serverId: string; runId: string }): void {
  router.navigate({ pathname: "/h/[serverId]/run/[runId]", params: { serverId, runId } });
}

/** The run whose drawing is on screen, or null. */
export function parseGraphRunPath(pathname: string): { serverId: string; runId: string } | null {
  const [, serverId, runId] = RUN_PATH.exec(pathname) ?? [];
  if (!serverId || !runId) return null;
  try {
    return { serverId: decodeURIComponent(serverId), runId: decodeURIComponent(runId) };
  } catch {
    return null;
  }
}
