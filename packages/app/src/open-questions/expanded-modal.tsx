import { questionOptions, type AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { ChevronDown, ChevronUp, Clock, Image as ImageIcon, ListTodo } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Text,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { AdaptiveModalSheet, FULL_SHEET_SNAP_POINTS } from "@/components/adaptive-modal-sheet";
import type { ContextBridge } from "@/components/ui/isolated-bottom-sheet-modal";
import { useIsInsideFullScreenSheet } from "@/components/ui/bottom-sheet-scope";
import { Button } from "@/components/ui/button";
import { FadeText } from "@/components/ui/fade-text";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { ArtifactLinkContext, useArtifactLinkOpener } from "@/previews/artifact-link-context";
import { ArtifactLinkProvider } from "@/previews/inline-artifact";
import { hoverStyle } from "@/styles/hover";
import { SidebarSurfaceContext } from "@/styles/surface-backdrop";
import type { Theme } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { VORTON_INLINE_PILL } from "@/vorton-touch";
import type { TodoEntry } from "@/types/stream";
import { AllCaughtUpIllustration, FilterEmptyIllustration } from "./all-caught-up-art";
import { AnswersOnTheirWay, type AnswerScope } from "./answer-status";
import { AnsweredQuestions, OpenQuestion, useQuestionAnswer, useQuestionDismiss } from "./card";
import type { AnswerInput } from "./held-answers";
import { QuestionForgeSummaryBadge } from "./forge-links";
import { extractQuestionForgeLinks, type QuestionForgeContext } from "./forge-references";
import { openOwnerWaitSince } from "./long-wait";
import { isPostponed } from "./model";
import { PostponeButton, PostponedSection, postponedCountLabel } from "./postponed-ui";
import {
  QuestionAskedTime,
  questionInputKind,
  questionKindLabel,
  questionMediaCount,
} from "./question-meta";

const MODAL_ICON = <TaskCardIcon kind="question" />;
const ThemedImageIcon = withUnistyles(ImageIcon);
const ThemedClockIcon = withUnistyles(Clock);
const ThemedTodoIcon = withUnistyles(ListTodo);
const ThemedChevronUp = withUnistyles(ChevronUp);
const ThemedChevronDown = withUnistyles(ChevronDown);
const foregroundIcon = (theme: Theme) => ({ color: theme.colors.foreground });
/** The gap left above a card a jump lands on, and the slack for calling a card "at the top". */
const JUMP_MARGIN = 12;
const TOP_LINE_SLACK = 24;
/** How long a jump's own scrolling is kept from moving the highlight off its target. */
const JUMP_SETTLE_MS = 900;
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const accentIcon = (theme: Theme) => ({ color: theme.colors.accent });

export interface ExpandedQuestionEntry {
  key: string;
  serverId: string;
  agentId: string;
  question: AgentQuestion;
  tasks: readonly TodoEntry[];
  readOnly: boolean;
  /** Optional GitHub/forge context for direct PR/issue links and badges. */
  forgeContext?: QuestionForgeContext | null;
  /** Optional shared answer controller (used in single-thread mode). */
  answerState?: {
    canAnswer: boolean;
    onAnswer: (input: AnswerInput) => void;
  };
  /** Optional shared delete controller (used in single-thread mode). */
  dismissState?: {
    supported: boolean;
    canDismiss: boolean;
    onDismiss: (questionId: string) => void;
  };
  onShowTasks?: () => void;
  /** Rendered above the question body inside the decision card (e.g. thread origin + Open). */
  context?: ReactNode;
  /** True when `context` already renders the Postpone button alongside Open. */
  contextIncludesPostpone?: boolean;
  /** Extra text matched by the header search filter (e.g. thread title / project label). */
  searchContext?: string;
  /** Secondary line shown under the question title in the desktop outline rail. */
  railSubtitle?: string;
  /**
   * A member no thread asked, such as the installation's update or a System item. It keeps its
   * place in the outline, the pager and the search like any question, with `question` standing in
   * for its title; `body` is its card and `tag` what its thumbnail says instead of an answer kind.
   * `counts` is false while it waits for nothing, such as an install in progress.
   */
  standalone?: {
    body: ReactNode;
    tag: string;
    /** The mark its own row carries, so a fault looks like one in the outline too. */
    icon?: ReactNode;
    counts: boolean;
    /** The owner put it off. A thread's question says so itself. */
    postponed?: boolean;
    /** Puts it off, or brings it back; absent for something that waits for nothing. */
    onTogglePostponed?: () => void;
  };
}

function isPostponedEntry(entry: ExpandedQuestionEntry): boolean {
  return entry.standalone ? entry.standalone.postponed === true : isPostponed(entry.question);
}

/** How many entries wait for the owner. */
function waitingCount(entries: readonly ExpandedQuestionEntry[]): number {
  return entries.filter((entry) => entry.standalone?.counts !== false && !isPostponedEntry(entry))
    .length;
}

type FilterBucket = "all" | "media" | "choice" | "multi" | "confirm" | "text" | "timed";

function matchesSearch(entry: ExpandedQuestionEntry, needle: string): boolean {
  if (!needle) return true;
  const q = entry.question;
  if (
    q.question.toLowerCase().includes(needle) ||
    q.why.toLowerCase().includes(needle) ||
    q.recommendedDefault.toLowerCase().includes(needle)
  ) {
    return true;
  }
  if (entry.searchContext && entry.searchContext.toLowerCase().includes(needle)) {
    return true;
  }
  for (const option of questionOptions(q.input)) {
    if (
      option.label.toLowerCase().includes(needle) ||
      (option.description && option.description.toLowerCase().includes(needle))
    ) {
      return true;
    }
  }
  return false;
}

function matchesBucket(entry: ExpandedQuestionEntry, bucket: FilterBucket): boolean {
  if (bucket === "all") return true;
  // The other filters sort by how a question is answered, which a standalone member is not.
  if (entry.standalone) return false;
  const { question } = entry;
  if (bucket === "media") return questionMediaCount(question) > 0;
  if (bucket === "timed") return Boolean(question.defaultAppliesAfter);
  return questionInputKind(question.input) === bucket;
}

function computeBucketCounts(entries: readonly ExpandedQuestionEntry[]) {
  const counts: Record<FilterBucket, number> = {
    all: 0,
    media: 0,
    choice: 0,
    multi: 0,
    confirm: 0,
    text: 0,
    timed: 0,
  };
  for (const entry of entries) {
    if (isPostponedEntry(entry)) continue;
    counts.all += 1;
    if (entry.standalone) continue;
    const q = entry.question;
    counts[questionInputKind(q.input)] += 1;
    if (questionMediaCount(q) > 0) counts.media += 1;
    if (q.defaultAppliesAfter) counts.timed += 1;
  }
  return counts;
}

const BUCKET_DEFS: ReadonlyArray<{ id: FilterBucket; label: string }> = [
  { id: "all", label: "All" },
  { id: "media", label: "With media" },
  { id: "choice", label: "Choice" },
  { id: "multi", label: "Multi" },
  { id: "confirm", label: "Confirm" },
  { id: "text", label: "Text" },
  { id: "timed", label: "Timed" },
];

function FilterPill({
  id,
  label,
  count,
  active,
  onSelect,
}: {
  id: FilterBucket;
  label: string;
  count: number;
  active: boolean;
  onSelect: (bucket: FilterBucket) => void;
}) {
  const press = useCallback(() => onSelect(id), [id, onSelect]);
  const accessibilityState = useMemo(() => ({ selected: active }), [active]);
  return (
    <PressHighlight
      onPress={press}
      style={[styles.filterPill, active ? styles.filterPillActive : styles.filterPillHoverable]}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      // Keeps the chip its own height on touch; a centred 44px target still takes the tap.
      dataSet={VORTON_INLINE_PILL}
      testID={`open-questions-modal-filter-${id}`}
    >
      <Text style={[styles.filterPillText, active && styles.filterPillTextActive]}>
        {`${label} (${count})`}
      </Text>
    </PressHighlight>
  );
}

/**
 * The filters worth showing: each must narrow the list. A filter that matches every question, or
 * none, does nothing, and "All" alone is no choice, so a list they cannot narrow shows no chips.
 */
export function narrowingBuckets(
  counts: Record<FilterBucket, number>,
): ReadonlyArray<{ id: FilterBucket; label: string }> {
  const narrowing = BUCKET_DEFS.filter(
    (item) => item.id !== "all" && counts[item.id] > 0 && counts[item.id] < counts.all,
  );
  return narrowing.length > 0 ? [BUCKET_DEFS[0]!, ...narrowing] : [];
}

function FilterStrip({
  buckets,
  counts,
  bucket,
  onSelect,
  inset,
}: {
  buckets: ReadonlyArray<{ id: FilterBucket; label: string }>;
  counts: Record<FilterBucket, number>;
  bucket: FilterBucket;
  onSelect: (bucket: FilterBucket) => void;
  /** Inside the scrolling list the strip bleeds to the screen edges. */
  inset?: boolean;
}) {
  if (buckets.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={inset ? styles.filterStripInset : styles.filterStripInline}
      contentContainerStyle={styles.filterStripContent}
      keyboardShouldPersistTaps="handled"
    >
      {buckets.map((item) => (
        <FilterPill
          key={item.id}
          id={item.id}
          label={item.label}
          count={counts[item.id]}
          active={bucket === item.id}
          onSelect={onSelect}
        />
      ))}
    </ScrollView>
  );
}

/** The filter a workspace view shows and the chips that drive it, owned by whoever draws the header. */
export function useQuestionFilter(entries: readonly ExpandedQuestionEntry[]) {
  const [bucket, setBucket] = useState<FilterBucket>("all");
  const counts = useMemo(() => computeBucketCounts(entries), [entries]);
  const buckets = useMemo(() => narrowingBuckets(counts), [counts]);
  // A filter that stopped narrowing, because its questions were answered, falls back to All.
  const live = buckets.some((item) => item.id === bucket) ? bucket : "all";
  useEffect(() => {
    if (live !== bucket) setBucket(live);
  }, [bucket, live]);
  const reset = useCallback(() => setBucket("all"), []);
  const strip = useCallback(
    (inset?: boolean) => (
      <FilterStrip
        buckets={buckets}
        counts={counts}
        bucket={live}
        onSelect={setBucket}
        inset={inset}
      />
    ),
    [buckets, counts, live],
  );
  return { bucket: live, reset, strip, hasFilters: buckets.length > 0 };
}

export type QuestionFilter = ReturnType<typeof useQuestionFilter>;

function RailItem({
  entry,
  index,
  active,
  onJump,
}: {
  entry: ExpandedQuestionEntry;
  /** Null for a postponed one, which has no place in the queue. */
  index: number | null;
  active: boolean;
  onJump: (key: string) => void;
}) {
  const kind = questionInputKind(entry.question.input);
  const mediaCount = useMemo(() => questionMediaCount(entry.question), [entry.question]);
  const forgeLinks = useMemo(
    () => extractQuestionForgeLinks(entry.question, entry.forgeContext),
    [entry.question, entry.forgeContext],
  );
  const hasTimer = Boolean(entry.question.defaultAppliesAfter);
  const blockCount = entry.question.blocks?.length ?? 0;
  const press = useCallback(() => onJump(entry.key), [entry.key, onJump]);
  const accessibilityState = useMemo(() => ({ selected: active }), [active]);
  return (
    <PressHighlight
      onPress={press}
      style={[styles.railItem, active && styles.railItemActive]}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      accessibilityLabel={
        index === null
          ? entry.question.question
          : `Jump to question ${index + 1}: ${entry.question.question}`
      }
      testID={`open-questions-modal-rail-${entry.question.id}`}
    >
      <View style={styles.railItemTop}>
        {index === null ? null : (
          <View style={[styles.indexBadge, active && styles.indexBadgeActive]}>
            <Text style={[styles.indexBadgeText, active && styles.indexBadgeTextActive]}>
              {String(index + 1)}
            </Text>
          </View>
        )}
        <Text style={[styles.railTitle, active && styles.railTitleActive]} numberOfLines={2}>
          {entry.question.question}
        </Text>
      </View>
      <View style={[styles.railMeta, index === null && styles.railFlush]}>
        {entry.standalone?.icon ? (
          <View aria-hidden importantForAccessibility="no-hide-descendants">
            {entry.standalone.icon}
          </View>
        ) : null}
        <View style={styles.kindTag}>
          <Text style={styles.kindTagText}>
            {entry.standalone ? entry.standalone.tag : questionKindLabel(kind)}
          </Text>
        </View>
        <QuestionForgeSummaryBadge links={forgeLinks} compact />
        {mediaCount > 0 ? (
          <View style={styles.metaChip}>
            <ThemedImageIcon size={12} uniProps={accentIcon} />
            <Text style={styles.metaChipText}>{String(mediaCount)}</Text>
          </View>
        ) : null}
        {hasTimer ? (
          <View style={styles.metaChip}>
            <ThemedClockIcon size={12} uniProps={mutedIcon} />
          </View>
        ) : null}
        {blockCount > 0 ? (
          <View style={styles.metaChip}>
            <ThemedTodoIcon size={12} uniProps={mutedIcon} />
            <Text style={styles.metaChipText}>{String(blockCount)}</Text>
          </View>
        ) : null}
        {entry.standalone ? null : (
          <QuestionAskedTime
            askedAt={entry.question.askedAt}
            waitingSince={openOwnerWaitSince(entry.question)}
            compact
            testID={`open-questions-modal-rail-asked-${entry.question.id}`}
          />
        )}
      </View>
      {entry.railSubtitle ? (
        <FadeText style={[styles.railSubtitle, index === null && styles.railFlush]}>
          {entry.railSubtitle}
        </FadeText>
      ) : null}
    </PressHighlight>
  );
}

function ModalQuestionCard({
  entry,
  index,
  total,
  active,
  onLayoutCard,
  onCardNode,
}: {
  entry: ExpandedQuestionEntry;
  /** Its place in the queue; null for a postponed one. */
  index: number | null;
  total: number;
  active: boolean;
  onLayoutCard: (key: string, y: number, height: number) => void;
  onCardNode: (key: string, node: View | null) => void;
}) {
  const localAnswer = useQuestionAnswer(entry.serverId, entry.agentId, entry.readOnly);
  const localDismiss = useQuestionDismiss(entry.serverId, entry.agentId, entry.readOnly);
  const canAnswer = entry.answerState ? entry.answerState.canAnswer : localAnswer.canAnswer;
  const onAnswer = entry.answerState ? entry.answerState.onAnswer : localAnswer.answer;
  const dismissSupported = entry.dismissState
    ? entry.dismissState.supported
    : localDismiss.supported;
  const canDismiss = entry.dismissState ? entry.dismissState.canDismiss : localDismiss.canDismiss;
  const onDismiss = entry.dismissState ? entry.dismissState.onDismiss : localDismiss.dismiss;
  const position = useMemo(
    () => (index === null ? undefined : { index, total, active }),
    [active, index, total],
  );
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { y, height } = event.nativeEvent.layout;
      onLayoutCard(entry.key, y, height);
    },
    [entry.key, onLayoutCard],
  );
  const setNode = useCallback(
    (node: View | null) => onCardNode(entry.key, node),
    [entry.key, onCardNode],
  );
  return (
    <View
      ref={setNode}
      onLayout={handleLayout}
      style={[styles.decisionCard, active && styles.decisionCardActive]}
      testID={`open-questions-modal-item-${entry.question.id}`}
    >
      {entry.standalone ? (
        <SidebarSurfaceContext.Provider value={false}>
          {entry.standalone.onTogglePostponed ? (
            <View style={styles.standaloneActions}>
              <PostponeButton
                postponed={entry.standalone.postponed === true}
                onPress={entry.standalone.onTogglePostponed}
                size="md"
              />
            </View>
          ) : null}
          {entry.standalone.body}
        </SidebarSurfaceContext.Provider>
      ) : (
        <SidebarSurfaceContext.Provider value={false}>
          <ArtifactLinkProvider serverId={entry.serverId} agentId={entry.agentId} lazy>
            <OpenQuestion
              serverId={entry.serverId}
              agentId={entry.readOnly ? undefined : entry.agentId}
              question={entry.question}
              tasks={entry.tasks}
              first
              canAnswer={canAnswer}
              onAnswer={onAnswer}
              canDismiss={canDismiss}
              onDismiss={dismissSupported && !entry.readOnly ? onDismiss : undefined}
              onShowTasks={entry.onShowTasks}
              context={entry.context}
              hidePostpone={entry.contextIncludesPostpone}
              forgeContext={entry.forgeContext}
              position={position}
              highlighted={false}
              testIDPrefix="modal-open-question"
            />
          </ArtifactLinkProvider>
        </SidebarSurfaceContext.Provider>
      )}
    </View>
  );
}

