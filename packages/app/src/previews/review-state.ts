import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { parseSeenEntries } from "@/journal/seen-state";

interface ArtifactReviewStorage {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  getAllKeys: () => Promise<readonly string[]>;
}

interface ArtifactReviewGallery {
  revision: number;
  versionIds: readonly string[];
}

export function artifactReviewState(storage: ArtifactReviewStorage, scopeKey: string) {
  const baselinePrefix = `${scopeKey}baseline:`;
  const seenPrefix = `${scopeKey}seen:`;
  return {
    async read({ revision, versionIds }: ArtifactReviewGallery): Promise<ReadonlySet<string>> {
      let keys = await storage.getAllKeys();
      if (!keys.some((key) => key.startsWith(baselinePrefix))) {
        // Competing first reads write separate candidates so the later snapshot cannot overwrite
        // the earlier one. The gallery revision orders the candidates without a device clock.
        await storage.setItem(`${baselinePrefix}${revision}`, JSON.stringify(versionIds));
        keys = await storage.getAllKeys();
      }

      let baselineKey: string | undefined;
      let firstRevision = Infinity;
      for (const key of keys) {
        if (!key.startsWith(baselinePrefix)) continue;
        const candidateRevision = Number(key.slice(baselinePrefix.length));
        if (candidateRevision < firstRevision) {
          baselineKey = key;
          firstRevision = candidateRevision;
        }
      }
      const stored = baselineKey ? await storage.getItem(baselineKey) : null;
      const baseline = parseSeenEntries(stored);
      const seen = keys
        .filter((key) => key.startsWith(seenPrefix))
        .map((key) => key.slice(seenPrefix.length));
      return new Set([...baseline, ...seen]);
    },
    markSeen(versionId: string): Promise<void> {
      // Independent writes preserve both reviews when tabs open different artifacts at once.
      return storage.setItem(`${seenPrefix}${versionId}`, "1");
    },
  };
}

export async function refreshArtifactReview(queryClient: QueryClient, queryKey: QueryKey) {
  const query = { queryKey, exact: true };
  // Invalidating an initial fetch alone reuses it, even if it read storage before the save.
  await queryClient.cancelQueries(query);
  await queryClient.invalidateQueries(query);
}
