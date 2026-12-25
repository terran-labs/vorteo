import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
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
import { useReportActionError } from "@/hooks/use-action-error";
import {
  installationHostServerId,
  readExecutionInstallation,
} from "@/execution-installation/policy";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { FactoryScopeEntry } from "./all-factories-model";
import {
  AnswersOnTheirWay,
  UnsavedAnswerNotice,
  useAnswersOnTheirWay,
  type AnswerScope,
} from "@/open-questions/answer-status";
import { heldAnswerKey, useHeldAnswerStore, type AnswerInput } from "@/open-questions/held-answers";
import { QuestionDescription } from "@/open-questions/question-description";
import { useFactoryPlugin } from "./availability";
import { boundedFactoryRead } from "./factory-reads";
import { factoryQuestion, giveFactoryAnswer, releaseFactoryAnswers } from "./give-owner-answer";
import {
  FactoryAnswerRefused,
  loadFactoryOwnerStatus,
  type FactoryEscalation,
  type FactoryOwnerAnswer,
  type FactoryOwnerStatus,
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

function ownerStatusKey(serverId: string, projectId: string) {
  return ["factoryOwnerStatus", serverId, projectId] as const;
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
  const status = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 30_000,
    queryKey: ownerStatusKey(serverId, projectId),
    enabled: !!plugin && connected,
    queryFn: () => boundedFactoryRead(() => loadFactoryOwnerStatus(plugin!.invoke, projectId)),
    refetchInterval: pollingInterval({ activeMs: 30_000, idleMs: 300_000 }),
    retry: false,
  });
  const { data, dataUpdatedAt, isError, refetch } = status;
  const reportError = useReportActionError();
  const canSend = isWeb && connected && access.status === "unlocked";
  const answer = useCallback(
    async (given: FactoryOwnerAnswer) => {
      await giveFactoryAnswer(
        {
          serverId,
          projectId,
          current: () =>
            isError
              ? undefined
              : queryClient.getQueryData<FactoryOwnerStatus>(ownerStatusKey(serverId, projectId)),
          reload: async () => {
            const read = await refetch({ throwOnError: true });
            if (!read.data) throw new Error("The Factory list could not be read.");
            return read.data;
          },
          request: async (...request) => {
            if (!canSend)
              throw new FactoryAnswerRefused("Connect and unlock this installation to answer.");
            return requestInstallationOwner(...request);
          },
          onFailed: reportError,
        },
        given,
      );
      void refetch();
    },
    [canSend, isError, projectId, queryClient, refetch, reportError, serverId],
  );
  useEffect(() => {
    if (data) releaseFactoryAnswers(serverId, data);
  }, [data, dataUpdatedAt, serverId]);
  const scope = useMemo<AnswerScope>(
    () => ({ serverId, agentIds: [projectId] }),
    [projectId, serverId],
  );
  const sending = useAnswersOnTheirWay(scope).length;
  const held = useHeldAnswerStore((state) => state.held);
  const answered = (question: FactoryEscalation) =>
    held.get(heldAnswerKey(serverId, projectId, question.id))?.open.askedAt ===
    (question.answerBinding ?? "");
  const questions = data?.escalations ?? [];
  if (sending === 0 && questions.every(answered)) return null;
  const ready = isWeb && connected && !status.isError && status.data?.revisionBound === true;
  const canAnswer = ready && access.status === "unlocked";
  const revision = status.data?.revision;
  return (
    <SettingsSection title="Needs you" testID="factory-owner-answers" flush>
      <SettingsCard>
        <View style={styles.content}>
          <Text style={styles.project}>{entry.name}</Text>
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
              serverId={serverId}
              question={question}
              answered={answered(question)}
              showControls={ready && access.status === "unlocked"}
              canAnswer={canAnswer}
              revision={revision ?? 0}
              projectId={projectId}
              onAnswer={answer}
            />
          ))}
          <AnswersOnTheirWay scope={scope} />
        </View>
      </SettingsCard>
      <OwnerUnlockDialog visible={unlockOpen} onClose={closeUnlock} />
    </SettingsSection>
  );
}

function OwnerQuestion({
  serverId,
  question,
  answered,
  projectId,
  showControls,
  canAnswer,
  revision,
  onAnswer,
}: {
  serverId: string;
  question: FactoryEscalation;
  /** Hidden rather than removed, so typed words are still here if the answer is not saved. */
  answered: boolean;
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
  const retry = useCallback((input: AnswerInput) => send(input.answer, binding), [binding, send]);
  const shared = useMemo(() => factoryQuestion(projectId, question), [projectId, question]);
  if (answered) return null;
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
      <UnsavedAnswerNotice
        serverId={serverId}
        question={shared}
        disabled={!canAnswer}
        onRetryAnswer={retry}
        testIDPrefix="factory-owner-question"
      />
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
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
}));
