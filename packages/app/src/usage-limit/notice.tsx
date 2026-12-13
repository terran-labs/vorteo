import type { AgentUsageLimitResumeAction } from "@getpaseo/protocol/usage-limit";
import { useMutation } from "@tanstack/react-query";
import { useCallback } from "react";
import { useShallow } from "zustand/shallow";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useReportActionError } from "@/hooks/use-action-error";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { requestProfilePicker } from "@/profile-switch/picker-request";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { isUsageLimitHeld, usageLimitNotice, type UsageLimitActionKind } from "./model";

/** Shown above the composer while the thread waits for its account's usage limit to reset. */
export function UsageLimitNotice({
  serverId,
  agentId,
  queuedCount = 0,
}: {
  serverId: string;
  agentId: string;
  queuedCount?: number;
}) {
  const { supported, hold, archived, provider } = useSessionStore(
    useShallow((state) => {
      const session = state.sessions?.[serverId];
      const agent = session?.agentDetails?.get?.(agentId) ?? session?.agents?.get?.(agentId);
      return {
        supported: session?.serverInfo?.features?.usageLimitResume === true,
        hold: agent?.usageLimitHold,
        archived: agent?.archivedAt != null,
        provider: agent?.provider,
      };
    }),
  );
  const canSwitch = useHostFeature(serverId, "agentProfileSwitch");
  // The card is the one place that says which account ran out: the thread's current account.
  const held = supported && !archived && isUsageLimitHeld(hold);
  const { entries } = useProvidersSnapshot(serverId, { cwd: null, enabled: held });
  const account = entries?.find((entry) => entry.provider === provider)?.label;
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const reportError = useReportActionError();
  const mutation = useMutation({
    mutationFn: async (action: AgentUsageLimitResumeAction) => {
      if (!client || !connected) throw new Error("Reconnect to the host and try again.");
      return client.setAgentUsageLimitResume(agentId, action);
    },
    onError: reportError,
    retry: false,
  });
  const { mutate } = mutation;
  const resumeNow = useCallback(() => mutate("resume_now"), [mutate]);
  const dontResume = useCallback(() => mutate("dont_resume"), [mutate]);
  const switchAccount = useCallback(
    () => requestProfilePicker({ serverId, agentId }),
    [serverId, agentId],
  );
  if (!supported || archived) return null;
  const notice = usageLimitNotice(
    hold,
    { now: new Date() },
    { queuedCount, account, canSwitch, connected },
  );
  if (!notice) return null;
  const pendingAction = mutation.isPending ? mutation.variables : null;
  const onPress: Record<UsageLimitActionKind, () => void> = {
    switch_account: switchAccount,
    dont_resume: dontResume,
    resume_now: resumeNow,
  };
  return (
    <Alert variant="warning" size="sm" description={notice.message} testID="usage-limit-notice">
      {notice.actions.map((action) => {
        const button = ACTION_BUTTONS[action.kind];
        // Switch account only opens the picker; the others wait for the request in flight.
        const busy = action.kind !== "switch_account" && mutation.isPending;
        return (
          <Button
            key={action.kind}
            variant={button.variant}
            size="sm"
            disabled={!action.enabled || busy}
            loading={pendingAction === action.kind}
            onPress={onPress[action.kind]}
            testID={button.testID}
          >
            {button.label}
          </Button>
        );
      })}
    </Alert>
  );
}

const ACTION_BUTTONS: Record<
  UsageLimitActionKind,
  { label: string; variant: "outline" | "ghost" | "secondary"; testID: string }
> = {
  switch_account: {
    label: "Switch account",
    variant: "outline",
    testID: "usage-limit-switch-account",
  },
  dont_resume: {
    label: "Don't resume",
    variant: "ghost",
    testID: "usage-limit-dont-resume",
  },
  resume_now: {
    label: "Resume now",
    variant: "secondary",
    testID: "usage-limit-resume-now",
  },
};
