import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { cancelOfflineQuestionAnswer } from "./flush";
import {
  useOfflineOutboxStore,
  type OfflineComposerMessageEntry,
  type OfflineQuestionAnswerEntry,
} from "./store";

export interface OfflineComposerOutboxBannerProps {
  serverId: string;
  agentId: string;
  isOnline: boolean;
  onRestoreText: (text: string) => void;
  onRetry: () => void;
}

function OfflineComposerRow({
  entry,
  isOnline,
  onRestoreText,
  onRetry,
}: {
  entry: OfflineComposerMessageEntry;
  isOnline: boolean;
  onRestoreText: (text: string) => void;
  onRetry: () => void;
}) {
  const removeEntry = useOfflineOutboxStore((state) => state.removeEntry);
  const retryEntry = useOfflineOutboxStore((state) => state.retryEntry);
  const failed = entry.status === "failed";

  const handleRestore = useCallback(() => {
    removeEntry(entry.id);
    onRestoreText(entry.text);
  }, [entry.id, entry.text, onRestoreText, removeEntry]);

  const handleRetry = useCallback(() => {
    retryEntry(entry.id);
    onRetry();
  }, [entry.id, onRetry, retryEntry]);

  const handleCancel = useCallback(() => {
    removeEntry(entry.id);
  }, [entry.id, removeEntry]);

  return (
    <View
      style={[styles.row, failed && styles.rowFailed]}
      testID={`offline-composer-entry-${entry.id}`}
    >
      <View style={styles.body}>
        <Text style={[styles.badge, failed && styles.badgeFailed]}>
          {failed ? "Not sent" : "Not sent yet (queued offline)"}
        </Text>
        <Text style={styles.preview} numberOfLines={2}>
          {entry.text}
        </Text>
        {failed && entry.failureReason ? (
          <Text style={styles.reason} numberOfLines={2}>
            {entry.failureReason}
          </Text>
        ) : null}
      </View>
      <View style={styles.actions}>
        <Button
          variant="ghost"
          size="sm"
          onPress={handleRestore}
          accessibilityLabel="Restore unsent message to composer"
          testID={`offline-composer-restore-${entry.id}`}
        >
          Edit
        </Button>
        {isOnline ? (
          <Button
            variant="ghost"
            size="sm"
            onPress={handleRetry}
            accessibilityLabel="Retry sending queued message"
            testID={`offline-composer-retry-${entry.id}`}
          >
            Retry
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          onPress={handleCancel}
          accessibilityLabel={failed ? "Dismiss failed message" : "Cancel queued message"}
          testID={`offline-composer-cancel-${entry.id}`}
        >
          {failed ? "Dismiss" : "Cancel"}
        </Button>
      </View>
    </View>
  );
}

/**
 * Shows plain-text composer messages waiting in the offline outbox (or refused on replay)
 * so nothing disappears silently and the owner can edit, retry, or cancel them, including
 * after a reload.
 */
export function OfflineComposerOutboxBanner({
  serverId,
  agentId,
  isOnline,
  onRestoreText,
  onRetry,
}: OfflineComposerOutboxBannerProps) {
  const allEntries = useOfflineOutboxStore((state) => state.entries);

  const entries = useMemo(
    () =>
      allEntries.filter(
        (entry): entry is OfflineComposerMessageEntry =>
          entry.kind === "composer_message" &&
          entry.serverId === serverId &&
          entry.agentId === agentId,
      ),
    [agentId, allEntries, serverId],
  );

  if (entries.length === 0) return null;

  return (
    <View style={styles.container} testID="offline-composer-outbox-banner">
      {entries.map((entry) => (
        <OfflineComposerRow
          key={entry.id}
          entry={entry}
          isOnline={isOnline}
          onRestoreText={onRestoreText}
          onRetry={onRetry}
        />
      ))}
    </View>
  );
}

export interface OfflineQuestionOutboxBannerProps {
  serverId?: string;
  agentId?: string;
  isOnline?: boolean;
  onRetry?: (serverId: string) => void;
}

function OfflineQuestionRow({
  entry,
  isOnline,
  onRetry,
}: {
  entry: OfflineQuestionAnswerEntry;
  isOnline?: boolean;
  onRetry?: (serverId: string) => void;
}) {
  const removeEntry = useOfflineOutboxStore((state) => state.removeEntry);
  const retryEntry = useOfflineOutboxStore((state) => state.retryEntry);
  const failed = entry.status === "failed";

  const handleRetry = useCallback(() => {
    retryEntry(entry.id);
    onRetry?.(entry.serverId);
  }, [entry.id, entry.serverId, onRetry, retryEntry]);

  const handleCancel = useCallback(() => {
    if (failed) removeEntry(entry.id);
    else cancelOfflineQuestionAnswer(entry);
  }, [entry, failed, removeEntry]);

  return (
    <View
      style={[styles.row, failed && styles.rowFailed]}
      testID={`offline-question-entry-${entry.questionId}`}
    >
      <View style={styles.body}>
        <Text style={[styles.badge, failed && styles.badgeFailed]}>
          {failed ? "Answer not sent" : "Answer not sent yet (queued offline)"}
        </Text>
        <Text style={styles.preview} numberOfLines={2}>
          {entry.questionText ? `${entry.questionText}: ${entry.answer}` : entry.answer}
        </Text>
        {failed && entry.failureReason ? (
          <Text style={styles.reason} numberOfLines={2}>
            {entry.failureReason}
          </Text>
        ) : null}
      </View>
      <View style={styles.actions}>
        {(isOnline ?? true) && onRetry ? (
          <Button
            variant="ghost"
            size="sm"
            onPress={handleRetry}
            accessibilityLabel="Retry sending queued answer"
            testID={`offline-question-retry-${entry.questionId}`}
          >
            Retry
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          onPress={handleCancel}
          accessibilityLabel={failed ? "Dismiss unsent answer notice" : "Cancel queued answer"}
          testID={`offline-question-cancel-${entry.questionId}`}
        >
          {failed ? "Dismiss" : "Cancel"}
        </Button>
      </View>
    </View>
  );
}

/**
 * Shows queued offline question answers ("Not sent yet") and answers that could not be delivered
 * on reconnect so the owner can cancel waiting answers or dismiss refusal notices, including
 * after a reload.
 */
export function OfflineQuestionOutboxBanner({
  serverId,
  agentId,
  isOnline,
  onRetry,
}: OfflineQuestionOutboxBannerProps) {
  const allEntries = useOfflineOutboxStore((state) => state.entries);

  const entries = useMemo(
    () =>
      allEntries.filter(
        (entry): entry is OfflineQuestionAnswerEntry =>
          entry.kind === "question_answer" &&
          (!serverId || entry.serverId === serverId) &&
          (!agentId || entry.agentId === agentId),
      ),
    [agentId, allEntries, serverId],
  );

  if (entries.length === 0) return null;

  return (
    <View style={styles.container} testID="offline-question-outbox-banner">
      {entries.map((entry) => (
        <OfflineQuestionRow key={entry.id} entry={entry} isOnline={isOnline} onRetry={onRetry} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    gap: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1.5],
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
  },
  rowFailed: {
    borderColor: theme.colors.destructive,
  },
  body: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  badge: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foregroundMuted,
  },
  badgeFailed: {
    color: theme.colors.destructive,
  },
  preview: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  reason: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.destructive,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
}));