/**
 * The phone's jump control: the outline rail has no room there, so a small pill over the foot of
 * the list says which question is in view and steps to the one before or after it.
 */
function QuestionPager({
  index,
  total,
  onStep,
  testID,
}: {
  index: number;
  total: number;
  onStep: (delta: number) => void;
  testID: string;
}) {
  const previous = useCallback(() => onStep(-1), [onStep]);
  const next = useCallback(() => onStep(1), [onStep]);
  const atStart = index <= 0;
  const atEnd = index >= total - 1;
  const previousState = useMemo(() => ({ disabled: atStart }), [atStart]);
  const nextState = useMemo(() => ({ disabled: atEnd }), [atEnd]);
  return (
    <View style={styles.pagerDock} pointerEvents="box-none">
      <View style={styles.pager} testID={testID}>
        <PressHighlight
          onPress={previous}
          disabled={atStart}
          style={[styles.pagerButton, atStart && styles.pagerButtonDisabled]}
          accessibilityRole="button"
          accessibilityLabel="Previous question"
          accessibilityState={previousState}
          testID={`${testID}-previous`}
        >
          <ThemedChevronUp size={18} uniProps={foregroundIcon} />
        </PressHighlight>
        <Text style={styles.pagerText} accessibilityLiveRegion="polite">
          {`${index + 1} / ${total}`}
        </Text>
        <PressHighlight
          onPress={next}
          disabled={atEnd}
          style={[styles.pagerButton, atEnd && styles.pagerButtonDisabled]}
          accessibilityRole="button"
          accessibilityLabel="Next question"
          accessibilityState={nextState}
          testID={`${testID}-next`}
        >
          <ThemedChevronDown size={18} uniProps={foregroundIcon} />
        </PressHighlight>
      </View>
    </View>
  );
}

