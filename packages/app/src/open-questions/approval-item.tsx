import { useMutation } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react-native";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  Text,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { ScrollView } from "@/components/ui/scroll-view";
import { StyleSheet } from "react-native-unistyles";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { taskCardStyles } from "@/agent-stream/task-card-styles";
import { Button } from "@/components/ui/button";
import { FadeText } from "@/components/ui/fade-text";
import { LinkedText } from "@/components/ui/linked-text";
import { isNative, isWeb } from "@/constants/platform";
import { useSessionStore } from "@/stores/session-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { onOneLine } from "@/utils/one-line";
import { filledHoverStyle, hoverStyle } from "@/styles/hover";
import { useVortonTouch } from "@/vorton-touch";
import { openConversationTarget } from "./conversation-target";
import { onGoToThreadFromGlobal } from "./single-slot";
import {
  MAX_ACCEPT_LINES,
  classifyApprovalCommand,
  extractSafetyDetails,
  visibleText,
  type ThreadApproval,
} from "./global-model";

/** The command a tool approval would run, in full, or its input when it is not a shell command. */
export function approvalCommand(input: Record<string, unknown> | undefined): string {
  const command = input?.command;
  if (typeof command === "string") return command;
  // A provider's own question prompt: show what it asks, not its raw input.
  const asked = Array.isArray(input?.questions)
    ? input.questions.flatMap((item: unknown) => {
        const text = (item as { question?: unknown } | null)?.question;
        return typeof text === "string" && text.trim() ? [text.trim()] : [];
      })
    : [];
  if (asked.length > 0) return asked.join("\n");
  return JSON.stringify(input ?? {}, null, 2);
}

/**
 * A thread stopped on a tool approval, answerable here (#659). Accept is offered only after the
 * owner has expanded the full command once; until then the primary action opens the thread at
 * the approval. Deny is always one tap.
 */
export function ApprovalItem({
  approval,
  first,
  onBeforeNavigate,
  testIDPrefix = "global-approval",
}: {
  approval: ThreadApproval;
  first: boolean;
  onBeforeNavigate?: () => void;
  testIDPrefix?: string;
}) {
  const { request } = approval;
  const touchSize = useVortonTouch() ? styles.touch : undefined;
  const client = useSessionStore((state) => state.sessions[approval.serverId]?.client ?? null);
  const command = useMemo(() => approvalCommand(request.input), [request.input]);
  // A short, clean command is shown in full at once, so Accept is ready; anything
  // longer, escaped or over the line limit keeps the expand-and-read-to-the-end rule.
  const { shown, lines, firstLine, escaped, tooLong, answerableHere, isShortCommand } = useMemo(
    () => classifyApprovalCommand(command, request.kind, request.input),
    [command, request.kind, request.input],
  );
  const showFullImmediately = answerableHere && !tooLong && isShortCommand;
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  // Accept waits until every line has been on screen: the whole command fit in the box, or the
  // box was scrolled to its end. Expanding alone is not enough, since a long harmless prefix can
  // push the end of the command below the box.
  const [seenFull, setSeenFull] = useState(false);
  const box = useRef({ viewport: 0, content: 0 });
  const checkFits = useCallback(() => {
    const { viewport, content } = box.current;
    if (viewport > 0 && content > 0 && content <= viewport + 1) setSeenFull(true);
  }, []);
  const onBoxLayout = useCallback(
    (event: LayoutChangeEvent) => {
      box.current.viewport = event.nativeEvent.layout.height;
      checkFits();
    },
    [checkFits],
  );
  const onContentSize = useCallback(
    (_width: number, height: number) => {
      box.current.content = height;
      checkFits();
    },
    [checkFits],
  );
  const onBoxScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement, contentSize } = event.nativeEvent;
    if (contentOffset.y + layoutMeasurement.height >= contentSize.height - 2) setSeenFull(true);
  }, []);
  // Plan, mode and other approvals carry choices this card does not offer (#659).
  const mutation = useMutation({
    mutationFn: async (response: AgentPermissionResponse) => {
      if (!client) throw new Error("This host is not connected.");
      return client.respondToPermissionAndWait(approval.agentId, request.id, response, 15000);
    },
  });
  const { mutate, isPending, isError } = mutation;
  const accept = useCallback(
    () => mutate({ behavior: "allow", selectedActionId: "accept" }),
    [mutate],
  );
  const deny = useCallback(
    () => mutate({ behavior: "deny", selectedActionId: "deny", message: "Denied by user" }),
    [mutate],
  );
  const openThread = useCallback(() => {
    onGoToThreadFromGlobal();
    onBeforeNavigate?.();
    const askedSeq = request.metadata?.askedSeq;
    const askedEpoch = request.metadata?.askedEpoch;
    openConversationTarget(
      {
        serverId: approval.serverId,
        agentId: approval.agentId,
        kind: "permission",
        id: request.id,
        seq: typeof askedSeq === "number" ? askedSeq : null,
        epoch: typeof askedEpoch === "string" ? askedEpoch : null,
      },
      navigateToAgent,
    );
  }, [approval.agentId, approval.serverId, onBeforeNavigate, request.id, request.metadata]);
  const denyStyle = useMemo(() => [styles.deny, touchSize], [touchSize]);
  const canAccept = answerableHere && !tooLong && (isShortCommand || seenFull);
  const lineCount = lines.length === 1 ? "1 line" : `${lines.length} lines`;
  return (
    <View
      style={[styles.item, taskCardStyles.proseInset, !first && taskCardStyles.separator]}
      testID={`${testIDPrefix}-${request.id}`}
    >
      <ApprovalContext
        approval={approval}
        onGoToThread={canAccept ? openThread : undefined}
        testIDPrefix={testIDPrefix}
      />
      <ApprovalCommand
        requestId={request.id}
        testIDPrefix={testIDPrefix}
        shown={shown}
        firstLine={firstLine}
        lineCount={lineCount}
        showFullImmediately={showFullImmediately}
        expanded={expanded}
        onToggle={toggle}
        onBoxLayout={onBoxLayout}
        onContentSize={onContentSize}
        onBoxScroll={onBoxScroll}
      />
      <ApprovalNotices
        escaped={escaped}
        tooLong={tooLong}
        answerableHere={answerableHere}
        awaitingScroll={!showFullImmediately && expanded && !seenFull}
      />
      {isError ? (
        <Text style={styles.error} accessibilityRole="alert">
          The answer did not reach the thread. Try again, or go to the thread.
        </Text>
      ) : null}
      <View style={styles.actions}>
        {canAccept ? (
          <Button
            variant="default"
            size="md"
            style={touchSize}
            onPress={accept}
            disabled={isPending}
            testID={`${testIDPrefix}-accept-${request.id}`}
          >
            Accept
          </Button>
        ) : (
          <Button
            variant="default"
            size="md"
            style={touchSize}
            leftIcon={ArrowUpRight}
            onPress={openThread}
            accessibilityLabel={goToThreadLabel(approval)}
            testID={`${testIDPrefix}-open-${request.id}`}
          >
            Go to thread
          </Button>
        )}
        {answerableHere ? (
          <Button
            variant="secondary"
            size="md"
            style={denyStyle}
            textStyle={styles.denyText}
            onPress={deny}
            disabled={isPending}
            testID={`${testIDPrefix}-deny-${request.id}`}
          >
            Deny
          </Button>
        ) : null}
      </View>
    </View>
  );
}

