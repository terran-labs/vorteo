import type { ReactNode } from "react";
import { Square } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { ContextMenuItem } from "@/components/ui/context-menu";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useOpenedOnce } from "@/folders-view/dialogs/use-opened-once";
import { useStopGraphRun } from "@/graph-runs/use-stop-graph-run";
import type { Theme } from "@/styles/theme";
import { ThreadMenuContent, ThreadMenuShell } from "./folder-thread-menu";

const ThemedSquare = withUnistyles(Square);
const stopIcon = (
  <ThemedSquare size={14} uniProps={(theme: Theme) => ({ color: theme.colors.foregroundMuted })} />
);

interface GraphRunMenuInput {
  serverId: string;
  runId: string;
  title: string;
}

function StopRunItem({
  surface,
  serverId,
  runId,
  title,
}: GraphRunMenuInput & { surface: "context" | "dropdown" }) {
  const { t } = useTranslation();
  const stop = useStopGraphRun({ serverId, runId, name: title });
  const Item = surface === "context" ? ContextMenuItem : DropdownMenuItem;
  return (
    <Item destructive leading={stopIcon} onSelect={stop} testID={`folder-graph-run-stop-${runId}`}>
      {t("graphRuns.stop.action")}
    </Item>
  );
}

/** The ⋮ menu on a run's row. A run can only be stopped, so an ended one has no menu. */
export function GraphRunMenu({
  open,
  onOpenChange,
  ...run
}: GraphRunMenuInput & { open: boolean; onOpenChange: (open: boolean) => void }): ReactNode {
  const opened = useOpenedOnce(open);
  return (
    <ThreadMenuShell threadId={run.runId} open={open} onOpenChange={onOpenChange}>
      {opened ? (
        <ThreadMenuContent threadId={run.runId} width={200}>
          <StopRunItem {...run} surface="dropdown" />
        </ThreadMenuContent>
      ) : null}
    </ThreadMenuShell>
  );
}

/** The same menu on a right click or a long press. */
export function GraphRunContextMenuBody(run: GraphRunMenuInput): ReactNode {
  return <StopRunItem {...run} surface="context" />;
}