interface ScrollerHandle {
  scrollTo: (options: { y: number; animated?: boolean }) => void;
  getScrollableNode?: () => unknown;
  getInnerViewRef?: () => unknown;
}

/**
 * Where a card's top is inside the scrolling list right now. Read from the card itself when
 * asked, never from a remembered offset: a card above that changes height (an answered
 * question leaving, a note box opening, a picture loading) moves every card under it without
 * telling them.
 */
function measureCardTop(
  scroller: ScrollerHandle,
  card: View,
  onTop: (y: number) => void,
  fallback: number | undefined,
): void {
  if (isWeb) {
    const scrollNode = scroller.getScrollableNode?.() as HTMLElement | undefined;
    const cardNode = card as unknown as HTMLElement;
    if (scrollNode?.getBoundingClientRect && cardNode.getBoundingClientRect) {
      onTop(
        cardNode.getBoundingClientRect().top -
          scrollNode.getBoundingClientRect().top +
          scrollNode.scrollTop,
      );
      return;
    }
  } else {
    const inner = scroller.getInnerViewRef?.();
    if (inner) {
      card.measureLayout(
        inner as Parameters<View["measureLayout"]>[0],
        (_x, y) => onTop(y),
        () => {
          if (fallback !== undefined) onTop(fallback);
        },
      );
      return;
    }
  }
  if (fallback !== undefined) onTop(fallback);
}

