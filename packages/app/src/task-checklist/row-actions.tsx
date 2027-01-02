import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ArrowUpCircle, ArrowUpRight, MessageSquarePlus } from "lucide-react-native";
import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import type { ChecklistMutation } from "@getpaseo/protocol/task-checklist";
import { TaskCardRowAction } from "@/agent-stream/task-card-row";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ActionFooter, ActionFooterTrailing } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useToast } from "@/contexts/toast-context";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { isDoneTask } from "./plan-order";

const TWEAK_MODAL_HEADER = { title: "Send tweak" } as const;

interface InlineFactoryActionsProps {
  serverId: string;
  coordinatorAgentId: string;
  task: AgentTaskItem;
  linkedAgentId: string | null;
  canMutate: boolean;
  mutate: (input: ChecklistMutation) => void;
  mutateAsync?: (input: ChecklistMutation) => Promise<unknown>;
}

/**
 * One-click inline Factory controls per task row:
 * - Jump to linked worker thread
 * - Send a targeted tweak directly to the linked worker (or coordinator with task context)
 * - Prioritize on Nexus (marks urgent priority metadata and notifies the coordinator)
 */
export function InlineFactoryActions({
  serverId,
  coordinatorAgentId,
  task,
  linkedAgentId,
  canMutate,
  mutate,
  mutateAsync,
}: InlineFactoryActionsProps) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const toast = useToast();
  const [tweakOpen, setTweakOpen] = useState(false);
  const [tweakText, setTweakText] = useState("");
  const [sending, setSending] = useState(false);

  const openTweak = useCallback(() => setTweakOpen(true), []);
  const closeTweak = useCallback(() => setTweakOpen(false), []);

  const isCompleted = isDoneTask(task);
  const isUrgent = task.metadata?.priority === "urgent";
  const targetAgentId = linkedAgentId ?? coordinatorAgentId;

  const jumpToThread = useCallback(() => {
    if (!linkedAgentId) return;
    navigateToAgent({ serverId, agentId: linkedAgentId });
  }, [serverId, linkedAgentId]);

  const prioritizeOnNexus = useCallback(() => {
    if (!task.id || task.source !== "vorteo" || !canMutate) return;
    const nowIso = new Date().toISOString();
    const input: ChecklistMutation = {
      operation: "update",
      id: task.id,
      expectedTask: task,
      metadata: { priority: "urgent", prioritizedAt: nowIso },
    };
    const savePromise = mutateAsync ? mutateAsync(input) : Promise.resolve(mutate(input));
    void savePromise
      .then(async () => {
        if (client && connected) {
          await client.sendAgentMessage(
            coordinatorAgentId,
            `Prioritize task "${task.text}" (${task.id}) on Nexus.`,
          );
        }
        toast.show(`Prioritized "${task.text}"`, { variant: "success" });
        return undefined;
      })
      .catch((error) => {
        toast.error(error instanceof Error ? error.message : "Could not prioritize task.");
      });
  }, [task, canMutate, mutate, mutateAsync, client, connected, coordinatorAgentId, toast]);

  const sendTweak = useCallback(async () => {
    const trimmed = tweakText.trim();
    if (!trimmed || !client || !connected) return;
    setSending(true);
    try {
      const header = task.id ? `[Task ${task.id}: ${task.text}]` : `[Task: ${task.text}]`;
      await client.sendAgentMessage(targetAgentId, `${header}\n${trimmed}`);
      setTweakText("");
      setTweakOpen(false);
      toast.show(
        linkedAgentId ? "Sent tweak to linked worker thread." : "Sent tweak to coordinator thread.",
        { variant: "success" },
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not send tweak.");
    } finally {
      setSending(false);
    }
  }, [tweakText, client, connected, task.id, task.text, targetAgentId, linkedAgentId, toast]);

  const modalFooter = useMemo(
    () => (
      <ActionFooter>
        <ActionFooterTrailing>
          <Button size="sm" variant="ghost" onPress={closeTweak}>
            Cancel
          </Button>
          <Button
            size="sm"
            variant="default"
            loading={sending}
            disabled={!connected || !tweakText.trim() || sending}
            onPress={sendTweak}
            testID="checklist-tweak-send"
          >
            Send tweak
          </Button>
        </ActionFooterTrailing>
      </ActionFooter>
    ),
    [closeTweak, sending, connected, tweakText, sendTweak],
  );

  return (
    <>
      {linkedAgentId ? (
        <TaskCardRowAction
          accessibilityLabel={`Jump to thread for ${task.text}`}
          tooltip="Open linked worker thread"
          onPress={jumpToThread}
          testID={task.id ? `checklist-jump-${task.id}` : undefined}
          leftIcon={ArrowUpRight}
        />
      ) : null}

      <TaskCardRowAction
        accessibilityLabel={`Send tweak for ${task.text}`}
        tooltip={linkedAgentId ? "Send tweak to linked worker" : "Send tweak to coordinator"}
        disabled={!connected}
        onPress={openTweak}
        testID={task.id ? `checklist-tweak-${task.id}` : undefined}
        leftIcon={MessageSquarePlus}
      />

      {!isCompleted && task.source === "vorteo" && task.id && !isUrgent ? (
        <TaskCardRowAction
          accessibilityLabel={`Prioritize ${task.text} on Nexus`}
          tooltip="Prioritize on Nexus"
          disabled={!canMutate}
          onPress={prioritizeOnNexus}
          testID={`checklist-prioritize-${task.id}`}
          leftIcon={ArrowUpCircle}
        />
      ) : null}

      {tweakOpen ? (
        <AdaptiveModalSheet
          visible
          onClose={closeTweak}
          header={TWEAK_MODAL_HEADER}
          desktopMaxWidth={520}
          testID={task.id ? `checklist-tweak-modal-${task.id}` : "checklist-tweak-modal"}
          footer={modalFooter}
        >
          <View style={styles.modalBody}>
            <Text style={styles.targetNote}>
              {linkedAgentId
                ? `Sending to linked worker thread for "${task.text}".`
                : `Sending to coordinator thread for "${task.text}".`}
            </Text>
            <Field label="Tweak note">
              <FormTextInput
                size="sm"
                initialValue={tweakText}
                onChangeText={setTweakText}
                multiline
                maxLength={4000}
                placeholder="Describe the tweak or adjustment..."
                accessibilityLabel="Tweak note"
                testID="checklist-tweak-input"
              />
            </Field>
          </View>
        </AdaptiveModalSheet>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  modalBody: {
    padding: theme.spacing[4],
    gap: theme.spacing[3],
  },
  targetNote: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));
