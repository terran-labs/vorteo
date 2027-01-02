import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  BookOpen,
  ChartPie,
  Images,
  MessageCircleQuestion,
  PanelRight,
  Users,
} from "lucide-react-native";
import { getUsagePercentage } from "@/components/context-window-meter.utils";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { usePendingArchiveAgentKeys } from "@/hooks/use-archive-agent";
import { openQuestionCount } from "@/open-questions/model";
import { groupByLineage, scopeVersions } from "@/previews/model";
import { useArtifactReview } from "@/previews/use-artifact-review";
import { usePreviewsGallery, usePreviewsSupported } from "@/previews/use-previews";
import { effectiveHostFeatures } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import { usePanelStore } from "@/stores/panel-store";
import type { SupportingCardKind } from "@/stores/panel-store/state";
import { countActiveSubagentsForParent } from "@/subagents/select";
import { showStartedThreads } from "@/subagents/threads-strip";
import { checklistProgress } from "@/task-checklist/progress";
import { ChecklistProgressFlower } from "@/task-checklist/progress-flower";
import type { Theme } from "@/styles/theme";
import { usePhoneThreadSheetFor, type PhoneThreadSheet } from "./hooks";
import {
  resolvePhoneMicroCards,
  showsPlainThreadDoor,
  type PhoneMicroCard,
  type PhoneMicroCardTone,
  type PhoneThreadSignals,
} from "./model";

/** Unfold the card a micro card points at, then show the sheet that holds it. */
function openThreadSheetAt(sheet: PhoneThreadSheet, card: SupportingCardKind | null) {
  if (card) usePanelStore.getState().setSupportingCardExpanded(card, true, "sidebar");
  sheet.open();
}

function useThreadArtifactCounts(serverId: string, agentId: string) {
  const supported = usePreviewsSupported(serverId);
  const gallery = usePreviewsGallery(serverId, agentId, supported).data;
  const workspaceId = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agentDetails.get(agentId) ?? session?.agents.get(agentId);
    return agent?.workspaceId;
  });
  const review = useArtifactReview({
    serverId,
    agentId,
    workspaceId: gallery?.versions[0]?.workspaceId ?? workspaceId,
    gallery,
  });
  return useMemo(() => {
    if (!gallery) return { total: 0, unseen: 0 };
    const artifacts = gallery.versions.filter((version) => version.kind !== "url");
    const lineages = groupByLineage(scopeVersions(artifacts, "thread", agentId)).filter(
      (lineage) => !lineage.newest.archivedAt,
    );
    const seen = review.seen;
    const unseen = seen ? lineages.filter((lineage) => !seen.has(lineage.newest.id)).length : 0;
    return { total: lineages.length, unseen };
  }, [agentId, gallery, review.seen]);
}

/** What the thread's own cards report, read from the same stores those cards read. */
export function usePhoneThreadSignals(serverId: string, agentId: string): PhoneThreadSignals {
  const questions = useSessionStore((state) => {
    const session = state.sessions[serverId];
    if (effectiveHostFeatures(session)?.agentQuestions !== true) return undefined;
    const agent = session.agentDetails.get(agentId) ?? session.agents.get(agentId);
    return agent?.questions;
  });
  const tasks = useSessionStore((state) => {
    const session = state.sessions[serverId];
    if (effectiveHostFeatures(session)?.agentTaskSnapshots) {
      return session.agents.get(agentId)?.tasks;
    }
    // COMPAT (2026-10): older daemons expose checklists only through loaded timeline events.
    return session?.agentTasks.get(agentId);
  });
  const pendingArchive = usePendingArchiveAgentKeys();
  const liveSubagents = useSessionStore((state) =>
    countActiveSubagentsForParent(state, { serverId, parentAgentId: agentId }, pendingArchive),
  );
  const hasJournal = useSessionStore((state) => {
    const session = state.sessions[serverId];
    if (effectiveHostFeatures(session)?.agentJournal !== true) return false;
    const agent = session.agentDetails.get(agentId) ?? session.agents.get(agentId);
    return Boolean(agent?.journal?.length);
  });
  const contextPercent = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const usage = (session?.agents.get(agentId) ?? session?.agentDetails.get(agentId))?.lastUsage;
    const max = usage?.contextWindowMaxTokens ?? null;
    const used = usage?.contextWindowUsedTokens ?? null;
    if (max === null || used === null) return null;
    const percentage = getUsagePercentage(max, used);
    return percentage === null ? null : Math.round(percentage);
  });
  const artifacts = useThreadArtifactCounts(serverId, agentId);
  return useMemo(() => {
    const openQuestions = openQuestionCount(questions);
    const hasAnsweredQuestions = questions?.some((question) => question.status === "answered");
    return {
      openQuestions,
      hasQuestions: openQuestions > 0 || hasAnsweredQuestions === true,
      newArtifacts: artifacts.unseen,
      totalArtifacts: artifacts.total,
      liveSubagents,
      tasks: tasks?.length ? checklistProgress(tasks) : null,
      hasJournal,
      contextPercent,
    };
  }, [
    artifacts.total,
    artifacts.unseen,
    contextPercent,
    hasJournal,
    liveSubagents,
    questions,
    tasks,
  ]);
}

const ThemedQuestion = withUnistyles(MessageCircleQuestion);
const ThemedImages = withUnistyles(Images);
const ThemedUsers = withUnistyles(Users);
const ThemedJournal = withUnistyles(BookOpen);
const ThemedContext = withUnistyles(ChartPie);
const ThemedPanelRight = withUnistyles(PanelRight);

