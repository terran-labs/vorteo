import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import type { PreviewGallery } from "@getpaseo/protocol/previews";
import { isWeb } from "@/constants/platform";
import { useFetchQuery } from "@/data/query";
import { useReportActionError } from "@/hooks/use-action-error";
import AsyncStorage from "@/storage/app-storage";
import { artifactReviewState, refreshArtifactReview } from "./review-state";

interface ArtifactReviewInput {
  serverId: string;
  agentId: string;
  workspaceId: string | undefined;
  gallery: PreviewGallery | undefined;
}

/** Review state belongs to this installation and workspace on the current device. */
export function useArtifactReview({
  serverId,
  agentId,
  workspaceId,
  gallery,
}: ArtifactReviewInput) {
  const scope = workspaceId ? ["workspace", workspaceId] : ["thread", agentId];
  const scopeKey = `artifact-review:${JSON.stringify([serverId, ...scope])}:`;
  const storage = useMemo(() => artifactReviewState(AsyncStorage, scopeKey), [scopeKey]);
  const queryKey = useMemo(() => ["artifact-review", scopeKey], [scopeKey]);
  const queryClient = useQueryClient();
  const reportError = useReportActionError();
  const review = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 0,
    queryKey,
    enabled: gallery !== undefined,
    networkMode: "always",
    queryFn: async () => {
      if (!gallery) throw new Error("Load the artifacts before tracking review.");
      const versionIds = gallery.versions.map((version) => version.id);
      return storage.read({ revision: gallery.revision, versionIds });
    },
  });

  useEffect(() => {
    if (!isWeb) return;
    const update = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(scopeKey)) {
        void refreshArtifactReview(queryClient, queryKey);
      }
    };
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, [queryClient, queryKey, scopeKey]);

  const save = useMutation({
    mutationKey: queryKey,
    networkMode: "always",
    mutationFn: storage.markSeen,
    onSuccess: () => refreshArtifactReview(queryClient, queryKey),
    onError: reportError,
  });

  const { mutate } = save;
  const markSeen = useCallback(
    (versionId: string) => {
      if (queryClient.getQueryData<ReadonlySet<string>>(queryKey)?.has(versionId)) return;
      mutate(versionId);
    },
    [mutate, queryClient, queryKey],
  );
  return { seen: review.data, markSeen };
}