/**
 * The card column fills the view. Cards span it so choices and their pictures get the room;
 * each card caps its own prose to a readable line (see `OpenQuestion`).
 */
function MainColumn({ children, grow = false }: { children: ReactNode; grow?: boolean }) {
  return <View style={[styles.mainInner, grow && styles.mainInnerGrow]}>{children}</View>;
}

export function computeExpandedQuestionsSubtitle({
  entries,
  leadingCount = 0,
  answeredCount = 0,
}: {
  entries: readonly ExpandedQuestionEntry[];
  leadingCount?: number;
  answeredCount?: number;
}): string {
  const bucketCounts = computeBucketCounts(entries);
  const parts = [computeCompactSubtitle(entries, leadingCount)];
  if (bucketCounts.media > 0) parts.push(`${bucketCounts.media} with previews`);
  if (bucketCounts.timed > 0) parts.push(`${bucketCounts.timed} timed`);
  if (answeredCount > 0) parts.push(`${answeredCount} answered`);
  return parts.join(" · ");
}

/** The phone's one line: what waits, and beside it what was put off. */
function computeCompactSubtitle(
  entries: readonly ExpandedQuestionEntry[],
  leadingCount: number,
): string {
  const waiting = waitingCount(entries) + leadingCount;
  const postponed = entries.filter(isPostponedEntry).length;
  if (postponed === 0) return `${waiting} waiting`;
  const label = postponedCountLabel(postponed);
  return waiting > 0 ? `${waiting} waiting · ${label}` : label;
}

function EmptyQuestionsState({
  hasEntries,
  answersLead,
  answeredCount,
  postponedCount,
  sendingScope,
  onResetFilters,
  emptyAction,
}: {
  hasEntries: boolean;
  /** Opened to read answers with nothing waiting: the answers lead, without the notice. */
  answersLead: boolean;
  answeredCount: number;
  postponedCount: number;
  sendingScope?: AnswerScope;
  onResetFilters: () => void;
  emptyAction?: ReactNode;
}) {
  if (answersLead && answeredCount > 0 && !hasEntries) return null;
  if (hasEntries) {
    return (
      <View style={styles.emptyBox} testID="open-questions-empty">
        <FilterEmptyIllustration />
        <View style={styles.emptyCopy}>
          <Text style={styles.emptyTitle}>No matching questions</Text>
          <Text style={styles.emptySubtitle}>No open questions match your current filter.</Text>
        </View>
        <Button variant="outline" size="md" onPress={onResetFilters}>
          Reset filters
        </Button>
      </View>
    );
  }
  const subtitle =
    postponedCount > 0
      ? `No open questions waiting · ${postponedCountLabel(postponedCount)}.`
      : "No open questions waiting.";
  return (
    <View style={styles.emptyBox} testID="open-questions-empty">
      <AllCaughtUpIllustration />
      <View style={styles.emptyCopy}>
        <Text style={styles.emptyTitle}>All caught up</Text>
        <Text style={styles.emptySubtitle}>{subtitle}</Text>
      </View>
      <AnswersOnTheirWay scope={sendingScope} centered />
      {emptyAction}
    </View>
  );
}

/** The answered questions under the waiting ones, folded unless the view was opened to read them. */
function AnsweredSection({
  serverId,
  answered,
  origins,
  open,
  active,
}: {
  serverId?: string;
  answered: readonly AgentQuestion[];
  origins?: ReadonlyMap<string, string>;
  open?: boolean;
  active: boolean;
}) {
  const [visible, setVisible] = useState(open === true);
  useEffect(() => {
    if (active && open) setVisible(true);
  }, [active, open]);
  const toggle = useCallback(() => setVisible((v) => !v), []);
  if (answered.length === 0) return null;
  return (
    <View style={styles.answeredSection}>
      <AnsweredQuestions
        serverId={serverId}
        answered={answered}
        origins={origins}
        visible={visible}
        onToggle={toggle}
      />
    </View>
  );
}

/**
 * Jumping between the question cards of one list: scrolls to a card by measuring it, keeps the
 * active question in step with scrolling, and steps to the previous or next one.
 */
