import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ProfileLibrary } from "@getpaseo/protocol/agent-profile";
import type { InstallationProfilesSnapshot } from "@getpaseo/protocol/execution-installation";
import { useFetchQuery } from "@/data/query";
import { pollingInterval } from "@/runtime/polling";
import { useOwnerAccess } from "./owner-access";
import { readExecutionInstallation } from "./policy";

export {
  PROFILE_LIBRARY_HEADER,
  ProfileLibraryChanged,
  ProfileLibraryRefused,
  ProfileLibraryUnavailable,
  requestProfileLibrary,
  type DeletionImpact,
} from "./profile-library-request";
import {
  commitProfileDeletion,
  previewProfileDeletion,
  ProfileLibraryChanged,
  ProfileLibraryUnavailable,
  requestProfileLibrary,
  type DeletionImpact,
} from "./profile-library-request";

/**
 * The installation's shared profile list. `library` is undefined when the coordinator
 * predates it; the caller then shows the per-provider profile settings as before.
 */
export function useProfileLibrary() {
  const owner = useOwnerAccess();
  const installation = readExecutionInstallation();
  const queryClient = useQueryClient();
  const key = ["installation-profile-library", installation?.installationId];
  const query = useFetchQuery({
    queryKey: key,
    queryFn: () => requestProfileLibrary(),
    enabled: installation !== null && owner.status === "unlocked",
    refetchInterval: pollingInterval({ activeMs: 5000, idleMs: 60_000 }),
    retry: false,
    dataShape: "value",
    staleTimeMs: 5000,
  });
  const installationId = installation?.installationId;
  const write = useCallback(
    async (operation: () => Promise<InstallationProfilesSnapshot>) => {
      // A poll that left before this save must not land after it and put the older list back.
      await queryClient.cancelQueries({
        queryKey: ["installation-profile-library", installationId],
      });
      try {
        const saved = await operation();
        queryClient.setQueryData(["installation-profile-library", installationId], saved);
        queryClient.setQueryData(["installation-profiles", installationId], saved);
        return saved;
      } catch (error) {
        if (error instanceof ProfileLibraryChanged || error instanceof ProfileLibraryUnavailable) {
          await queryClient.invalidateQueries({
            queryKey: ["installation-profile-library", installationId],
          });
        }
        throw error;
      }
    },
    [queryClient, installationId],
  );
  const save = useCallback(
    (expectedRevision: number, library: ProfileLibrary, preserveWorkerSettings = false) =>
      write(() =>
        requestProfileLibrary({
          expectedRevision,
          library,
          ...(preserveWorkerSettings ? { preserveWorkerSettings: true as const } : {}),
        }),
      ),
    [write],
  );
  const canUnlink = query.data?.profileUnlink === true && owner.status === "unlocked";
  const unlink = useMemo(() => {
    if (!canUnlink) return undefined;
    return {
      preview: async (id: string, revision: number): Promise<DeletionImpact> => {
        try {
          return await previewProfileDeletion(id, revision);
        } catch (error) {
          if (
            error instanceof ProfileLibraryChanged ||
            error instanceof ProfileLibraryUnavailable
          ) {
            await queryClient.invalidateQueries({
              queryKey: ["installation-profile-library", installationId],
            });
          }
          throw error;
        }
      },
      remove: (impact: DeletionImpact) => write(() => commitProfileDeletion(impact)),
    };
  }, [canUnlink, queryClient, installationId, write]);
  return {
    unlink,
    ...query,
    installation,
    library: query.data?.profileLibrary,
    revision: query.data?.revision,
    save,
  };
}