/** The command: in full at once when short and clean, otherwise its first line with an expander. */
function ApprovalCommand({
  requestId,
  testIDPrefix,
  shown,
  firstLine,
  lineCount,
  showFullImmediately,
  expanded,
  onToggle,
  onBoxLayout,
  onContentSize,
  onBoxScroll,
}: {
  requestId: string;
  testIDPrefix: string;
  shown: string;
  firstLine: string;
  lineCount: string;
  showFullImmediately: boolean;
  expanded: boolean;
  onToggle: () => void;
  onBoxLayout: (event: LayoutChangeEvent) => void;
  onContentSize: (width: number, height: number) => void;
  onBoxScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
}) {
  if (showFullImmediately) {
    return (
      <Text
        style={styles.command}
        selectable={isNative || undefined}
        testID={`${testIDPrefix}-command-${requestId}`}
      >
        {shown}
      </Text>
    );
  }
  return (
    <>
      {expanded ? (
        <ScrollView
          style={styles.commandScroll}
          edgeFade={false}
          onLayout={onBoxLayout}
          onContentSizeChange={onContentSize}
          onScroll={onBoxScroll}
          scrollEventThrottle={64}
          testID={`${testIDPrefix}-command-${requestId}`}
        >
          <Text style={styles.command} selectable={isNative || undefined}>
            {shown}
          </Text>
        </ScrollView>
      ) : (
        <Text style={styles.command} selectable={isNative || undefined} numberOfLines={1}>
          {firstLine}
        </Text>
      )}
      <Button
        variant="ghost"
        size="sm"
        onPress={onToggle}
        testID={`${testIDPrefix}-expand-${requestId}`}
      >
        {expanded ? `Hide full command (${lineCount})` : `Show full command (${lineCount})`}
      </Button>
    </>
  );
}

function goToThreadLabel(approval: ThreadApproval): string {
  return `Go to thread: ${onOneLine(visibleText(approval.threadTitle))}`;
}

