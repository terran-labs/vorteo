import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsCard, SettingsSection } from "@/components/settings";
import { OwnerUnlockDialog } from "@/components/settings/owner-lock";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { isWeb } from "@/constants/platform";
import { useFetchQuery } from "@/data/query";
import { requestInstallationOwner } from "@/execution-installation/client";
import { useOwnerAccess } from "@/execution-installation/owner-access";
import {
  installationHostServerId,
  readExecutionInstallation,
} from "@/execution-installation/policy";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { FactoryScopeEntry } from "./all-factories-model";
import { QuestionDescription } from "@/open-questions/question-description";
import { useFactoryPlugin } from "./availability";
import { boundedFactoryRead } from "./factory-reads";
import {
  loadFactoryOwnerStatus,
  StaleFactoryOwnerAnswer,
  submitFactoryOwnerAnswer,
  type FactoryEscalation,
  type FactoryOwnerAnswer,
} from "./owner-answer";
import { pollingInterval } from "@/runtime/polling";

export function FactoryOwnerAnswerPanel({ entries }: { entries: readonly FactoryScopeEntry[] }) {
  const hostId = installationHostServerId(readExecutionInstallation());
  const supported = useHostFeature(hostId, "factoryLean");
  if (!hostId || !supported) return null;
  return entries
    .filter((entry) => entry.serverId === hostId && entry.state?.mode === "lean")
    .map((entry) => <ProjectOwnerQuestions key={entry.key} entry={entry} />);
}

function ProjectOwnerQuestions({ entry }: { entry: FactoryScopeEntry }) {
  const { serverId, projectId } = entry;
  const { plugin } = useFactoryPlugin(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const access = useOwnerAccess();
  const [unlockOpen, setUnlockOpen] = useState(false);
  const showUnlock = useCallback(() => setUnlockOpen(true), []);
  const closeUnlock = useCallback(() => setUnlockOpen(false), []);
  const queryClient = useQueryClient();
  const queryKey = ["factoryOwnerStatus", serverId, projectId] as const;
  const status = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 30_000,
    queryKey,
    enabled: !!plugin && connected,
    queryFn: () => boundedFactoryRead(() => loadFactoryOwnerStatus(plugin!.invoke, projectId)),
    refetchInterval: pollingInterval({ activeMs: 30_000, idleMs: 300_000 }),
    retry: false,
  });
  const mutation = useMutation({
    mutationFn: async (answer: FactoryOwnerAnswer) => {
      if (!isWeb || !connected || access.status !== "unlocked")
        throw new Error("Connect and unlock this installation to answer.");
      const latest = queryClient.getQueryData<typeof status.data>(queryKey);
      if (!latest || status.isError) throw new StaleFactoryOwnerAnswer();
      await submitFactoryOwnerAnswer(latest, answer, requestInstallationOwner);
    },
    onSettled: () => status.refetch(),
    retry: false,
  });
  const questions = status.data?.escalations ?? [];
  if (!questions.length && !mutation.error) return null;
  const ready = isWeb && connected && !status.isError && status.data?.revisionBound === true;
  const canAnswer = ready && access.status === "unlocked" && !mutation.isPending;
  const revision = status.data?.revision;
  return (
    <SettingsSection title="Needs you" testID="factory-owner-answers" flush>
      <SettingsCard>
        <View style={styles.content}>
          <Text style={styles.project}>{entry.name}</Text>
          {mutation.error ? (
            <Text style={styles.error} accessibilityRole="alert">
              {mutation.error.message}
            </Text>
          ) : null}
          {ready && access.status === "locked" ? (
            <View style={styles.actions}>
              <Button variant="outline" onPress={showUnlock}>
                Unlock to answer
              </Button>
            </View>
          ) : null}
          {questions.map((question) => (
            <OwnerQuestion
              key={question.id}
              question={question}
              showControls={ready && access.status === "unlocked"}
              canAnswer={canAnswer}
              revision={revision ?? 0}
              projectId={projectId}
              onAnswer={mutation.mutate}
            />
          ))}
        </View>
      </SettingsCard>
      <OwnerUnlockDialog visible={unlockOpen} onClose={closeUnlock} />
    </SettingsSection>
  );
}

function OwnerQuestion({
  question,
  projectId,
  showControls,
  canAnswer,
  revision,
  onAnswer,
}: {
  question: FactoryEscalation;
  projectId: string;
  showControls: boolean;
  canAnswer: boolean;
  revision: number;
  onAnswer(input: FactoryOwnerAnswer): void;
}) {
  const binding = question.answerBinding ?? revision;
  const [draft, setDraft] = useState({ text: "", binding });
  const changed = draft.text.trim() !== "" && draft.binding !== binding;
  const send = useCallback(
    (decision: string, expected: string | number) =>
      onAnswer({
        projectId,
        escalationId: question.id,
        expectedRevision: typeof expected === "number" ? expected : revision,
        ...(typeof expected === "string" && { expectedAnswerBinding: expected }),
        decision,
      }),
    [onAnswer, projectId, question.id, revision],
  );
  const changeDraft = useCallback(
    (text: string) =>
      setDraft((previous) => ({
        text,
        binding: previous.text.trim() ? previous.binding : binding,
      })),
    [binding],
  );
  const keepDraft = useCallback(
    () => setDraft((previous) => ({ ...previous, binding })),
    [binding],
  );
  const sendDraft = useCallback(() => send(draft.text, draft.binding), [draft, send]);
  return (
    <View style={styles.question}>
      <Text style={styles.questionLabel}>{question.question}</Text>
      {question.why ? (
        // Read the same as in the Open questions card: Markdown when it has structure.
        <QuestionDescription why={question.why} testID="factory-owner-question-why" />
      ) : null}
      {showControls &&
        (question.options?.length ? (
          <View style={styles.actions}>
            {question.options.map((option) => (
              <OwnerOption
                key={option}
                option={option}
                binding={binding}
                disabled={!canAnswer}
                onAnswer={send}
              />
            ))}
          </View>
        ) : (
          <>
            <FormTextInput
              size="md"
              accessibilityLabel="Factory answer"
              initialValue={draft.text}
              onChangeText={changeDraft}
              editable={canAnswer}
            />
            {changed ? (
              <Text style={styles.detail}>
                The question changed. Review your answer before sending.
              </Text>
            ) : null}
            <View style={styles.actions}>
              {changed ? (
                <Button variant="outline" disabled={!canAnswer} onPress={keepDraft}>
                  Keep answer for this question
                </Button>
              ) : (
                <Button disabled={!canAnswer || !draft.text.trim()} onPress={sendDraft}>
                  Send answer
                </Button>
              )}
            </View>
          </>
        ))}
    </View>
  );
}

function OwnerOption({
  option,
  binding,
  disabled,
  onAnswer,
}: {
  option: string;
  binding: string | number;
  disabled: boolean;
  onAnswer(option: string, binding: string | number): void;
}) {
  const answer = useCallback(() => onAnswer(option, binding), [onAnswer, option, binding]);
  return (
    <Button variant="outline" disabled={disabled} onPress={answer}>
      {option}
    </Button>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: { padding: theme.spacing[3], gap: theme.spacing[3] },
  question: { gap: theme.spacing[2] },
  project: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  questionLabel: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  detail: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
}));