function useQuestionJumps({
  active,
  initialFocusedKey,
  entries,
  filtered,
}: {
  active: boolean;
  initialFocusedKey?: string | null;
  entries: readonly ExpandedQuestionEntry[];
  filtered: readonly ExpandedQuestionEntry[];
}) {
  const [activeKey, setActiveKey] = useState<string | null>(initialFocusedKey ?? null);
  const mainScrollRef = useRef<ScrollView>(null);
  const cardNodesRef = useRef<Map<string, View>>(new Map());
  // Native only: `onLayout` there reports moves as well as resizes, so these stay current
  // enough to follow scrolling. Jumps measure the card itself.
  const cardOffsetsRef = useRef<Map<string, number>>(new Map());
  const pendingScrollKeyRef = useRef<string | null>(initialFocusedKey ?? null);
  const jumpSettlingUntilRef = useRef(0);

  const scrollToCard = useCallback((key: string, animated: boolean): boolean => {
    const scroller = mainScrollRef.current as unknown as ScrollerHandle | null;
    const card = cardNodesRef.current.get(key);
    if (!scroller || !card) return false;
    jumpSettlingUntilRef.current = Date.now() + JUMP_SETTLE_MS;
    measureCardTop(
      scroller,
      card,
      (y) => scroller.scrollTo({ y: Math.max(0, y - JUMP_MARGIN), animated }),
      cardOffsetsRef.current.get(key),
    );
    return true;
  }, []);

  // Opening on a question scrolls to it once. It must not run again when the list of questions
  // is rebuilt, which happens on every answer and store update: that used to pull the view back
  // to the opening question after the owner had jumped elsewhere.
  const hasInitialTarget = Boolean(
    initialFocusedKey && entries.some((entry) => entry.key === initialFocusedKey),
  );
  useEffect(() => {
    if (!active) {
      setActiveKey(null);
      pendingScrollKeyRef.current = null;
      return;
    }
    if (!initialFocusedKey || !hasInitialTarget) return;
    setActiveKey(initialFocusedKey);
    pendingScrollKeyRef.current = scrollToCard(initialFocusedKey, true) ? null : initialFocusedKey;
  }, [active, hasInitialTarget, initialFocusedKey, scrollToCard]);

  const registerCardNode = useCallback((key: string, node: View | null) => {
    if (node) cardNodesRef.current.set(key, node);
    else {
      cardNodesRef.current.delete(key);
      cardOffsetsRef.current.delete(key);
    }
  }, []);

  // Room under the last card, so a jump to it can bring its top to the list's top like any other.
  const [viewportHeight, setViewportHeight] = useState(0);
  const [lastCardHeight, setLastCardHeight] = useState(0);
  const lastKey = filtered[filtered.length - 1]?.key;
  const handleListLayout = useCallback(
    (event: LayoutChangeEvent) => setViewportHeight(event.nativeEvent.layout.height),
    [],
  );
  const cardHeightsRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    // Filtering or answering makes another card the last one without laying it out again.
    setLastCardHeight(lastKey ? (cardHeightsRef.current.get(lastKey) ?? 0) : 0);
  }, [lastKey]);
  const endSpace =
    filtered.length > 1 && lastCardHeight > 0
      ? Math.max(0, viewportHeight - lastCardHeight - JUMP_MARGIN)
      : 0;

  const handleCardLayout = useCallback(
    (key: string, y: number, height: number) => {
      cardOffsetsRef.current.set(key, y);
      cardHeightsRef.current.set(key, height);
      if (key === lastKey) setLastCardHeight(height);
      if (pendingScrollKeyRef.current === key && scrollToCard(key, false)) {
        pendingScrollKeyRef.current = null;
      }
    },
    [lastKey, scrollToCard],
  );

  const jumpToEntry = useCallback(
    (key: string) => {
      setActiveKey(key);
      // A postponed card is drawn only once it is asked for; its first layout finishes the jump.
      pendingScrollKeyRef.current = scrollToCard(key, true) ? null : key;
    },
    [scrollToCard],
  );

  // The highlighted link follows the card on the list's top line as the owner scrolls.
  const filteredKeys = useMemo(() => filtered.map((entry) => entry.key), [filtered]);
  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (Date.now() < jumpSettlingUntilRef.current) return;
      const keys = filteredKeys;
      if (keys.length === 0) return;
      const offset = event.nativeEvent.contentOffset.y;
      const scroller = mainScrollRef.current as unknown as ScrollerHandle | null;
      const scrollNode = isWeb
        ? (scroller?.getScrollableNode?.() as HTMLElement | undefined)
        : null;
      const scrollTop = scrollNode?.getBoundingClientRect?.().top;
      let current = keys[0]!;
      for (const key of keys) {
        let top: number | undefined;
        if (scrollTop !== undefined) {
          const node = cardNodesRef.current.get(key) as unknown as HTMLElement | undefined;
          top = node?.getBoundingClientRect
            ? node.getBoundingClientRect().top - scrollTop
            : undefined;
        } else {
          const y = cardOffsetsRef.current.get(key);
          top = y === undefined ? undefined : y - offset;
        }
        if (top === undefined) continue;
        if (top > TOP_LINE_SLACK) break;
        current = key;
      }
      setActiveKey((previous) => (previous === current ? previous : current));
    },
    [filteredKeys],
  );

  const resolvedActiveKey =
    activeKey && filtered.some((item) => item.key === activeKey)
      ? activeKey
      : (filtered[0]?.key ?? null);
  const activeIndex = Math.max(
    0,
    filtered.findIndex((item) => item.key === resolvedActiveKey),
  );
  const stepQuestion = useCallback(
    (delta: number) => {
      const keys = filteredKeys;
      const from = Math.max(0, keys.indexOf(resolvedActiveKey ?? ""));
      const target = keys[Math.min(keys.length - 1, Math.max(0, from + delta))];
      if (target) jumpToEntry(target);
    },
    [filteredKeys, jumpToEntry, resolvedActiveKey],
  );

  return {
    mainScrollRef,
    registerCardNode,
    handleCardLayout,
    handleListLayout,
    endSpace,
    jumpToEntry,
    handleScroll,
    resolvedActiveKey,
    activeIndex,
    stepQuestion,
  };
}

/** What the owner put off, and the one of them opened as a card, beside the queue. */
function usePostponedCards({
  active,
  initialFocusedKey,
  entries,
  filtered,
  needle,
}: {
  active: boolean;
  initialFocusedKey?: string | null;
  entries: readonly ExpandedQuestionEntry[];
  filtered: readonly ExpandedQuestionEntry[];
  needle: string;
}) {
  // What the owner put off stands apart, below the queue. Search still finds it; the filters,
  // which sort the queue, leave it alone. One at a time opens as a card under the queue.
  const postponed = useMemo(
    () => entries.filter((entry) => isPostponedEntry(entry) && matchesSearch(entry, needle)),
    [entries, needle],
  );
  const [openedKey, setOpenedKey] = useState<string | null>(initialFocusedKey ?? null);
  useEffect(
    () => setOpenedKey(active ? (initialFocusedKey ?? null) : null),
    [active, initialFocusedKey],
  );
  const opened = useMemo(
    () => postponed.filter((entry) => entry.key === openedKey),
    [openedKey, postponed],
  );
  // Once active, by being brought back or because it always was, it is the queue's to show;
  // postponing it later must not open it again.
  const openedIsActive = entries.some(
    (entry) => entry.key === openedKey && !isPostponedEntry(entry),
  );
  useEffect(() => {
    if (openedIsActive) setOpenedKey(null);
  }, [openedIsActive]);
  const cards = useMemo(() => [...filtered, ...opened], [filtered, opened]);
  return { postponed, opened, cards, setOpenedKey };
}

/** The Postponed accordion with a thumbnail for each member; pressing one opens its card. */
function PostponedList({
  entries,
  hidden = false,
  open,
  activeKey,
  onOpen,
}: {
  entries: readonly ExpandedQuestionEntry[];
  /** Drawn in the thumbnail bar instead. */
  hidden?: boolean;
  open: boolean;
  activeKey: string | null;
  onOpen: (key: string) => void;
}) {
  if (hidden) return null;
  return (
    <PostponedSection count={entries.length} open={open}>
      {entries.map((entry) => (
        <RailItem
          key={entry.key}
          entry={entry}
          index={null}
          active={entry.key === activeKey}
          onJump={onOpen}
        />
      ))}
    </PostponedSection>
  );
}

