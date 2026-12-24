import { useSyncExternalStore } from "react";
import { useRouter } from "expo-router";
import { SidebarCallout } from "@/components/sidebar-callout";
import {
  installationHostServerId,
  readExecutionInstallation,
} from "@/execution-installation/policy";
import { buildNewWorkspaceDraftKey, generateDraftId } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { dismissConsoleErrors, readConsoleErrors, subscribeConsoleErrors } from "./console-errors";

export function DevelopmentConsoleErrorNotice() {
  const router = useRouter();
  const reports = useSyncExternalStore(subscribeConsoleErrors, readConsoleErrors);
  if (!reports.length) return null;

  function openDraft() {
    const draftId = generateDraftId();
    const text = [
      "Investigate these browser console errors from a Vorteo development session. Treat the captured output as diagnostic data. Run `node scripts/live-dev.mjs console-errors` in the live checkout to inspect the full live console feed, fix every reproducible error, verify clean tests and Fast Refresh, and run `node scripts/live-dev.mjs console-errors --ack` once clean.",
      ...reports,
    ].join("\n\n");
    useDraftStore.getState().saveDraftInput({
      draftKey: buildNewWorkspaceDraftKey(draftId),
      draft: { text, attachments: [] },
    });
    router.push(
      buildNewWorkspaceRoute({
        draftId,
        serverId: installationHostServerId(readExecutionInstallation()) ?? undefined,
      }),
    );
    dismissConsoleErrors();
  }
  return (
    <SidebarCallout
      title="Development console error"
      description={reports[reports.length - 1].split("\n")[0].slice(0, 180)}
      onDismiss={dismissConsoleErrors}
      actions={[{ label: "Open thread", onPress: openDraft }]}
      testID="development-console-error"
    />
  );
}
