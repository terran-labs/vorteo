import { isDemoSession } from "@/demo/mode";
import { isIsolatedDemoPreview } from "@/demo/preview";
import { resolveBuildCommit } from "@/utils/web-build-metadata";
import { useCallback } from "react";
import { useStore } from "zustand";
import { manualUpdateCheck } from "./manual-check";
import { useFetchQuery } from "@/data/query";

import { checkVortonUpdate } from "./check";

export const VORTON_BUILD_COMMIT = resolveBuildCommit();
const updatesEnabled = !isDemoSession() && !isIsolatedDemoPreview && VORTON_BUILD_COMMIT !== null;
const CHECK_INTERVAL = 30 * 60 * 1000;

export function useVortonUpdate() {
  const feedback = useStore(manualUpdateCheck.store);
  const query = useFetchQuery({
    dataShape: "value",
    queryKey: ["vorton-update", VORTON_BUILD_COMMIT],
    queryFn: ({ signal }) => {
      if (!VORTON_BUILD_COMMIT) throw new Error("This build has no source commit.");
      return checkVortonUpdate(VORTON_BUILD_COMMIT, signal);
    },
    enabled: updatesEnabled,
    staleTimeMs: CHECK_INTERVAL,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: false,
  });
  const { refetch } = query;
  const checkNow = useCallback(() => {
    if (!updatesEnabled) return;
    void manualUpdateCheck.check(async () => {
      const result = await refetch({ cancelRefetch: false });
      if (result.error) throw result.error;
      if (!result.data) throw new Error("Update check returned no result.");
      return result.data;
    });
  }, [refetch]);
  return { ...query, checkNow, feedback };
}