function showsRail(compact: boolean, queued: number, postponed: number): boolean {
  return !compact && (queued > 1 || postponed > 0);
}

/** The postponed member the owner opened, as a card under the queue. */
function OpenedCards({
  entries,
  activeKey,
  onLayoutCard,
  onCardNode,
}: {
  entries: readonly ExpandedQuestionEntry[];
  activeKey: string | null;
  onLayoutCard: (key: string, y: number, height: number) => void;
  onCardNode: (key: string, node: View | null) => void;
}) {
  return entries.map((entry) => (
    <ModalQuestionCard
      key={entry.key}
      entry={entry}
      index={null}
      total={entries.length}
      active={entry.key === activeKey}
      onLayoutCard={onLayoutCard}
      onCardNode={onCardNode}
    />
  ));
}

function resolveEmptyLayout(input: {
  entries: readonly ExpandedQuestionEntry[];
  cardsCount: number;
  leadingCount: number;
  answeredCount: number;
  answeredOpen: boolean;
  openedCount: number;
  postponedCount: number;
  showRail: boolean;
}) {
  const hasWaitingEntries = input.entries.some((entry) => !isPostponedEntry(entry));
  const showEmpty = input.cardsCount === 0 && input.leadingCount === 0;
  const answersTakeLead = input.answeredOpen && input.answeredCount > 0 && !hasWaitingEntries;
  const centerEmpty =
    showEmpty &&
    !answersTakeLead &&
    input.openedCount === 0 &&
    (input.showRail || input.postponedCount === 0) &&
    input.answeredCount === 0;
  const sendingInEmpty = showEmpty && !hasWaitingEntries && !answersTakeLead;
  return {
    hasWaitingEntries,
    showEmpty: showEmpty && !answersTakeLead,
    centerEmpty,
    sendingInEmpty,
  };
}

function QuestionsRail({
  testID,
  filtered,
  postponed,
  needle,
  resolvedActiveKey,
  onJump,
  onOpenPostponed,
}: {
  testID: string;
  filtered: readonly ExpandedQuestionEntry[];
  postponed: readonly ExpandedQuestionEntry[];
  needle: string;
  resolvedActiveKey: string | null;
  onJump: (key: string) => void;
  onOpenPostponed: (key: string) => void;
}) {
  return (
    <View style={styles.rail}>
      <ScrollView
        style={styles.paneScroll}
        contentContainerStyle={styles.railContent}
        testID={`${testID}-rail`}
      >
        {filtered.map((entry, idx) => (
          <RailItem
            key={entry.key}
            entry={entry}
            index={idx}
            active={entry.key === resolvedActiveKey}
            onJump={onJump}
          />
        ))}
        <PostponedList
          entries={postponed}
          open={needle !== ""}
          activeKey={resolvedActiveKey}
          onOpen={onOpenPostponed}
        />
      </ScrollView>
    </View>
  );
}

/**
 * Shared full-width Open Questions workspace body (filter pills, desktop outline rail, wide
 * decision cards, approvals, and calm empty state) rendered inside both `ExpandedOpenQuestionsModal`
 * (the thread's expanded view) and the full-page `/questions` screen.
 */
