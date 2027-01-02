import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import { useCardDisclosure } from "@/agent-stream/use-card-disclosure";
import type { AgentJournalEntry } from "@getpaseo/protocol/agent-journal";
import AsyncStorage from "@/storage/app-storage";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useFetchQuery } from "@/data/query";
import { Button } from "@/components/ui/button";
import { useToast } from "@/contexts/toast-context";
import {
  journalViewKey,
  latestJournalSequence,
  parseClearedThrough,
  visibleJournalEntries,
} from "./view-state";
import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { useSessionStore } from "@/stores/session-store";
import { TaskCard, TaskCardHeader, TaskCardAction } from "@/agent-stream/task-card";
import { taskCardStyles } from "@/agent-stream/task-card-styles";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { CardDisclosure } from "@/agent-stream/card-disclosure";
import { CardTriageStrip, type CardHeaderSummary } from "@/agent-stream/card-triage-strip";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Archive, ChevronDown, ChevronRight, RotateCcw } from "lucide-react-native";
import type { Theme } from "@/styles/theme";
import { useIsDockedChrome } from "@/appearance/shape";
import { useVortonTouch } from "@/vorton-touch";
import { useAppActivelyVisible } from "@/hooks/use-app-visible";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useSeenEntries } from "./use-seen-entries";
import { useVisibleEntries } from "./use-visible-entries";
import { JournalRow } from "./row";
import { JournalHeaderSpark } from "./spark";

export function JournalCard({ serverId, agentId }: { serverId: string; agentId: string }) {
  const { supported, entries } = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      const agent = session?.agentDetails.get(agentId) ?? session?.agents.get(agentId);
      return {
        supported: session?.serverInfo?.features?.agentJournal === true,
        entries: agent?.journal,
      };
    }),
  );
  if (!supported || !entries?.length) return null;
  return (
    <JournalContent
      key={JSON.stringify([serverId, agentId])}
      serverId={serverId}
      agentId={agentId}
      entries={entries}
    />
  );
}

