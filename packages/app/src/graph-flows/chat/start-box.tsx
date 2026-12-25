import type { AgentProfile } from "@getpaseo/protocol/messages";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useAgentProfiles } from "@/agent-profiles";
import { defaultProfile, libraryStartProfile } from "@/agent-profiles/internal/default-profile";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { SelectField, type SelectFieldOption } from "@/components/ui/select-field";
import { useLibraryStart } from "@/execution-installation/library-start";
import { toErrorMessage } from "@/utils/error-messages";
import type { ChatFlow } from "./brief";
import { startFlowThread } from "./use-flow-thread";

function profileOption(profile: AgentProfile): SelectFieldOption<string> {
  return {
    id: profile.id,
    value: profile.id,
    label: profile.name,
    description: profile.model ?? profile.provider,
  };
}

/** The first message about a flow, and which agent gets it. */
export function FlowChatStart({
  serverId,
  flow,
  lost,
  unsent,
  replaces,
}: {
  serverId: string;
  flow: ChatFlow;
  /** The earlier chat is archived, gone, or no longer the owner's own. */
  lost: boolean;
  /** A first message that may not have reached the Host. */
  unsent: string | null;
  /** The chat a new one takes the place of, if any. */
  replaces: string | null;
}) {
  const { t } = useTranslation();
  const { profiles } = useAgentProfiles(serverId);
  const library = useLibraryStart();
  const [chosenId, setChosenId] = useState<string | null>(null);
  // Constant, since the box takes its first words from it and the owner writes over them.
  const [firstText] = useState(unsent ?? "");
  const [text, setText] = useState(firstText);
  // What the owner saw when the box opened. A chat found since then is not theirs to replace.
  const [replaced] = useState(replaces);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The owner's one default profile for the installation, then a provider's default.
  const profile = useMemo(() => {
    const chosen = profiles?.find((entry) => entry.id === chosenId);
    if (chosen) return chosen;
    return library ? libraryStartProfile(profiles, library) : defaultProfile(profiles);
  }, [chosenId, library, profiles]);
  const options = useMemo(() => (profiles ?? []).map(profileOption), [profiles]);
  const display = useMemo(() => (profile ? { label: profile.name } : null), [profile]);

  const message = text.trim();
  const canSend = message !== "" && profile !== undefined && !starting;
  const send = useCallback(async () => {
    if (!profile || !message || starting) return;
    setStarting(true);
    setError(null);
    try {
      await startFlowThread({
        serverId,
        profile,
        flow,
        text: message,
        replaces: replaced,
        words: {
          title: t("flowChat.threadTitle", { name: flow.name }),
          attachment: t("flowChat.attachment"),
          disconnected: t("flowChat.disconnected"),
          stillStarting: t("flowChat.stillStarting"),
        },
      });
    } catch (reason) {
      setError(toErrorMessage(reason));
    } finally {
      setStarting(false);
    }
  }, [flow, message, profile, replaced, serverId, starting, t]);
  const press = useCallback(() => void send(), [send]);

  return (
    <View style={styles.box} testID="flow-chat-start">
      {lost || unsent ? (
        <Text style={styles.intro} testID="flow-chat-notice">
          {t(unsent ? "flowChat.unsent" : "flowChat.lost")}
        </Text>
      ) : null}
      <Text style={styles.intro}>{t("flowChat.intro")}</Text>
      <FormTextInput
        multiline
        numberOfLines={5}
        style={styles.input}
        initialValue={firstText}
        placeholder={t("flowChat.placeholder")}
        accessibilityLabel={t("flowChat.message")}
        onChangeText={setText}
        editable={!starting}
        testID="flow-chat-message"
      />
      <View style={styles.actions}>
        <View style={styles.agent}>
          <SelectField
            field={false}
            size="sm"
            label={t("flowChat.agent")}
            accessibilityLabel={t("flowChat.agent")}
            value={profile?.id ?? null}
            selectedDisplay={display}
            options={options}
            onChange={setChosenId}
            placeholder={t("flowChat.agent")}
            emptyText={t("flowChat.noAgents")}
            loading={profiles === null}
            disabled={starting}
            triggerTestID="flow-chat-agent"
          />
        </View>
        <Button
          size="sm"
          onPress={press}
          disabled={!canSend}
          loading={starting}
          testID="flow-chat-send"
        >
          {t("flowChat.send")}
        </Button>
      </View>
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  box: { padding: theme.spacing[3], gap: theme.spacing[3] },
  intro: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
  },
  input: { minHeight: 112, textAlignVertical: "top" },
  actions: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  agent: { flex: 1, minWidth: 0 },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
}));