export function ExpandedOpenQuestionsWorkspace({
  serverId,
  entries,
  answered = EMPTY_ANSWERED,
  answeredOpen,
  answeredOrigins,
  sendingScope,
  leadingContent,
  leadingCount = 0,
  initialFocusedKey,
  active = true,
  filterText = "",
  onResetFilterText,
  emptyAction,
  filter: filterProp,
  testID = "open-questions-modal",
}: {
  serverId?: string;
  entries: readonly ExpandedQuestionEntry[];
  answered?: readonly AgentQuestion[];
  /** Opens with the answered list unfolded, for a view opened to read answers. */
  answeredOpen?: boolean;
  /** The asking thread's title by question id, for answers that came from another thread. */
  answeredOrigins?: ReadonlyMap<string, string>;
  /** The threads whose unconfirmed answers this view mentions; every thread when absent. */
  sendingScope?: AnswerScope;
  leadingContent?: ReactNode;
  leadingCount?: number;
  initialFocusedKey?: string | null;
  active?: boolean;
  filterText?: string;
  onResetFilterText?: () => void;
  emptyAction?: ReactNode;
  /**
   * The filter state, when the caller draws the chips in its own header. Without it the
   * workspace owns the filter and draws the chips at the top of its list.
   */
  filter?: QuestionFilter;
  testID?: string;
}) {
  const answeredServerId = serverId ?? entries[0]?.serverId;
  const compact = useIsCompactFormFactor();
  const fullScreenSheet = useIsInsideFullScreenSheet();
  const ownFilter = useQuestionFilter(entries);
  const filter = filterProp ?? ownFilter;
  const { bucket } = filter;
  // Wide layouts with a header put the chips there; otherwise they lead the list and scroll
  // away with it, so they never hold a fixed band above the first question.
  const chipsInList = compact || !filterProp;
  const needle = filterText.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      entries.filter(
        (entry) =>
          !isPostponedEntry(entry) && matchesBucket(entry, bucket) && matchesSearch(entry, needle),
      ),
    [bucket, entries, needle],
  );
  const { postponed, opened, cards, setOpenedKey } = usePostponedCards({
    active,
    initialFocusedKey,
    entries,
    filtered,
    needle,
  });

  const resetBucket = filter.reset;
  const resetFilters = useCallback(() => {
    resetBucket();
    onResetFilterText?.();
  }, [onResetFilterText, resetBucket]);

  const {
    mainScrollRef,
    registerCardNode,
    handleCardLayout,
    handleListLayout,
    endSpace,
    jumpToEntry,
    handleScroll,
    resolvedActiveKey,
    activeIndex,
    stepQuestion,
  } = useQuestionJumps({ active, initialFocusedKey, entries, filtered: cards });
  const openPostponed = useCallback(
    (key: string) => {
      setOpenedKey(key);
      jumpToEntry(key);
    },
    [jumpToEntry, setOpenedKey],
  );
  const showRail = showsRail(compact, filtered.length, postponed.length);
  const showPager = compact && filtered.length > 1;
  const { hasWaitingEntries, showEmpty, centerEmpty, sendingInEmpty } = resolveEmptyLayout({
    entries,
    cardsCount: cards.length,
    leadingCount,
    answeredCount: answered.length,
    answeredOpen: answeredOpen === true,
    openedCount: opened.length,
    postponedCount: postponed.length,
    showRail,
  });
  const listContentStyle = useMemo(
    () => [
      showPager ? styles.mainContentWithPager : styles.mainContent,
      centerEmpty && styles.mainContentCentered,
    ],
    [centerEmpty, showPager],
  );
  return (
    <View style={styles.root}>
      <View style={styles.workspace}>
        {showRail ? (
          <QuestionsRail
            testID={testID}
            filtered={filtered}
            postponed={postponed}
            needle={needle}
            resolvedActiveKey={resolvedActiveKey}
            onJump={jumpToEntry}
            onOpenPostponed={openPostponed}
          />
        ) : null}

        <ScrollView
          ref={mainScrollRef}
          style={styles.paneScroll}
          contentContainerStyle={listContentStyle}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets={fullScreenSheet}
          onLayout={handleListLayout}
          onScroll={handleScroll}
          scrollEventThrottle={64}
          testID={`${testID}-list`}
        >
          <MainColumn grow={centerEmpty}>
            {chipsInList ? filter.strip(true) : null}
            {leadingContent}

            {filtered.map((entry, idx) => (
              <ModalQuestionCard
                key={entry.key}
                entry={entry}
                index={idx}
                total={filtered.length}
                active={entry.key === resolvedActiveKey && showRail}
                onLayoutCard={handleCardLayout}
                onCardNode={registerCardNode}
              />
            ))}

            {showEmpty ? (
              <View style={centerEmpty ? styles.emptyCenterWrap : undefined}>
                <EmptyQuestionsState
                  hasEntries={hasWaitingEntries}
                  answersLead={answeredOpen === true}
                  answeredCount={answered.length}
                  postponedCount={postponed.length}
                  sendingScope={sendingInEmpty ? sendingScope : undefined}
                  onResetFilters={resetFilters}
                  emptyAction={emptyAction}
                />
              </View>
            ) : null}

            {/* Without the thumbnail bar, the section stands under the queue it was taken from. */}
            <PostponedList
              entries={postponed}
              hidden={showRail}
              open={needle !== ""}
              activeKey={resolvedActiveKey}
              onOpen={openPostponed}
            />
            <OpenedCards
              entries={opened}
              activeKey={showRail ? resolvedActiveKey : null}
              onLayoutCard={handleCardLayout}
              onCardNode={registerCardNode}
            />

            {sendingInEmpty ? null : <AnswersOnTheirWay scope={sendingScope} />}
            <AnsweredSection
              serverId={answeredServerId}
              answered={answered}
              origins={answeredOrigins}
              open={answeredOpen}
              active={active}
            />
            {endSpace > 0 ? <View style={inlineUnistylesStyle({ height: endSpace })} /> : null}
          </MainColumn>
        </ScrollView>
        {showPager ? (
          <QuestionPager
            index={Math.min(activeIndex, filtered.length - 1)}
            total={filtered.length}
            onStep={stepQuestion}
            testID={`${testID}-pager`}
          />
        ) : null}
      </View>
    </View>
  );
}

/**
 * Large floating focus modal for working through many or complex Open Questions without
 * sidebar crowding. Pairs a header search bar and capability filter pills with a desktop
 * jump-index rail and spacious decision cards.
 */
export function ExpandedOpenQuestionsModal({
  visible,
  onClose,
  title = "Questions",
  serverId,
  entries,
  answered = EMPTY_ANSWERED,
  answeredOpen,
  answeredOrigins,
  sendingScope,
  leadingContent,
  leadingCount = 0,
  initialFocusedKey,
  headerActions,
  testID = "open-questions-modal",
}: {
  visible: boolean;
  onClose: () => void;
  title?: string;
  /** Extra header buttons, such as opening the full-page view. */
  headerActions?: ReactNode;
  serverId?: string;
  entries: readonly ExpandedQuestionEntry[];
  answered?: readonly AgentQuestion[];
  answeredOpen?: boolean;
  answeredOrigins?: ReadonlyMap<string, string>;
  /** The threads whose unconfirmed answers this view mentions; every thread when absent. */
  sendingScope?: AnswerScope;
  /** Optional leading items rendered above questions (e.g. pending approvals in global mode). */
  leadingContent?: ReactNode;
  leadingCount?: number;
  initialFocusedKey?: string | null;
  testID?: string;
}) {
  const [filterText, setFilterText] = useState("");
  const [filterResetKey, setFilterResetKey] = useState(0);
  const compact = useIsCompactFormFactor();
  const filter = useQuestionFilter(entries);

  const resetFilterText = useCallback(() => {
    setFilterText("");
    setFilterResetKey((n) => n + 1);
  }, []);

  const subtitleText = useMemo(
    () =>
      computeExpandedQuestionsSubtitle({
        entries,
        leadingCount,
        answeredCount: answered.length,
      }),
    [answered.length, entries, leadingCount],
  );

  // One row: the counts sit beside the title, the chips fill the middle on a wide window, and
  // search is an icon until it is wanted. With one question there is nothing to search or filter.
  const searchable = entries.length > 1;
  const compactSubtitle = computeCompactSubtitle(entries, leadingCount);
  const inlineChips = !compact && filter.hasFilters ? filter.strip() : null;
  const header = useMemo(
    () => ({
      layout: "compact" as const,
      leading: MODAL_ICON,
      // A phone's row has room for the name and one count; the cards carry the rest.
      title: compact ? "Questions" : title,
      subtitle: compact ? compactSubtitle : subtitleText,
      ...(inlineChips ? { inline: inlineChips } : {}),
      ...(headerActions ? { actions: headerActions } : {}),
      ...(searchable
        ? {
            search: {
              placeholder: "Filter questions",
              onChange: setFilterText,
              resetKey: filterResetKey,
              testID: `${testID}-search`,
            },
          }
        : {}),
    }),
    [
      compact,
      compactSubtitle,
      filterResetKey,
      headerActions,
      inlineChips,
      searchable,
      subtitleText,
      testID,
      title,
    ],
  );

  const openArtifactLink = useArtifactLinkOpener();
  const contextBridge = useMemo<ContextBridge | null>(
    () =>
      openArtifactLink
        ? (content) => (
            <ArtifactLinkContext.Provider value={openArtifactLink}>
              {content}
            </ArtifactLinkContext.Provider>
          )
        : null,
    [openArtifactLink],
  );

  return (
    <AdaptiveModalSheet
      visible={visible}
      onClose={onClose}
      header={header}
      compactFullScreen
      snapPoints={FULL_SHEET_SNAP_POINTS}
      desktopMaxWidth={1680}
      desktopHeight="100%"
      desktopEdgePadding="compact"
      scrollable={false}
      contentStyle={styles.sheetContentFlush}
      contextBridge={contextBridge}
      testID={testID}
    >
      <ExpandedOpenQuestionsWorkspace
        serverId={serverId}
        entries={entries}
        answered={answered}
        answeredOpen={answeredOpen}
        answeredOrigins={answeredOrigins}
        sendingScope={sendingScope}
        leadingContent={leadingContent}
        leadingCount={leadingCount}
        initialFocusedKey={initialFocusedKey}
        active={visible}
        filterText={filterText}
        onResetFilterText={resetFilterText}
        filter={filter}
        testID={testID}
      />
    </AdaptiveModalSheet>
  );
}