function JournalContent({
  serverId,
  agentId,
  entries,
}: {
  serverId: string;
  agentId: string;
  entries: AgentJournalEntry[];
}) {
  const [expanded, setExpanded] = useCardDisclosure("journal");
  const toggle = useCallback(() => setExpanded((value) => !value), [setExpanded]);
  const touch = useVortonTouch();
  const buttonSize = touch ? "md" : "sm";
  const storageKey = journalViewKey(serverId, agentId);
  const queryKey = ["journal-view", storageKey];
  const queryClient = useQueryClient();
  const toast = useToast();
  const cleared = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 0,
    queryKey,
    queryFn: async () => parseClearedThrough(await AsyncStorage.getItem(storageKey)),
  });
  const changeView = useMutation({
    mutationFn: async (view: { key: string; sequence: number }) => {
      await AsyncStorage.setItem(view.key, String(view.sequence));
      return view;
    },
    onSuccess: (view) => queryClient.setQueryData(["journal-view", view.key], view.sequence),
    onError: () => toast.error("Could not save the journal view. Please try again."),
  });
  const { mutate } = changeView;
  const [archivedOpen, setArchivedOpen] = useState(false);
  const toggleArchived = useCallback(() => setArchivedOpen((v) => !v), []);
  const showHistory = useCallback(() => {
    setArchivedOpen(false);
    mutate({ key: storageKey, sequence: 0 });
  }, [mutate, storageKey]);
  const clearJournal = useCallback(() => {
    setArchivedOpen(false);
    mutate({ key: storageKey, sequence: latestJournalSequence(entries) });
  }, [mutate, storageKey, entries]);
  const clearedThrough = cleared.data ?? 0;
  const visibleEntries = visibleJournalEntries(entries, clearedThrough);
  const archivedEntries = useMemo(
    () => entries.filter((entry) => entry.sequence <= clearedThrough),
    [entries, clearedThrough],
  );
  const count = visibleEntries.length;
  const seenState = useSeenEntries(serverId, agentId);
  const appVisible = useAppActivelyVisible();
  const panelActive = useRetainedPanelActive();
  const activelyViewed = appVisible && panelActive;
  const trackingEnabled = expanded && activelyViewed && seenState.canTrack;
  const unreadEntries = visibleEntries.filter((entry) => !seenState.seen.has(entry.id));
  const unreadCount = unreadEntries.length;
  const { timestamps, viewport } = useVisibleEntries({
    enabled: trackingEnabled && unreadCount > 0,
    entryIds: JSON.stringify(visibleEntries.map((entry) => entry.id)),
    onSeen: seenState.markSeen,
  });
  const hiddenCount = entries.length - count;
  const badge = useMemo(
    () =>
      count > 0 ? (
        <JournalCount count={count} unread={unreadCount} ready={seenState.ready} />
      ) : null,
    [count, seenState.ready, unreadCount],
  );
  const archivedA11yState = useMemo(() => ({ expanded: archivedOpen }), [archivedOpen]);
  const notice = useMemo(
    () => <JournalSeenError failed={seenState.failed} onRetry={seenState.retry} />,
    [seenState.failed, seenState.retry],
  );
  return (
    <TaskCard
      flushBody
      testID="agent-journal-card"
      bodyVisible={expanded}
      bodyRef={viewport}
      notice={notice}
    >
      <TaskCardHeader>
        <CardDisclosure
          icon={HEADING_ICON}
          title="Journal"
          expanded={expanded}
          onPress={toggle}
          triage={badge}
          testID="agent-journal-toggle"
        />
        <JournalViewAction
          count={count}
          disabled={cleared.isPending || cleared.isError || changeView.isPending}
          onClear={clearJournal}
          onShowHistory={showHistory}
        />
      </TaskCardHeader>
      {expanded && count === 0 ? (
        <Text style={[styles.empty, taskCardStyles.proseInset]}>
          All journal entries are archived below. New entries will appear here.
        </Text>
      ) : null}
      {expanded ? (
        <View>
          {visibleEntries.map((entry, index) => (
            <JournalRow
              key={entry.id}
              entry={entry}
              first={index === 0}
              last={index === count - 1}
              ready={seenState.ready}
              seen={seenState.seen.has(entry.id)}
              timestamps={timestamps}
              animate={activelyViewed}
            />
          ))}
        </View>
      ) : null}
      {expanded && hiddenCount > 0 ? (
        <View style={styles.archivedSection} testID="journal-archived-section">
          <View style={styles.archivedHeader}>
            <PressHighlight
              onPress={toggleArchived}
              style={styles.archivedToggle}
              accessibilityRole="button"
              accessibilityLabel={`Archived (${hiddenCount})`}
              accessibilityState={archivedA11yState}
              aria-expanded={archivedOpen}
              testID="journal-archived-fold"
            >
              {archivedOpen ? (
                <ThemedChevronDown size={14} uniProps={mutedIcon} />
              ) : (
                <ThemedChevronRight size={14} uniProps={mutedIcon} />
              )}
              <Text style={styles.archivedTitle}>{`Archived (${hiddenCount})`}</Text>
            </PressHighlight>
            {archivedOpen ? (
              <Button
                variant="ghost"
                size={buttonSize}
                style={touch ? styles.touchAction : undefined}
                disabled={changeView.isPending}
                leftIcon={RotateCcw}
                testID="journal-show-history"
                onPress={showHistory}
              >
                Restore all
              </Button>
            ) : null}
          </View>
          {archivedOpen ? (
            <View>
              {archivedEntries.map((entry, index) => (
                <JournalRow
                  key={entry.id}
                  entry={entry}
                  first={index === 0}
                  last={index === archivedEntries.length - 1}
                  ready={seenState.ready}
                  seen
                  timestamps={timestamps}
                  animate={false}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </TaskCard>
  );
}

function JournalSeenError({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  const touch = useVortonTouch();
  if (!failed) return null;
  return (
    <View style={styles.readError}>
      <Text style={[styles.empty, taskCardStyles.proseInset]}>
        Could not save or load seen entries on this device.
      </Text>
      <Button
        variant="ghost"
        size={touch ? "md" : "sm"}
        style={touch ? styles.touchAction : undefined}
        onPress={onRetry}
      >
        Retry
      </Button>
    </View>
  );
}

function JournalViewAction({
  count,
  disabled,
  onClear,
  onShowHistory,
}: {
  count: number;
  disabled: boolean;
  onClear: () => void;
  onShowHistory: () => void;
}) {
  return (
    <TaskCardAction
      disabled={disabled}
      accessibilityLabel={count ? "Archive journal" : "Restore archived journal"}
      accessibilityHint={
        count
          ? "Moves current journal entries into the collapsed Archived section on this device."
          : "Restores archived journal entries into the main list."
      }
      iconOnly
      leftIcon={count ? Archive : RotateCcw}
      testID={count ? "journal-archive" : "journal-restore-all"}
      onPress={count ? onClear : onShowHistory}
    />
  );
}

function JournalCount({ count, unread, ready }: { count: number; unread: number; ready: boolean }) {
  const docked = useIsDockedChrome();
  const summary = useMemo<CardHeaderSummary>(() => {
    if (count === 0) return { pills: [], accessibilityLabel: "0 journal entries" };
    if (ready && unread > 0) {
      return {
        pills: [
          {
            tone: "attention",
            mark: null,
            leadingIcon: <JournalHeaderSpark />,
            label: `${unread} unread`,
            narrowLabel: docked ? `${unread} unread` : String(unread),
            accessibilityLabel: `${unread} unread of ${count} journal entries`,
            testID: "journal-unread-count",
          },
        ],
        accessibilityLabel: `${unread} unread of ${count} journal entries`,
      };
    }
    return {
      pills: [
        {
          tone: "quiet",
          mark: null,
          label: String(count),
          accessibilityLabel: `${count} journal entries`,
        },
      ],
      accessibilityLabel: `${count} journal entries`,
    };
  }, [count, docked, ready, unread]);
  return <CardTriageStrip summary={summary} />;
}

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const styles = StyleSheet.create((theme) => ({
  touchAction: { minHeight: CONTROL_HEIGHTS.md.xs },
  readError: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  empty: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    padding: theme.spacing[2],
  },
  archivedSection: {
    marginTop: theme.spacing[1],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.divider,
  },
  archivedHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  archivedToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 4,
  },
  archivedTitle: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));

const HEADING_ICON = <TaskCardIcon kind="journal" />;