const warningIcon = (theme: Theme) => ({ color: theme.colors.statusWarning });
const reviewIcon = (theme: Theme) => ({ color: theme.colors.statusSuccess });
const calmIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const TONE_ICON: Record<PhoneMicroCardTone, (theme: Theme) => { color: string }> = {
  "needs-you": warningIcon,
  review: reviewIcon,
  calm: calmIcon,
};

/** Each micro card draws the icon its card draws on desktop and in the sheet. */
function MicroCardGlyph({ card, signals }: { card: PhoneMicroCard; signals: PhoneThreadSignals }) {
  const color = TONE_ICON[card.tone];
  switch (card.id) {
    case "questions":
      return <ThemedQuestion size={14} uniProps={color} />;
    case "artifacts":
      return <ThemedImages size={14} uniProps={color} />;
    case "subagents":
      return <ThemedUsers size={14} uniProps={color} />;
    case "journal":
      return <ThemedJournal size={14} uniProps={color} />;
    case "context":
      return <ThemedContext size={14} uniProps={color} />;
    case "tasks":
      return signals.tasks ? (
        <ChecklistProgressFlower {...signals.tasks} size={14} tooltip={false} />
      ) : null;
  }
}

function MicroCard({
  card,
  signals,
  onOpen,
}: {
  card: PhoneMicroCard;
  signals: PhoneThreadSignals;
  onOpen: (card: SupportingCardKind) => void;
}) {
  const handlePress = useCallback(() => onOpen(card.card), [card.card, onOpen]);
  return (
    <PressHighlight
      style={styles.target}
      accessibilityRole="button"
      accessibilityLabel={card.accessibilityLabel}
      testID={`phone-micro-card-${card.id}`}
      onPress={handlePress}
    >
      <View style={[styles.card, card.tone === "needs-you" && styles.cardNeedsYou]}>
        <MicroCardGlyph card={card} signals={signals} />
        {card.label ? (
          <Text
            style={[
              styles.label,
              card.tone === "needs-you" && styles.labelNeedsYou,
              card.tone === "review" && styles.labelReview,
            ]}
          >
            {card.label}
          </Text>
        ) : null}
      </View>
    </PressHighlight>
  );
}

/**
 * The thread row: one line of micro cards inside the phone composer, one for every card the thread
 * has in its sheet. A micro card opens the sheet with its card unfolded, and the one for working
 * threads opens the sidebar at them. While the thread has no micro card, a plain door keeps the
 * sheet reachable.
 */
export function PhoneThreadRowView({
  signals,
  onOpen,
}: {
  signals: PhoneThreadSignals;
  onOpen: (card: SupportingCardKind | null) => void;
}) {
  const { t } = useTranslation();
  const cards = resolvePhoneMicroCards(signals);
  const openSheet = useCallback(() => onOpen(null), [onOpen]);
  return (
    <View style={styles.row} testID="phone-thread-row">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.scroller}
        contentContainerStyle={styles.content}
      >
        {showsPlainThreadDoor(cards.length) ? (
          <PressHighlight
            style={styles.target}
            accessibilityRole="button"
            accessibilityLabel={t("settings.appearance.layoutSettings.composer.cards")}
            testID="phone-thread-row-door"
            onPress={openSheet}
          >
            <View style={styles.card}>
              <ThemedPanelRight size={14} strokeWidth={1.65} uniProps={calmIcon} />
            </View>
          </PressHighlight>
        ) : null}
        {cards.map((card) => (
          <MicroCard key={card.id} card={card} signals={signals} onOpen={onOpen} />
        ))}
      </ScrollView>
    </View>
  );
}

function PhoneThreadRow({ sheet }: { sheet: PhoneThreadSheet }) {
  const signals = usePhoneThreadSignals(sheet.serverId, sheet.agentId);
  const open = useCallback(
    (card: SupportingCardKind | null) => {
      // The threads it started are in the sidebar, not on a card in the sheet.
      if (card === "subagents") showStartedThreads(sheet.serverId, sheet.agentId);
      else openThreadSheetAt(sheet, card);
    },
    [sheet],
  );
  return <PhoneThreadRowView signals={signals} onOpen={open} />;
}

/** The row belongs to the composer whose thread the sheet can open. */
export function PhoneComposerThreadRow(address: { serverId: string; agentId: string }) {
  const sheet = usePhoneThreadSheetFor(address);
  if (!sheet) return null;
  return <PhoneThreadRow sheet={sheet} />;
}

const styles = StyleSheet.create((theme) => ({
  // Lines the first micro card up with the draft text's leading edge inside the capsule.
  row: {
    width: "100%",
    minWidth: 0,
    paddingLeft: theme.spacing[1.5],
  },
  scroller: { flexGrow: 0 },
  // Each target pads its card by 3px, so cards sit 6px apart and the first one meets the rail.
  content: {
    flexDirection: "row",
    alignItems: "center",
    marginLeft: -3,
  },
  // A full 44px touch target around a slim card.
  target: {
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: 3,
    justifyContent: "center",
    alignItems: "center",
  },
  // A micro card keeps the card tiles' squarer corners at a third of their height.
  card: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 40,
    height: 36,
    paddingHorizontal: theme.spacing[2],
    justifyContent: "center",
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface1,
  },
  cardNeedsYou: {
    borderColor: theme.colors.statusWarningTint,
    backgroundColor: theme.colors.statusWarningTint,
  },
  label: {
    fontSize: 11.5,
    lineHeight: 14,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  labelNeedsYou: { color: theme.colors.statusWarning },
  labelReview: { color: theme.colors.foreground },
}));