/** Which thread is stopped, in what mode and where, and why it asks. */
function ApprovalContext({
  approval,
  onGoToThread,
  testIDPrefix,
}: {
  approval: ThreadApproval;
  /** Absent while going to the thread is the row's main action, below the command. */
  onGoToThread: (() => void) | undefined;
  testIDPrefix: string;
}) {
  const touch = useVortonTouch();
  const goToThreadStyle = useMemo(() => [styles.goToThread, touch && styles.touch], [touch]);
  // A safety check's reason stands out, and so does what Vorteo's own scan found that deletes
  // (#659, part B).
  const { isSafetyStop, safetyReason, deleteFinding } = extractSafetyDetails(approval.request);
  return (
    <>
      <View style={styles.header}>
        {/* The title is the agent's own: quoted and without line breaks, so it can't read as
            reassurance. */}
        <Text selectable={isNative || undefined} style={styles.title} numberOfLines={2}>
          {`Thread “${onOneLine(visibleText(approval.threadTitle))}” is stopped until you answer.`}
        </Text>
        {onGoToThread ? (
          <Button
            variant="outline"
            size={touch ? "md" : "sm"}
            style={goToThreadStyle}
            leftIcon={ArrowUpRight}
            onPress={onGoToThread}
            accessibilityLabel={goToThreadLabel(approval)}
            testID={`${testIDPrefix}-open-${approval.request.id}`}
          >
            Go to thread
          </Button>
        ) : null}
      </View>
      {approval.modeLabel ? (
        <Text selectable={isNative || undefined} style={styles.muted}>
          {`This thread is in ${approval.modeLabel} mode.`}
        </Text>
      ) : null}
      {approval.cwd ? (
        <FadeText selectable={isNative || undefined} style={styles.muted}>
          {`Working directory: ${approval.cwd}`}
        </FadeText>
      ) : null}
      <ApprovalReason
        requestId={approval.request.id}
        testIDPrefix={testIDPrefix}
        safetyReason={isSafetyStop ? safetyReason : ""}
        description={approval.request.description}
      />
      {deleteFinding ? (
        <View style={styles.deletesCallout}>
          <Text
            selectable={isNative || undefined}
            style={styles.deletes}
            testID={`${testIDPrefix}-deletes-${approval.request.id}`}
          >
            {`Deletes: ${deleteFinding}`}
          </Text>
        </View>
      ) : null}
    </>
  );
}

/** Why the thread asks: a safety check's reason as a callout, otherwise the agent's description. */
function ApprovalReason({
  requestId,
  testIDPrefix,
  safetyReason,
  description,
}: {
  requestId: string;
  testIDPrefix: string;
  safetyReason: string;
  description: string | undefined;
}) {
  if (safetyReason) {
    return (
      <View style={styles.safetyCallout} testID={`${testIDPrefix}-safety-callout-${requestId}`}>
        <LinkedText selectable={isNative || undefined} style={styles.safetyCalloutText}>
          {safetyReason}
        </LinkedText>
      </View>
    );
  }
  if (!description) return null;
  return (
    <LinkedText selectable={isNative || undefined} style={styles.reason}>
      {description}
    </LinkedText>
  );
}

/** Why Accept is not offered, or what to look at before using it. */
function ApprovalNotices(props: {
  escaped: boolean;
  tooLong: boolean;
  answerableHere: boolean;
  awaitingScroll: boolean;
}) {
  const { escaped, tooLong, answerableHere, awaitingScroll } = props;
  return (
    <>
      {escaped ? (
        <Text style={styles.deletes}>
          This command contains hidden or control characters, shown as ⟨U+…⟩.
        </Text>
      ) : null}
      {answerableHere && tooLong ? (
        <Text style={styles.muted}>
          {`This command is longer than ${MAX_ACCEPT_LINES} lines. Go to the thread to answer it.`}
        </Text>
      ) : null}
      {answerableHere ? null : (
        <Text style={styles.muted}>
          This kind of approval has choices only the thread shows. Go to the thread to answer it.
        </Text>
      )}
      {answerableHere && awaitingScroll && !tooLong ? (
        <Text style={styles.muted}>Scroll to the end of the command to answer here.</Text>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  item: { gap: theme.spacing[1.5], paddingVertical: theme.spacing[2] },
  header: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  title: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  muted: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  reason: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  command: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  commandScroll: { maxHeight: 240 },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.base },
  safetyCallout: {
    backgroundColor: theme.colors.statusWarningTint,
    borderColor: theme.appearance ? "transparent" : theme.colors.statusWarning,
    borderWidth: theme.borderWidth[1],
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  safetyCalloutText: {
    color: theme.colors.statusWarning,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  deletesCallout: {
    backgroundColor: theme.colors.statusDangerTint,
    borderColor: theme.appearance ? "transparent" : theme.colors.statusDanger,
    borderWidth: theme.borderWidth[1],
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  deletes: {
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  touch: { minHeight: 44 },
  goToThread: {
    flexShrink: 0,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[3],
    ...filledHoverStyle(theme, theme.colors.surface3, {
      borderColor: theme.colors.controlBorderAccent,
    }),
  },
  deny: {
    borderWidth: theme.borderWidth[1],
    borderColor: theme.appearance ? "transparent" : theme.colors.statusDanger,
    backgroundColor: theme.colors.statusDangerTint,
    ...hoverStyle({
      borderColor: theme.appearance ? "transparent" : theme.colors.statusDanger,
      backgroundColor: theme.colors.statusDangerTint,
      opacity: 0.9,
    }),
  },
  denyText: { color: theme.colors.statusDanger },
}));
