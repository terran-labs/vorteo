import { LoadingSpinner } from "@/components/ui/loading-spinner";
import {
  TaskCardRow,
  TaskCardRowLeading,
  useTaskCardRowActionStyle,
} from "@/agent-stream/task-card-row";
import { TruncatedText } from "@/components/ui/truncated-text";
import { useCardDisclosure } from "@/agent-stream/use-card-disclosure";
import { CardDisclosure, CollapsibleCardBody } from "@/agent-stream/card-disclosure";
import { CardTriageStrip, type CardHeaderSummary } from "@/agent-stream/card-triage-strip";
import { CardHeaderStatus } from "@/components/ui/card-header-status";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import {
  TaskCard,
  TaskCardHeader,
  TaskCardAction,
  TaskCardActions,
  taskCardActionStyle,
} from "@/agent-stream/task-card";
import { useIsDockedChrome, useIsHairlineAffordance } from "@/appearance/shape";
import { QueueMessageIndicator } from "./queue-indicator";
import {
  TASK_CARD_BODY_INSET,
  TASK_CARD_ICON_CENTER,
  taskCardStyles,
} from "@/agent-stream/task-card-styles";
import { DraggableList, type DraggableRenderItemInfo } from "@/components/draggable-list";
import { ListDragHandle } from "@/components/list-drag-handle";
import { QueueDragScrollContext } from "./drag-scroll";
import { queueReorderAction } from "./reorder";
import { SharedQueueAttachments } from "./shared-attachments";
import { QueueAttachmentSummary } from "./attachment-summary";
import { ArrowUp, Pencil, RotateCw, Play, Pause, MoreVertical } from "lucide-react-native";
import { useVortonTouch } from "@/vorton-touch";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { isQueueGoalError } from "./goal-error";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { profileSwitchEndpointLabel } from "@/profile-switch/label";
import { requireQueueClient } from "./runtime";
import { useReportActionError } from "@/hooks/use-action-error";
import { useToast } from "@/contexts/toast-context";
import { toErrorMessage } from "@/utils/error-messages";
import { useCallback, useState, useRef, useContext, useEffect, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import type { QueueItem, QueueSnapshot } from "@getpaseo/protocol/message-queue";
import { Button } from "@/components/ui/button";
import { QueueEditDraftProvider, useQueueEditDrafts } from "./edit-draft-context";
import { reviewRejectedQueueEdit } from "./edit-draft-runtime";
import type { QueueEditDraft } from "./edit-draft";
import { type MessageQueueControl } from "./use-message-queue";
import { canKeepRejectedChange, isSupersededEdit, type OutboxRecord } from "./outbox-record";
import { useSessionStore } from "@/stores/session-store";
import { isUsageLimitHeld } from "@/usage-limit/model";
import { formatMessageTimestamp } from "@/utils/time";

function describePendingChange(record: OutboxRecord): string {
  const operation = record.operation;
  switch (operation.kind) {
    case "enqueue":
    case "edit": {
      if (operation.text.trim()) return operation.text;
      const names = [
        ...operation.attachments.map((attachment) => attachment.fileName),
        ...record.localAttachments.map((attachment) => attachment.metadata.fileName ?? "Image"),
      ];
      return names.length ? [...new Set(names)].join(", ") : "Attached context";
    }
    case "pause":
      return operation.paused ? "Pause queue" : "Resume queue";
    case "reorder":
      return "Reorder queued messages";
    case "delete":
      return "Remove queued message";
    case "send_now":
      return "Send queued message now";
    case "resolve":
      return operation.action === "retry" ? "Retry queued message" : "Discard queued message";
  }
}

export function SharedQueueView(props: {
  serverId: string;
  agentId: string;
  control: MessageQueueControl;
  goalErrorHandled?: boolean;
  reviewRequest?: number;
}) {
  return (
    <QueueEditDraftProvider serverId={props.serverId} agentId={props.agentId}>
      <QueueViewContent {...props} />
    </QueueEditDraftProvider>
  );
}

function QueueViewContent({
  serverId,
  agentId,
  control,
  goalErrorHandled = false,
  reviewRequest = 0,
}: {
  serverId: string;
  agentId: string;
  control: MessageQueueControl;
  goalErrorHandled?: boolean;
  reviewRequest?: number;
}) {
  const [expanded, setExpanded] = useCardDisclosure("queue");
  useEffect(() => {
    if (reviewRequest > 0) setExpanded(true);
  }, [reviewRequest, setExpanded]);
  const toggleExpanded = useCallback(() => setExpanded((value) => !value), [setExpanded]);
  const edits = useQueueEditDrafts();
  const quotaHeld = useSessionStore((state) => {
    const session = state.sessions?.[serverId];
    const agent = session?.agentDetails?.get?.(agentId) ?? session?.agents?.get?.(agentId);
    return isUsageLimitHeld(agent?.usageLimitHold);
  });
  // Queued messages start a new turn, so they wait while the agent works.
  const agentWorking = useSessionStore((state) => {
    const session = state.sessions?.[serverId];
    const agent = session?.agentDetails?.get?.(agentId) ?? session?.agents?.get?.(agentId);
    return agent?.status === "running";
  });
  const snapshot = control.snapshot;
  const { rows, recovery } = useMemo(
    () => buildQueueRows(snapshot?.items, edits.drafts, control.pending),
    [snapshot?.items, edits.drafts, control.pending],
  );
  const pendingSwitch = snapshot?.pendingProfileSwitch;
  const deliveryError =
    snapshot?.deliveryError && !(goalErrorHandled && isQueueGoalError(snapshot.deliveryError));
  if (!control.visible) return null;
  const switchCard = pendingSwitch ? (
    <PendingSwitchCard
      serverId={serverId}
      agentId={agentId}
      pending={pendingSwitch}
      queuedCount={rows.length}
    />
  ) : null;
  // Cached rows stay readable while the host renegotiates capabilities.
  // In-flight commands alone should never leave an empty card.
  const hasContent = rows.length || recovery.length || edits.error || deliveryError;
  if (!(hasContent || cardStaysOpen(control))) return switchCard;
  return (
    <>
      {switchCard}
      <TaskCard flushBody testID="shared-message-queue" bodyVisible={expanded}>
        <TaskCardHeader testID="message-queue-header">
          <QueueHeader
            count={rows.length}
            control={control}
            expanded={expanded}
            toggleExpanded={toggleExpanded}
            quotaHeld={quotaHeld}
            agentWorking={agentWorking}
            goalErrorHandled={goalErrorHandled}
          />
        </TaskCardHeader>

        <CollapsibleCardBody expanded={expanded} testID="message-queue-body">
          {deliveryError ? <QueueDeliveryError control={control} /> : null}
          {edits.error ? (
            <Text style={[styles.error, taskCardStyles.proseInset]} accessibilityRole="alert">
              {toErrorMessage(edits.error)}
            </Text>
          ) : null}
          {control.error ? (
            <View style={styles.row}>
              <Text style={[styles.error, taskCardStyles.proseInset]} accessibilityRole="alert">
                {control.error}
              </Text>
              <Button
                variant="ghost"
                size="sm"
                style={styles.compactInlineAction}
                hitSlop={COMPACT_ACTION_HIT_SLOP}
                onPress={control.refresh}
              >
                Retry
              </Button>
            </View>
          ) : null}
          <QueueAgentReview control={control} />
          <View>
            <QueueRows rows={rows} control={control} serverId={serverId} agentId={agentId} />
            {recovery.map((record) => (
              <PendingRow key={record.operation.operationId} record={record} control={control} />
            ))}
          </View>
        </CollapsibleCardBody>
      </TaskCard>
    </>
  );
}

const QUEUE_HEADER_STATUS_LABELS = {
  offline: "Offline",
  paused: "Paused",
  held: "Held",
  waitingForTurn: "Sends when this turn ends",
};

interface QueueHeaderStatusInput {
  connected: boolean;
  paused: boolean;
  quotaHeld: boolean;
  waitingForTurn: boolean;
}

export function queueHeaderStatus({
  connected,
  paused,
  quotaHeld,
  waitingForTurn,
}: QueueHeaderStatusInput): keyof typeof QUEUE_HEADER_STATUS_LABELS | null {
  if (!connected) return "offline";
  if (paused) return "paused";
  if (quotaHeld) return "held";
  if (waitingForTurn) return "waitingForTurn";
  return null;
}

function QueueHeader({
  count,
  control,
  expanded,
  toggleExpanded,
  quotaHeld,
  agentWorking,
  goalErrorHandled,
}: {
  control: MessageQueueControl;
  count: number;
  expanded: boolean;
  toggleExpanded: () => void;
  quotaHeld: boolean;
  agentWorking: boolean;
  goalErrorHandled: boolean;
}) {
  const snapshot = control.snapshot;
  const waitingForTurn = Boolean(
    agentWorking && snapshot?.items.some((item) => item.delivery.status === "queued"),
  );
  const status = queueHeaderStatus({
    connected: control.connected,
    paused: snapshot?.paused === true,
    quotaHeld,
    waitingForTurn,
  });
  const hasOwnDeliveryError = Boolean(
    snapshot?.deliveryError && !(goalErrorHandled && isQueueGoalError(snapshot.deliveryError)),
  );
  const countBadge = useMemo(
    () => (
      <QueueCountBadge
        count={count}
        paused={snapshot?.paused === true}
        quotaHeld={quotaHeld}
        hasError={hasOwnDeliveryError}
      />
    ),
    [count, hasOwnDeliveryError, quotaHeld, snapshot?.paused],
  );
  // Avoid repeating Paused / Held beside the triage pill when items already carry that word.
  const pillCarriesStatus = count > 0 && (status === "paused" || status === "held");
  let statusLabel: string | null =
    status && !pillCarriesStatus ? QUEUE_HEADER_STATUS_LABELS[status] : null;
  // The pending-switch card above already says why the queue waits.
  if (snapshot?.pendingProfileSwitch) statusLabel = count > 0 ? "Held for switch" : null;
  const toggle = useCallback(() => {
    if (snapshot)
      void control
        .mutate({
          kind: "pause",
          paused: !snapshot.paused,
          expectedRevision: snapshot.revision,
        })
        .catch(() => {});
  }, [control, snapshot]);
  const headerStatus = useMemo(
    () => <CardHeaderStatus text={statusLabel} testID="message-queue-header-status" />,
    [statusLabel],
  );
  return (
    <>
      <CardDisclosure
        icon={HEADING_ICON}
        trailing={headerStatus}
        title="Queue"
        expanded={expanded}
        onPress={toggleExpanded}
        testID="message-queue-toggle"
        triage={countBadge}
      />
      <TaskCardActions>
        <TaskCardAction
          iconOnly
          accessibilityLabel={snapshot?.paused ? "Resume queue" : "Pause queue"}
          testID="message-queue-pause-resume"
          leftIcon={snapshot?.paused ? Play : Pause}
          disabled={!control.canMutate || !snapshot}
          onPress={toggle}
        />
        <QueueHeaderMenu control={control} />
      </TaskCardActions>
    </>
  );
}

/** Rarely used queue settings, kept out of the card body. */
function QueueHeaderMenu({ control }: { control: MessageQueueControl }) {
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const hairline = useIsHairlineAffordance();
  const { setReview } = control;
  const enabled = control.snapshot?.review?.enabled === true;
  const toggle = useCallback(() => setReview(!enabled), [enabled, setReview]);
  // Its only entry needs a Host that offers queue review.
  if (!control.review || !control.snapshot) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        accessibilityRole="button"
        accessibilityLabel="Queue options"
        testID="message-queue-options"
        style={[
          taskCardActionStyle({ iconOnly: true, docked, hairline, touch, selected: undefined }),
          styles.headerMenuTrigger,
        ]}
      >
        <ThemedMore size={16} uniProps={mutedIconMapping} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" width={260} sheetTitle="Queue options">
        <DropdownMenuItem
          disabled={!control.canMutate}
          onSelect={toggle}
          testID="message-queue-agent-review-toggle"
          description={
            enabled ? undefined : "It can read waiting messages and take one into its current turn."
          }
        >
          {enabled ? "Stop the agent reading ahead" : "Let the agent read ahead"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type QueueDisplayItem = (
  | { id: string; shared: QueueItem; local: null }
  | { id: string; shared: null; local: OutboxRecord }
) & {
  current?: QueueItem;
  editing: QueueEditDraft[];
  saving?: OutboxRecord;
  sending?: boolean;
};

const queueItemKey = (item: QueueDisplayItem) => item.id;

// One row per message across host acknowledgement, local saves and recovered drafts.
// Map insertion order keeps the host order first, then drafts and unsynced messages.
function buildQueueRows(
  items: QueueItem[] = [],
  drafts: QueueEditDraft[],
  pending: OutboxRecord[],
) {
  const rows = new Map<string, QueueDisplayItem>();
  const recovery: OutboxRecord[] = [];
  for (const item of items) {
    rows.set(item.id, { id: item.id, shared: item, current: item, local: null, editing: [] });
  }
  for (const draft of drafts) {
    const { id } = draft.original;
    const row = rows.get(id);
    if (row) row.editing.push(draft);
    else rows.set(id, { id, shared: draft.original, local: null, editing: [draft] });
  }
  for (const record of pending) {
    const op = record.operation;
    if (op.kind === "enqueue") {
      const id = op.messageId;
      const row = rows.get(id);
      if (!row) rows.set(id, { id, shared: null, local: record, editing: [] });
      else if (record.error && row.current) recovery.push(record);
    } else if (record.error || record.dismissed) {
      recovery.push(record);
    } else if (op.kind === "edit" || op.kind === "send_now") {
      const row = rows.get(op.messageId);
      if (!row) continue;
      if (op.kind === "edit") row.saving ??= record;
      else row.sending = true;
    }
  }
  return { rows: Array.from(rows.values()), recovery };
}

function QueueRows({
  rows,
  control,
  serverId,
  agentId,
}: {
  rows: QueueDisplayItem[];
  control: MessageQueueControl;
  serverId: string;
  agentId: string;
}) {
  const snapshot = control.snapshot;
  const [savingOrder, setSavingOrder] = useState(false);
  const reportError = useReportActionError();
  const startedRevision = useRef<number | null>(null);
  const edits = useQueueEditDrafts();
  const onDragActive = useContext(QueueDragScrollContext);
  const release = useCallback(() => onDragActive(false), [onDragActive]);
  useEffect(() => release, [release]);
  const enabled =
    control.canMutate &&
    !edits.drafts.length &&
    !control.pending.some((record) => record.operation.kind === "enqueue") &&
    !savingOrder &&
    !!snapshot &&
    snapshot.items.length > 1 &&
    snapshot.items.every((item) => item.delivery.status === "queued");
  const begin = useCallback(() => {
    startedRevision.current = snapshot?.revision ?? null;
    onDragActive(true);
  }, [snapshot, onDragActive]);
  const drop = useCallback(
    (reordered: QueueDisplayItem[]) => {
      release();
      const items = reordered.flatMap((row) => (row.shared ? [row.shared] : []));
      if (!snapshot || !control.canMutate) return;
      try {
        const action = queueReorderAction(snapshot, startedRevision.current, items);
        if (!action) return;
        setSavingOrder(true);
        return control.mutate(action).finally(() => setSavingOrder(false));
      } catch (failure) {
        reportError(failure);
      }
    },
    [snapshot, control, release, reportError],
  );
  const renderRow = useCallback(
    (info: DraggableRenderItemInfo<QueueDisplayItem>) => (
      <QueueRow
        item={info.item}
        control={control}
        serverId={serverId}
        agentId={agentId}
        dragInfo={info}
        reorderEnabled={enabled}
      />
    ),
    [control, serverId, agentId, enabled],
  );
  return (
    <DraggableList
      data={rows}
      keyExtractor={queueItemKey}
      renderItem={renderRow}
      onDragBegin={begin}
      onDragEnd={drop}
      onDragRelease={release}
      scrollEnabled={false}
      useDragHandle
      touchActivation="movement"
    />
  );
}

function QueueCountBadge({
  count,
  paused,
  quotaHeld,
  hasError,
}: {
  count: number;
  paused: boolean;
  quotaHeld: boolean;
  hasError: boolean;
}) {
  const summary = useMemo<CardHeaderSummary>(() => {
    if (count === 0) return { pills: [], accessibilityLabel: "0 queued messages" };
    if (hasError || paused || quotaHeld) {
      let stateWord = "held";
      if (hasError) stateWord = "failed";
      else if (paused) stateWord = "paused";
      return {
        pills: [
          {
            tone: hasError ? "failed" : "needs_input",
            mark: hasError ? "failed" : "needs_input",
            label: `${count} ${stateWord}`,
            narrowLabel: String(count),
            accessibilityLabel: `${count} queued messages (${stateWord})`,
            testID: "message-queue-card-count",
          },
        ],
        accessibilityLabel: `${count} queued messages (${stateWord})`,
      };
    }
    return {
      pills: [
        {
          tone: "waiting",
          mark: "waiting",
          label: `${count} queued`,
          narrowLabel: String(count),
          accessibilityLabel: `${count} queued messages`,
          testID: "message-queue-card-count",
        },
      ],
      accessibilityLabel: `${count} queued messages`,
    };
  }, [count, hasError, paused, quotaHeld]);
  return <CardTriageStrip summary={summary} />;
}

/** A scheduled profile switch: what will happen, from and to, and the way to call it off. */
function PendingSwitchCard({
  serverId,
  agentId,
  pending,
  queuedCount,
}: {
  serverId: string;
  agentId: string;
  pending: { id: string; provider: string };
  queuedCount: number;
}) {
  const reportError = useReportActionError();
  const { entries } = useProvidersSnapshot(serverId, { cwd: null });
  const target = profileSwitchEndpointLabel(pending, entries);
  const sourceProvider = useSessionStore((state) => {
    const session = state.sessions?.[serverId];
    const agent = session?.agentDetails?.get?.(agentId) ?? session?.agents?.get?.(agentId);
    return agent?.provider ?? null;
  });
  const source = sourceProvider
    ? profileSwitchEndpointLabel({ provider: sourceProvider }, entries)
    : null;
  const cancel = useCallback(() => {
    void Promise.resolve()
      .then(() =>
        requireQueueClient(serverId).switchAgentProfile(agentId, {
          provider: pending.provider,
          cancelAfterTurnId: pending.id,
        }),
      )
      .catch(reportError);
  }, [serverId, agentId, pending, reportError]);
  return (
    <TaskCard scrollBody={false} testID="pending-profile-switch">
      <View style={styles.switchCard}>
        <View style={styles.switchText}>
          <Text style={styles.switchTitle} accessibilityRole="header">
            Switching to {target} after this turn
          </Text>
          <Text style={styles.secondary}>
            This thread will move to {target} as soon as the current turn finishes.
            {pendingSwitchQueueNote(queuedCount, target)}
          </Text>
          {source && source !== target ? (
            <View style={styles.switchRoute}>
              <Text style={styles.switchChip} numberOfLines={1}>
                {source}
              </Text>
              <Text style={styles.secondary}>→</Text>
              <Text style={[styles.switchChip, styles.switchChipTarget]} numberOfLines={1}>
                {target}
              </Text>
            </View>
          ) : null}
        </View>
        <Button
          variant="outline"
          size="sm"
          onPress={cancel}
          accessibilityLabel={`Cancel switch to ${target}`}
          testID="pending-profile-switch-cancel"
        >
          Cancel switch
        </Button>
      </View>
    </TaskCard>
  );
}

/** Mirrors the host's rule for what an agent may read during a turn; the host decides. */
function openToAgentReview(item: QueueItem): boolean {
  return (
    item.review?.composed === true &&
    item.review.private !== true &&
    item.delivery.status === "queued" &&
    !item.sendNow &&
    !isBeingEdited(item) &&
    item.attachments.length === 0 &&
    !item.context?.length &&
    // A command runs only when it is sent as a message, as in the Host's `reviewable`.
    !item.text.trimStart().startsWith("/")
  );
}

function describeAgentReview(snapshot: QueueSnapshot): string {
  // The Host shows the agent nothing in either state, so the card must not say it can look.
  if (snapshot.pendingProfileSwitch) return "Agent can't read ahead while a switch waits";
  if (snapshot.paused) return "Agent can't read ahead while the queue is paused";
  const total = snapshot.items.length;
  if (total === 0) return "Agent can read ahead";
  const open = snapshot.items.filter(openToAgentReview).length;
  return `Agent can read ahead: ${open} of ${total} ${total === 1 ? "message" : "messages"}`;
}

/** What review means for one message, or null when there is nothing to say. */
function describeItemReview(item: QueueItem, snapshot: QueueSnapshot | undefined): string | null {
  if (!snapshot?.review?.enabled) return null;
  if (item.review?.private) return "Hidden from the agent until sent";
  if (item.review?.previewedRevision === item.revision && openToAgentReview(item))
    return "Read by the agent, still waiting";
  return null;
}

const SHOWN_PICKUPS = 3;

/**
 * An empty queue still shows its card for a host error, and while review is on, so the switch
 * to turn it off and its receipts stay reachable.
 */
function cardStaysOpen(control: MessageQueueControl): boolean {
  return control.snapshot?.review?.enabled === true || Boolean(control.supported && control.error);
}

/** While review is on: one line saying how much it exposes, then what the agent took. */
function QueueAgentReview({ control }: { control: MessageQueueControl }) {
  const { snapshot } = control;
  const pickups = useMemo(
    () => (snapshot?.review?.pickups ?? []).slice(-SHOWN_PICKUPS).toReversed(),
    [snapshot?.review?.pickups],
  );
  if (!control.review || !snapshot?.review?.enabled) return null;
  return (
    <View testID="message-queue-agent-review">
      <Text style={[styles.secondary, taskCardStyles.proseInset]}>
        {describeAgentReview(snapshot)}
      </Text>
      {pickups.map((pickup) => (
        <Text
          key={pickup.messageId}
          style={[styles.secondary, taskCardStyles.proseInset]}
          testID={`queue-pickup-${pickup.messageId}`}
        >
          Taken into a running turn, {formatMessageTimestamp(new Date(pickup.acceptedAt))}: “
          {pickup.excerpt}” Reason: {pickup.reason}
        </Text>
      ))}
    </View>
  );
}

function pendingSwitchQueueNote(count: number, target: string): string {
  if (count === 0) return "";
  if (count === 1) return ` Your queued message waits until then and is sent to ${target}.`;
  return ` Your ${count} queued messages wait until then and are sent to ${target}.`;
}

function QueueDeliveryError({ control }: { control: MessageQueueControl }) {
  const snapshot = control.snapshot;
  const retry = useCallback(() => {
    if (!snapshot) return;
    void control
      .mutate({
        kind: "pause",
        paused: false,
        expectedRevision: snapshot.revision,
      })
      .catch(() => {});
  }, [control, snapshot]);
  if (!snapshot?.deliveryError) return null;
  return (
    <View style={styles.row}>
      <Text style={[styles.error, taskCardStyles.proseInset]} accessibilityRole="alert">
        {toErrorMessage(snapshot.deliveryError)}
      </Text>
      {!isQueueGoalError(snapshot.deliveryError) ? (
        <Button
          variant="ghost"
          size="sm"
          style={styles.inlineAction}
          accessibilityLabel="Retry delivery"
          leftIcon={RotateCw}
          disabled={!control.canMutate}
          onPress={retry}
        />
      ) : null}
    </View>
  );
}

function PendingRow({ record, control }: { record: OutboxRecord; control: MessageQueueControl }) {
  const attachments = pendingAttachments(record);
  return (
    <View style={taskCardStyles.item}>
      <TaskCardRow>
        <TaskCardRowLeading>
          <QueueMessageIndicator record={record} />
          <QueueAttachmentSummary
            count={attachments.length}
            hasMedia={attachments.some((attachment) => attachment.kind === "image")}
          />
        </TaskCardRowLeading>
        <TruncatedText
          selectable
          style={[taskCardStyles.rowText, styles.summaryText]}
          numberOfLines={2}
          ellipsizeMode="tail"
        >
          {describePendingChange(record)}
        </TruncatedText>
      </TaskCardRow>
      <PendingRecovery record={record} control={control} />
    </View>
  );
}

function PendingRecovery({
  record,
  control,
}: {
  record: OutboxRecord;
  control: MessageQueueControl;
}) {
  const reportError = useReportActionError();
  const keepCopy = useCallback(() => {
    void control.keepLocalCopy(record).catch(reportError);
  }, [control, record, reportError]);
  const dismiss = useCallback(() => {
    void control.dismissCommand(record).catch(reportError);
  }, [control, record, reportError]);
  const removeCopy = useCallback(() => {
    void control.removeLocalCopy(record).catch(reportError);
  }, [control, record, reportError]);
  const retry = useCallback(() => {
    void control.retry(record).catch(reportError);
  }, [record, control, reportError]);
  const noteInset = useQueueRowNoteInset();
  if (isSupersededEdit(record)) return <SupersededEditRecovery record={record} control={control} />;
  return (
    <View>
      {record.error && !record.dismissed ? (
        <Text style={[styles.secondary, noteInset]}>Could not synchronize</Text>
      ) : null}
      {record.dismissed ? (
        <Text style={[styles.secondary, noteInset]}>
          Kept locally. This change will not be sent.
        </Text>
      ) : null}
      {record.error && !record.dismissed ? (
        <Text style={[styles.error, noteInset]} accessibilityRole="alert">
          {toErrorMessage(record.error.message)}
        </Text>
      ) : null}
      {record.error && !record.dismissed ? (
        <Button
          variant="ghost"
          size="sm"
          style={styles.inlineAction}
          disabled={!control.connected}
          onPress={retry}
        >
          Retry synchronization
        </Button>
      ) : null}
      <ReviewRejectedEdit record={record} control={control} />
      {/* Commands such as pause or delete have no content worth keeping a copy of. */}
      {canKeepRejectedChange(record) && record.operation.kind === "edit" ? (
        <Button variant="ghost" size="sm" style={styles.inlineAction} onPress={keepCopy}>
          Keep local copy and continue queue
        </Button>
      ) : null}
      {canKeepRejectedChange(record) && record.operation.kind !== "edit" ? (
        <Button variant="ghost" size="sm" style={styles.inlineAction} onPress={dismiss}>
          Dismiss
        </Button>
      ) : null}
      {record.dismissed ? (
        <Button variant="ghost" size="sm" style={styles.inlineAction} onPress={removeCopy}>
          Remove local copy
        </Button>
      ) : null}
    </View>
  );
}

/** Says what happened to the message an edit targeted, and lets the owner keep the edit. */
function SupersededEditRecovery({
  record,
  control,
}: {
  record: OutboxRecord;
  control: MessageQueueControl;
}) {
  const reportError = useReportActionError();
  const [busy, setBusy] = useState(false);
  const operation = record.operation;
  const current =
    operation.kind === "edit"
      ? control.snapshot?.items.find((item) => item.id === operation.messageId)
      : undefined;
  const deliveredAt = useDeliveredAt(record);
  const sendAsNew = useCallback(() => {
    setBusy(true);
    void control
      .sendEditAsNewMessage(record)
      .catch(reportError)
      .finally(() => setBusy(false));
  }, [control, record, reportError]);
  const discard = useCallback(() => {
    void control.removeLocalCopy(record).catch(reportError);
  }, [control, record, reportError]);
  const code = record.error?.code;
  const noteInset = useQueueRowNoteInset();
  return (
    <View>
      <Text style={[styles.secondary, noteInset]} accessibilityRole="alert">
        {describeSupersededEdit(code, current, deliveredAt)}
      </Text>
      {code === "revision_conflict" && current?.delivery.status === "queued" ? (
        <ReviewRejectedEdit record={record} control={control} />
      ) : null}
      <Button
        variant="ghost"
        size="sm"
        style={styles.inlineAction}
        disabled={busy}
        onPress={sendAsNew}
      >
        Send my edit as a new message
      </Button>
      <Button
        variant="ghost"
        size="sm"
        style={styles.inlineAction}
        disabled={busy}
        onPress={discard}
      >
        Discard my edit
      </Button>
    </View>
  );
}

function describeSupersededEdit(
  code: string | undefined,
  current: QueueItem | undefined,
  deliveredAt: number | null,
): string {
  if (code === "revision_conflict")
    return "This message was changed in another window before your edit arrived. Your edit was not sent.";
  if (code === "delivery_conflict" && current) {
    if ("startedAt" in current.delivery)
      return `This message started sending at ${formatMessageTimestamp(new Date(current.delivery.startedAt))}, before your edit. Your edit was not sent.`;
  } else if (deliveredAt !== null) {
    return `This message was already sent at ${formatMessageTimestamp(new Date(deliveredAt))}, before your edit. Your edit was not sent.`;
  }
  return "This message left the queue before your edit arrived: it was sent, or removed in another window. Your edit was not sent.";
}

/**
 * When the edited message reached the thread: the latest loaded user message with
 * its original text, sent no earlier than it was queued. Null when it is not loaded.
 */
function useDeliveredAt(record: OutboxRecord): number | null {
  const original = record.original;
  return useSessionStore((state) => {
    const session = state.sessions[record.serverId];
    if (!original || !session) return null;
    const queuedAt = Date.parse(original.createdAt);
    let latest: number | null = null;
    for (const item of [
      ...(session.agentStreamTail.get(record.agentId) ?? []),
      ...(session.agentStreamHead.get(record.agentId) ?? []),
    ]) {
      if (item.kind !== "user_message" || item.text !== original.text) continue;
      const at = item.timestamp.getTime();
      if (at >= queuedAt && (latest === null || at > latest)) latest = at;
    }
    return latest;
  });
}

function ReviewRejectedEdit({
  record,
  control,
}: {
  record: OutboxRecord;
  control: MessageQueueControl;
}) {
  const { refresh } = useQueueEditDrafts();
  const reportError = useReportActionError();
  const [busy, setBusy] = useState(false);
  const operation = record.operation;
  const current =
    operation.kind === "edit"
      ? control.snapshot?.items.find((item) => item.id === operation.messageId)
      : undefined;
  const review = useCallback(() => {
    setBusy(true);
    void reviewRejectedQueueEdit(record, current)
      .then(refresh)
      .catch(reportError)
      .finally(() => setBusy(false));
  }, [record, current, refresh, reportError]);
  if (!record.error || operation.kind !== "edit") return null;
  return (
    <Button size="sm" variant="outline" disabled={busy} onPress={review}>
      {current?.delivery.status === "queued"
        ? "Review against current message"
        : "Review saved copy"}
    </Button>
  );
}

function pendingAttachments(record: OutboxRecord) {
  const operation = record.operation;
  if (operation.kind !== "enqueue" && operation.kind !== "edit") return [];
  return [...operation.attachments, ...record.localAttachments];
}

/** For the "Being edited" label only; the daemon's own clock decides what is held. */
function isBeingEdited(item: QueueItem): boolean {
  return !!item.editHold && Date.parse(item.editHold.expiresAt) > Date.now();
}

function describeQueuedMessage(item: QueueItem): string {
  return (
    item.text ||
    item.attachments.map((attachment) => attachment.fileName).join(", ") ||
    "Attached context"
  );
}

/** Passive lines under a waiting message: who is editing it and where it stands with review. */
function QueueRowNotes({ item, snapshot }: { item: QueueItem; snapshot?: QueueSnapshot }) {
  const reviewNote = describeItemReview(item, snapshot);
  const noteInset = useQueueRowNoteInset();
  return (
    <>
      {isBeingEdited(item) ? (
        <Text style={[styles.secondary, styles.passiveNote, noteInset]}>Being edited</Text>
      ) : null}
      {reviewNote ? (
        <Text style={[styles.secondary, styles.passiveNote, noteInset]}>{reviewNote}</Text>
      ) : null}
    </>
  );
}

function QueueRow({
  serverId,
  agentId,
  item: row,
  control,
  dragInfo,
  reorderEnabled,
}: {
  serverId: string;
  agentId: string;
  item: QueueDisplayItem;
  control: MessageQueueControl;
  dragInfo: DraggableRenderItemInfo<QueueDisplayItem>;
  reorderEnabled: boolean;
}) {
  const item = row.shared;
  const record = row.local;
  const savingRecord = record ?? row.saving ?? null;
  const attachments = row.shared ? row.shared.attachments : pendingAttachments(row.local);
  const text = row.shared ? describeQueuedMessage(row.shared) : describePendingChange(row.local);
  const edits = useQueueEditDrafts();
  const [opening, setOpening] = useState(false);
  const editing = opening || row.editing.length > 0;
  const reportError = useReportActionError();
  const toast = useToast();
  const editHold = control.editHold;
  const edit = useCallback(() => {
    if (!item) return;
    // COMPAT(messageQueueEditHold): added 2026-11-27, remove after 2027-05-27 once the daemon
    // floor holds edits. Older daemons cannot hold the message while it is edited.
    if (!editHold)
      toast.show("This message may be sent as it is while you edit it.", {
        variant: "warning",
        durationMs: 6000,
      });
    setOpening(true);
    void edits
      .open(item)
      .catch(reportError)
      .finally(() => setOpening(false));
  }, [edits, item, reportError, editHold, toast]);
  const [details, setDetails] = useState(false);
  const toggleDetails = useCallback(() => setDetails((value) => !value), []);
  return (
    <View
      style={[taskCardStyles.item, dragInfo.isActive && styles.dragActive]}
      testID={`queue-message-${row.id}`}
    >
      {editing ? (
        <QueueRowEditor row={row} text={text} />
      ) : (
        <TaskCardRow>
          <TaskCardRowLeading>
            <QueueMessageIndicator record={savingRecord}>
              {item ? (
                <ListDragHandle
                  inset={false}
                  info={dragInfo}
                  disabled={!reorderEnabled}
                  label="Reorder queued message"
                  testID={`queue-drag-${row.id}`}
                />
              ) : null}
            </QueueMessageIndicator>
            <QueueAttachmentSummary
              count={attachments.length}
              hasMedia={attachments.some((attachment) => attachment.kind === "image")}
            />
          </TaskCardRowLeading>
          <TruncatedText
            selectable={!!record}
            style={[taskCardStyles.rowText, styles.summaryText]}
            numberOfLines={2}
            ellipsizeMode="tail"
          >
            {text}
          </TruncatedText>
          {item ? (
            <QueueActions
              item={item}
              control={control}
              edit={edit}
              sending={!!row.sending}
              details={details}
              toggleDetails={toggleDetails}
            />
          ) : null}
        </TaskCardRow>
      )}
      {record ? <PendingRecovery record={record} control={control} /> : null}
      {item && !editing ? <QueueRowNotes item={item} snapshot={control.snapshot} /> : null}
      {item && details && !editing ? (
        <SharedQueueAttachments
          serverId={serverId}
          agentId={agentId}
          messageId={item.id}
          presentation={item}
        />
      ) : null}
      {item ? <QueueDeliveryNotice item={item} /> : null}
    </View>
  );
}

function QueueDeliveryNotice({ item }: { item: QueueItem }) {
  const noteInset = useQueueRowNoteInset();
  if (!("reason" in item.delivery)) return null;
  return (
    <>
      <Text style={[styles.error, noteInset]} accessibilityRole="alert">
        {toErrorMessage(item.delivery.reason)}
      </Text>
      {item.delivery.status === "uncertain" ? (
        <Text style={[styles.secondary, noteInset]}>
          The host could not confirm delivery. Retrying may send this message again.
        </Text>
      ) : null}
    </>
  );
}

// Start loading alongside the host edit hold. Only the edited row waits, even
// for a restored draft or a failed chunk request. Retrying never reopens a hold.
type EditorModule = typeof import("./edit-editor");
const EDITOR_LOAD_ATTEMPTS = 3;
const EDITOR_RETRY_DELAY_MS = 600;
let loadedEditor: EditorModule | undefined;

function QueueRowEditor({ row, text }: { row: QueueDisplayItem; text: string }) {
  const [editor, setEditor] = useState(loadedEditor);
  const [failed, setFailed] = useState(false);
  const retry = useCallback(() => setFailed(false), []);
  useEffect(() => {
    if (editor || failed) return;
    let active = true;
    async function load() {
      // A download can fail for a moment, as while the interface is being rebuilt or the
      // connection drops, so try again before asking the owner to.
      for (let attempt = 0; attempt < EDITOR_LOAD_ATTEMPTS; attempt++) {
        if (!active) return;
        try {
          loadedEditor = await import("./edit-editor");
          if (active) setEditor(loadedEditor);
          return;
        } catch (error) {
          // Recorded so a failure that persists can be diagnosed instead of guessed at.
          console.error("[queue] Could not load the message editor", error);
          await new Promise((resolve) =>
            setTimeout(resolve, EDITOR_RETRY_DELAY_MS * (attempt + 1)),
          );
        }
      }
      if (active) setFailed(true);
    }
    void load();
    return () => {
      active = false;
    };
  }, [editor, failed]);
  const touch = useVortonTouch();

  if (editor && row.editing.length) {
    return row.editing.map((draft) => (
      <editor.QueueEditEditor key={draft.id} draft={draft} current={row.current} />
    ));
  }
  return (
    <TaskCardRow>
      {/* Keeps the text where it sat before the edit, beside the handle's empty column. */}
      <View style={[taskCardStyles.rowHandle, touch && taskCardStyles.touchRowHandle]} />
      <TruncatedText style={[taskCardStyles.rowText, styles.summaryText]} numberOfLines={2}>
        {text}
      </TruncatedText>
      {failed ? (
        <Button variant="ghost" size="sm" onPress={retry}>
          Retry loading editor
        </Button>
      ) : (
        <View
          testID={row.editing.length ? "queue-edit-loading" : "queue-edit-opening"}
          accessibilityLabel="Opening editor"
        >
          <ThemedSendingSpinner size={18} />
        </View>
      )}
    </TaskCardRow>
  );
}

function QueueActions({
  item,
  control,
  edit,
  sending,
  details,
  toggleDetails,
}: {
  item: QueueItem;
  control: MessageQueueControl;
  edit: () => void;
  sending: boolean;
  details: boolean;
  toggleDetails: () => void;
}) {
  const rowActionStyle = useTaskCardRowActionStyle();
  const queued = item.delivery.status === "queued";
  const sendNow = useCallback(() => {
    // The daemon decides whether a held message may be sent now; this client's clock may differ.
    void control
      .mutate({
        kind: "send_now",
        messageId: item.id,
        expectedRevision: item.revision,
        expectedTurnId: control.activeTurnId,
      })
      .catch(() => {});
  }, [control, item]);
  const blocked = item.delivery.status === "uncertain" || item.delivery.status === "failed";
  const reviewChoice =
    control.review &&
    control.snapshot?.review?.enabled === true &&
    queued &&
    item.review?.composed === true;
  const hidden = item.review?.private === true;
  const { setPrivate } = control;
  const togglePrivate = useCallback(() => setPrivate(item, !hidden), [hidden, item, setPrivate]);
  const remove = useCallback(() => {
    void control
      .mutate({
        kind: "delete",
        messageId: item.id,
        expectedRevision: item.revision,
      })
      .catch(() => {});
  }, [control, item]);
  const retry = useCallback(() => {
    void control
      .mutate({
        kind: "resolve",
        action: "retry",
        messageId: item.id,
        expectedRevision: item.revision,
      })
      .catch(() => {});
  }, [control, item]);
  const discard = useCallback(() => {
    void control
      .mutate({
        kind: "resolve",
        action: "discard",
        messageId: item.id,
        expectedRevision: item.revision,
      })
      .catch(() => {});
  }, [control, item]);
  return (
    <View style={taskCardStyles.actions}>
      <QueuePrimaryActions
        queued={queued}
        canMutate={control.canMutate}
        sendRequested={!control.canSendNow}
        dispatching={item.delivery.status === "dispatching" || sending}
        edit={edit}
        sendNow={sendNow}
      />
      <DropdownMenu>
        <DropdownMenuTrigger
          accessibilityRole="button"
          accessibilityLabel="Queued message actions"
          style={[rowActionStyle, styles.menuTrigger]}
        >
          <ThemedMore size={16} uniProps={mutedIconMapping} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" width={260}>
          {item.attachments.length || item.context?.length ? (
            <DropdownMenuItem onSelect={toggleDetails}>
              {details ? "Hide attachments" : "View attachments"}
            </DropdownMenuItem>
          ) : null}
          {reviewChoice ? (
            <DropdownMenuItem disabled={!control.canMutate} onSelect={togglePrivate}>
              {hidden ? "Let the agent read this ahead" : "Hide from the agent until sent"}
            </DropdownMenuItem>
          ) : null}
          {queued ? (
            <DropdownMenuItem destructive disabled={!control.canMutate} onSelect={remove}>
              Remove message
            </DropdownMenuItem>
          ) : null}
          {blocked ? (
            <>
              <DropdownMenuItem disabled={!control.canMutate} onSelect={retry}>
                Retry delivery
              </DropdownMenuItem>
              <DropdownMenuItem destructive disabled={!control.canMutate} onSelect={discard}>
                Discard message
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

function QueuePrimaryActions({
  queued,
  canMutate,
  sendRequested,
  dispatching,
  edit,
  sendNow,
}: {
  queued: boolean;
  canMutate: boolean;
  sendRequested: boolean;
  dispatching: boolean;
  edit: () => void;
  sendNow: () => void;
}) {
  const touch = useVortonTouch();
  const rowActionStyle = useTaskCardRowActionStyle();
  if (!queued && !dispatching) return null;
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        style={rowActionStyle}
        leftIcon={Pencil}
        accessibilityLabel="Edit queued message"
        disabled={!canMutate || dispatching}
        onPress={edit}
      />
      <View style={styles.sendAction}>
        <Button
          size="sm"
          variant="ghost"
          style={rowActionStyle}
          leftIcon={ArrowUp}
          accessibilityLabel={dispatching ? "Sending queued message" : "Send queued message now"}
          disabled={!canMutate || sendRequested || dispatching}
          onPress={sendNow}
        />
        {dispatching ? (
          <View pointerEvents="none" style={styles.sendProgress} testID="queue-send-progress">
            <ThemedSendingSpinner size={touch ? 28 : 20} />
          </View>
        ) : null}
      </View>
    </>
  );
}

const ThemedSendingSpinner = withUnistyles(LoadingSpinner, (theme) => ({
  color: theme.colors.foregroundMuted,
}));

const ThemedMore = withUnistyles(MoreVertical);
const mutedIconMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

/**
 * Where a row's text starts: past the grab handle's column and the gap after it. Notes under a
 * row take the same indent, so nothing sits beneath the handle.
 */
const ROW_HANDLE_END = TASK_CARD_ICON_CENTER + 12;
const TOUCH_ROW_HANDLE_END = TASK_CARD_ICON_CENTER + 16;
const ROW_TEXT_GAP = 4;

function useQueueRowNoteInset() {
  return useVortonTouch() ? styles.touchRowNote : styles.rowNote;
}

/** Extends a compact inline action to a 44px touch target without adding line height. */
const COMPACT_ACTION_HIT_SLOP = { top: 8, bottom: 8, left: 4, right: 4 };

const styles = StyleSheet.create((theme) => ({
  sendAction: { position: "relative" },
  sendProgress: { position: "absolute", inset: 0, alignItems: "center", justifyContent: "center" },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  summaryText: { flex: 1, minWidth: 0 },
  headerMenuTrigger: { alignItems: "center", justifyContent: "center" },
  rowNote: { paddingLeft: ROW_HANDLE_END + ROW_TEXT_GAP, paddingRight: TASK_CARD_BODY_INSET },
  touchRowNote: {
    paddingLeft: TOUCH_ROW_HANDLE_END + ROW_TEXT_GAP,
    paddingRight: TASK_CARD_BODY_INSET,
  },
  switchCard: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  switchText: { flex: 1, minWidth: 220, gap: theme.spacing[1] },
  switchTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  switchRoute: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
    marginTop: theme.spacing[1],
  },
  switchChip: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 2,
    flexShrink: 1,
  },
  switchChipTarget: { color: theme.colors.foreground },
  heading: {
    flex: 1,
  },
  // Sits closer to its own message than to the next one.
  passiveNote: { marginTop: -theme.spacing[1], marginBottom: theme.spacing[2] },
  secondary: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  error: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.sm,
    flexShrink: 1,
  },
  inlineAction: { minHeight: 44, alignSelf: "flex-start" },
  // Sits on the error line without making it 44px tall; the hit slop keeps a touch-sized target.
  compactInlineAction: { alignSelf: "center" },
  menuTrigger: {
    alignItems: "center",
    justifyContent: "center",
  },
  dragActive: {
    backgroundColor: theme.appearance ? theme.colors.surfaceSidebarHover : theme.colors.surface2,
  },
  editorActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  editor: { gap: theme.spacing[2], paddingTop: theme.spacing[2] },
  input: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    minHeight: 80,
    padding: 0,
    borderWidth: 0,
    textAlignVertical: "top",
  },
}));

const HEADING_ICON = <TaskCardIcon kind="messages" />;
