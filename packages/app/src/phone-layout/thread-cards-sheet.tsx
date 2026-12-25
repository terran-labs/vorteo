import { useCallback, useId, useMemo, useState, type ReactNode } from "react";
import { PortalHost } from "@gorhom/portal";
import { useTranslation } from "react-i18next";
import { CardColumn } from "@/agent-stream/columns/card-column";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { useSheetPaneBridge, useSheetPaneHostIfAny } from "@/screens/workspace/sheet-pane";
import { SupportingCardsContext } from "@/screens/workspace/supporting-cards-context";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { PhoneThreadSheetProvider, usePhoneLayout } from "./hooks";

export function PhoneThreadCardsSheet({
  serverId,
  tab,
  focused,
  children,
}: {
  serverId: string;
  tab: WorkspaceTabDescriptor | null;
  focused: boolean;
  children: ReactNode;
}) {
  const enabled = usePhoneLayout();
  const sheetPaneHost = useSheetPaneHostIfAny();
  const target = tab?.target;
  const canOpen = enabled && sheetPaneHost && focused;
  const activeAgentId = canOpen && target?.kind === "agent" ? target.agentId : null;
  const threadKey = activeAgentId === null ? null : JSON.stringify([serverId, activeAgentId]);
  const hostName = `phone-thread-cards-${useId()}`;
  const [selection, setSelection] = useState({ threadKey, open: false });
  if (selection.threadKey !== threadKey) setSelection({ threadKey, open: false });
  const visible = selection.threadKey === threadKey && selection.open;

  const open = useCallback(() => setSelection({ threadKey, open: true }), [threadKey]);
  const close = useCallback(() => {
    setSelection((current) => {
      if (current.threadKey !== threadKey || !current.open) return current;
      return { threadKey, open: false };
    });
  }, [threadKey]);

  const sheet = useMemo(() => {
    if (activeAgentId === null) return null;
    return { serverId, agentId: activeAgentId, open, hostName: visible ? hostName : null };
  }, [activeAgentId, hostName, open, serverId, visible]);

  return (
    <PhoneThreadSheetProvider value={sheet}>
      {children}
      {activeAgentId !== null ? (
        <ThreadCardsDialog
          key={threadKey}
          agentId={activeAgentId}
          hostName={hostName}
          visible={visible}
          onClose={close}
        />
      ) : null}
    </PhoneThreadSheetProvider>
  );
}

function ThreadCardsDialog({
  agentId,
  hostName,
  visible,
  onClose,
}: {
  agentId: string;
  hostName: string;
  visible: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const title = t("settings.appearance.layoutSettings.composer.cards");
  const header = useMemo(() => ({ title }), [title]);
  const host = useMemo(() => ({ agentId, hostName }), [agentId, hostName]);
  const contextBridge = useSheetPaneBridge();
  return (
    <AdaptiveModalSheet
      compactFullScreen
      visible={visible}
      onClose={onClose}
      header={header}
      testID="phone-thread-cards-sheet"
      contextBridge={contextBridge}
    >
      <SupportingCardsContext.Provider value={host}>
        <CardColumn>
          <PortalHost name={hostName} />
        </CardColumn>
      </SupportingCardsContext.Provider>
    </AdaptiveModalSheet>
  );
}