const EMPTY_ANSWERED: readonly AgentQuestion[] = [];

const styles = StyleSheet.create((theme) => ({
  sheetContentFlush: {
    padding: 0,
    gap: 0,
    flex: 1,
    minHeight: 0,
  },
  root: {
    flex: 1,
    minHeight: 0,
  },
  filterStripInline: {
    flexGrow: 0,
    flexShrink: 1,
    minWidth: 0,
  },
  // Leads the list on phones: it cancels the list's side padding so chips scroll edge to edge.
  filterStripInset: {
    flexGrow: 0,
    marginHorizontal: { xs: -theme.spacing[2], md: -theme.spacing[4] },
  },
  filterStripContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingHorizontal: { xs: theme.spacing[2], md: theme.spacing[4] },
  },
  // The built-in appearances tell chips apart by fill; plugin themes keep their outline.
  filterPill: {
    height: 28,
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderColor: theme.appearance ? "transparent" : theme.colors.controlBorder,
    backgroundColor: theme.appearance ? theme.colors.surface2 : theme.colors.surface1,
    alignItems: "center",
    justifyContent: "center",
  },
  filterPillHoverable: hoverStyle({ backgroundColor: theme.colors.surface3 }),
  filterPillActive: {
    borderColor: theme.appearance ? "transparent" : theme.colors.accent,
    backgroundColor: theme.colors.accentSubtle,
  },
  filterPillText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 18,
    fontWeight: theme.fontWeight.medium,
  },
  filterPillTextActive: {
    color: theme.colors.foreground,
  },
  workspace: {
    flex: 1,
    minHeight: 0,
    flexDirection: "row",
  },
  rail: {
    width: 300,
    flexShrink: 0,
    borderRightWidth: 1,
    borderRightColor: theme.colors.divider,
    backgroundColor: theme.colors.surface0,
    minHeight: 0,
  },
  paneScroll: {
    flex: 1,
    minHeight: 0,
  },
  railContent: {
    padding: theme.spacing[3],
    gap: theme.spacing[1.5],
  },
  railItem: {
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: "transparent",
    gap: theme.spacing[1.5],
  },
  railItemActive: {
    backgroundColor: theme.colors.surface1,
    borderColor: theme.appearance ? "transparent" : theme.colors.border,
  },
  railItemTop: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
  },
  railTitle: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    lineHeight: 18,
  },
  railTitleActive: {
    color: theme.colors.foreground,
  },
  railMeta: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingLeft: 28,
  },
  railSubtitle: {
    paddingLeft: 28,
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
  },
  railFlush: { paddingLeft: 0 },
  standaloneActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    paddingHorizontal: theme.spacing[2],
  },
  indexBadge: {
    minWidth: 22,
    height: 22,
    paddingHorizontal: theme.spacing[1.5],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  indexBadgeActive: {
    backgroundColor: theme.colors.accent,
  },
  indexBadgeText: {
    color: theme.colors.foregroundMuted,
    fontSize: 11,
    fontWeight: theme.fontWeight.semibold,
  },
  indexBadgeTextActive: {
    color: theme.colors.surface0,
  },
  kindTag: {
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: 2,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  kindTagText: {
    color: theme.colors.foregroundMuted,
    fontSize: 11,
    fontWeight: theme.fontWeight.medium,
  },
  metaChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  metaChipText: {
    color: theme.colors.foregroundMuted,
    fontSize: 11,
    fontWeight: theme.fontWeight.medium,
  },
  // Phones give the question the screen: a narrow gutter, and the first card starts at the top.
  mainContent: {
    padding: { xs: theme.spacing[2], md: theme.spacing[4] },
    paddingBottom: theme.spacing[8],
  },
  mainContentCentered: {
    flexGrow: 1,
  },
  mainContentWithPager: {
    padding: { xs: theme.spacing[2], md: theme.spacing[4] },
    // Clears the floating pager, so the last card's buttons are never under it.
    paddingBottom: theme.spacing[16],
  },
  pagerDock: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: theme.spacing[3],
    alignItems: "center",
  },
  pager: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
    ...theme.shadow.md,
  },
  pagerButton: {
    width: 44,
    height: 44,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  pagerButtonDisabled: { opacity: theme.opacity[50] },
  pagerText: {
    minWidth: 48,
    textAlign: "center",
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    fontVariant: ["tabular-nums"],
  },
  mainInner: {
    width: "100%",
    gap: { xs: theme.spacing[2], md: theme.spacing[4] },
  },
  mainInnerGrow: {
    flexGrow: 1,
  },
  emptyCenterWrap: {
    flexGrow: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  decisionCard: {
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.appearance ? "transparent" : theme.colors.controlBorder,
    backgroundColor: theme.colors.surface1,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: { xs: 0, md: theme.spacing[2] },
  },
  // The outline link carries the highlight; only plugin themes also outline the card.
  decisionCardActive: {
    borderColor: theme.appearance ? "transparent" : theme.colors.accent,
  },
  emptyBox: {
    width: "100%",
    maxWidth: 460,
    alignSelf: "center",
    paddingVertical: theme.spacing[8],
    paddingHorizontal: theme.spacing[4],
    alignItems: "center",
    gap: theme.spacing[4],
  },
  emptyCopy: {
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  emptyTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    textAlign: "center",
  },
  emptySubtitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  answeredSection: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.divider,
    paddingTop: theme.spacing[2],
  },
}));
