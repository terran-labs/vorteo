import { useCallback, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { AdaptiveRenameModal } from "@/components/rename-modal";
import { useRowRenameDoubleClick } from "@/components/sidebar/workspace-rename-press";
import { AgentTitleSuggestions } from "@/components/workspace-title-suggestions";
import { useSessionStore } from "@/stores/session-store";
import { useIsClassicTheme } from "@/styles/use-is-classic-theme";

/**
 * Double-clicking a thread's line renames the thread, on the classic themes. Returns the ref for
 * the element that holds the line and the dialog to draw beside it.
 */
export function useThreadRename({
  serverId,
  agentId,
  title,
  enabled,
}: {
  serverId: string;
  agentId: string;
  /** The thread's own title, empty while it has none. */
  title: string;
  /** False for a row that is not a thread. */
  enabled: boolean;
}): { ref: (node: unknown) => void; dialog: ReactNode } {
  const { t } = useTranslation();
  const classic = useIsClassicTheme();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const show = useCallback(() => setOpen(true), []);
  const close = useCallback(() => setOpen(false), []);
  const ref = useRowRenameDoubleClick({ enabled: enabled && classic, onRename: show });
  const submit = useCallback(
    async (next: string) => {
      const client = useSessionStore.getState().sessions[serverId]?.client;
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      await client.updateAgent(agentId, { name: next.trim() });
      void queryClient.invalidateQueries({ queryKey: ["sidebarAgentsList", serverId] });
      void queryClient.invalidateQueries({ queryKey: ["allAgents", serverId] });
    },
    [agentId, queryClient, serverId, t],
  );
  const renderSuggestions = useCallback(
    (select: (value: string) => void, disabled: boolean) => (
      <AgentTitleSuggestions
        serverId={serverId}
        agentId={agentId}
        onSelect={select}
        disabled={disabled}
        onOpenSettings={close}
      />
    ),
    [agentId, close, serverId],
  );
  const dialog = open ? (
    <AdaptiveRenameModal
      visible
      title={t("workspace.tabs.menu.renameAgent")}
      initialValue={title}
      submitLabel={t("workspace.tabs.menu.rename")}
      maxLength={200}
      onClose={close}
      onSubmit={submit}
      testID={`folder-thread-rename-modal-${agentId}`}
      renderSuggestions={renderSuggestions}
    />
  ) : null;
  return { ref, dialog };
}
