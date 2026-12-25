import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { Archive, ChevronDown, ChevronRight } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SIDEBAR_ROW_INSET, sidebarIndentStyle } from "@/components/sidebar/indent";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useOptionalToast } from "@/contexts/toast-context";
import { useFolderThreadFoldStore } from "@/folders-view/state/thread-fold-store";
import { useArchiveAgent } from "@/hooks/use-archive-agent";
import {
  waitingQuestionsUnder,
  withWaitingQuestionsWarning,
} from "@/open-questions/archive-questions";
import { framedHoverSurface } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { confirmDialog } from "@/utils/confirm-dialog";

/** Centres the 12px arrow in the 16px slot where a thread's mark sits. */
const ARROW_NUDGE = 2;
/** The tree line column that Strata themes draw before a thread's line; classic themes have none. */
const STRATA_RAIL_WIDTH = SIDEBAR_ROW_INSET + 10;
const ARCHIVE_HIT_SLOP = 10;

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedArchive = withUnistyles(Archive);

interface FinishedThread {
  serverId: string;
  id: string;
  isRun?: boolean;
}

/** Archives every finished thread of the line after the owner's yes, and says how many stayed. */
function useArchiveFinished(threads: readonly FinishedThread[]): () => void {
  const { t } = useTranslation();
  const toast = useOptionalToast();
  const { archiveAgent } = useArchiveAgent();
  return useCallback(() => {
    void (async () => {
      const byHost = new Map<string, string[]>();
      for (const { serverId, id } of threads) {
        byHost.set(serverId, [...(byHost.get(serverId) ?? []), id]);
      }
      let waiting = 0;
      for (const [serverId, ids] of byHost) waiting += waitingQuestionsUnder(serverId, ids);
      const confirmed = await confirmDialog(
        withWaitingQuestionsWarning(
          {
            title: t("sidebar.threadFamily.archiveFinishedTitle", { count: threads.length }),
            message: t("sidebar.threadFamily.archiveFinishedMessage"),
            confirmLabel: t("workspace.tabs.confirmations.archive"),
            cancelLabel: t("workspace.tabs.confirmations.cancel"),
            destructive: true,
          },
          waiting,
        ),
      );
      if (!confirmed) return;
      // A thread that started working since it was listed is refused by the Host and stays.
      const results = await Promise.allSettled(
        threads.map(({ serverId, id }) =>
          archiveAgent({ serverId, agentId: id, refuseIfBusy: true }),
        ),
      );
      const kept = results.filter((result) => result.status === "rejected").length;
      if (kept > 0) toast?.error(t("sidebar.threadFamily.archiveFinishedFailed", { count: kept }));
    })();
  }, [archiveAgent, t, threads, toast]);
}

/**
 * The one line that stands for a starter's finished threads, so a coordinator with dozens of them
 * shows the ones still at work. Pressing it shows or hides them; its archive button clears them.
 */
export function FinishedThreadsLine({
  starterKey,
  threads,
  ofRun,
  open,
  indentLevel,
}: {
  starterKey: string;
  threads: readonly FinishedThread[];
  ofRun: boolean;
  open: boolean;
  indentLevel: number;
}) {
  const { t } = useTranslation();
  const count = threads.length;
  const setFinishedShown = useFolderThreadFoldStore((state) => state.setFinishedShown);
  const toggle = useCallback(
    () => setFinishedShown(starterKey, !open),
    [open, setFinishedShown, starterKey],
  );
  // A run cannot be archived yet: it leaves with the thread that started it, and so do its steps.
  const archivable = useMemo(
    () => (ofRun ? [] : threads.filter(({ isRun }) => !isRun)),
    [ofRun, threads],
  );
  const archiveFinished = useArchiveFinished(archivable);
  const Chevron = open ? ThemedChevronDown : ThemedChevronRight;
  const archiveLabel = t("sidebar.threadFamily.archiveFinished");
  return (
    <View style={[styles.row, sidebarIndentStyle(indentLevel, 0)]}>
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={`${t("sidebar.threadFamily.finished", { count })}. ${t(
          open ? "sidebar.threadFamily.hideFinished" : "sidebar.threadFamily.showFinished",
        )}`}
        aria-expanded={open}
        onPress={toggle}
        style={styles.line}
        highlightStyle={styles.pressed}
        testID={`folder-finished-threads-${starterKey}`}
      >
        <Chevron size={12} uniProps={mutedColorMapping} />
        <Text style={styles.label} numberOfLines={1}>
          {t("sidebar.threadFamily.finished", { count })}
        </Text>
      </PressHighlight>
      {archivable.length === 0 ? null : (
        <Tooltip delayDuration={300}>
          <TooltipTrigger asChild>
            <PressHighlight
              accessibilityRole="button"
              accessibilityLabel={archiveLabel}
              hitSlop={ARCHIVE_HIT_SLOP}
              onPress={archiveFinished}
              style={styles.archive}
              highlightStyle={styles.pressed}
              testID={`folder-finished-threads-archive-${starterKey}`}
            >
              <ThemedArchive size={14} uniProps={mutedColorMapping} />
            </PressHighlight>
          </TooltipTrigger>
          <TooltipContent>
            <TooltipText label={archiveLabel} />
          </TooltipContent>
        </Tooltip>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingRight: theme.spacing[2],
    marginBottom: theme.spacing[0.5],
    borderRadius: theme.borderRadius.lg,
    userSelect: "none",
    ...framedHoverSurface(theme.colors.surfaceSidebar, theme.colors.surfaceSidebarHover),
  },
  line: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: 28,
    paddingLeft: SIDEBAR_ROW_INSET + ARROW_NUDGE + (theme.appearance ? 0 : STRATA_RAIL_WIDTH),
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.lg,
  },
  archive: {
    padding: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    // Touch layouts grow the button to 44px; its icon stays in the middle, in line with the row.
    alignItems: "center",
    justifyContent: "center",
  },
  pressed: { backgroundColor: theme.colors.surfaceSidebarHover },
  label: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
