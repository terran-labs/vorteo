import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";
import {
  decideOwnerCommand,
  findRunningOwnerCommandId,
  trackOwnerCommandIntent,
  type OwnerCommandDecision,
  type OwnerCommandIntent,
} from "./owner-command";
import type { ComposerTextSource } from "./text-source";

export interface OwnerCommandIntentReader {
  /** The message box reports each edit the owner makes in it, before the text changes. */
  noteTyped(text: string): void;
  /** True when this exact text is what the owner typed as a command. */
  typedAsCommand(text: string): boolean;
}

/** One per composer: the send path and the notice must agree on what was typed. */
export function useOwnerCommandIntent(
  textSource: ComposerTextSource,
  agentId: string | undefined,
): OwnerCommandIntentReader {
  const state = useRef<OwnerCommandIntent>({ text: "", typed: false });
  const reader = useMemo<OwnerCommandIntentReader>(() => {
    // Another thread's text, or a restored draft, was never typed here.
    state.current = { text: textSource.getSnapshot(), typed: false };
    return {
      noteTyped: (text) => {
        state.current = trackOwnerCommandIntent(state.current, text, "typed");
      },
      typedAsCommand: (text) => state.current.typed && state.current.text === text,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a thread switch resets it
  }, [agentId, textSource]);
  useEffect(
    () =>
      textSource.subscribe(() => {
        // Any change the box did not report as an edit was given to it, not typed.
        state.current = trackOwnerCommandIntent(
          state.current,
          textSource.getSnapshot(),
          "replaced",
        );
      }),
    [reader, textSource],
  );
  return reader;
}

/** Where a command runs: the thread's server and its account, never the owner's device. */
export function useOwnerCommandTarget(serverId: string): string {
  const machine = useSessionStore((state) => state.sessions[serverId]?.serverInfo?.hostname);
  const account = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.ownerCommandAccount,
  );
  return `${machine ? `on ${machine}` : "on this thread's server"}${account ? ` as ${account}` : ""}`;
}

/**
 * Says where a "!" line will run before the owner sends it, and offers to stop a command that
 * is still running. A command runs on the thread's server, as that server's account, not on
 * the device the owner types on.
 */
export function ComposerOwnerCommandNotice({
  serverId,
  agentId,
  textSource,
  hasAttachments,
  intent,
}: {
  serverId: string;
  agentId: string | undefined;
  textSource: ComposerTextSource;
  hasAttachments: boolean;
  intent: OwnerCommandIntentReader;
}) {
  const client = useHostRuntimeClient(serverId);
  const supported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.ownerCommand === true,
  );
  const target = useOwnerCommandTarget(serverId);
  const runningId = useSessionStore((state) => {
    const session = state.sessions[serverId];
    if (!session || !agentId) return null;
    return (
      findRunningOwnerCommandId(session.agentStreamHead.get(agentId) ?? []) ??
      findRunningOwnerCommandId(session.agentStreamTail.get(agentId) ?? [])
    );
  });
  const readAction = useCallback((): OwnerCommandDecision["action"] => {
    const text = textSource.getSnapshot();
    return decideOwnerCommand({
      text,
      hasAttachments,
      supported: supported && agentId !== undefined,
      typed: intent.typedAsCommand(text),
      gesture: "send",
    }).action;
  }, [agentId, hasAttachments, intent, supported, textSource]);
  const action = useSyncExternalStore(textSource.subscribe, readAction, readAction);
  const [stopError, setStopError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const stop = useCallback(() => {
    if (!client || !agentId || !runningId) return;
    setStopError(null);
    setStopping(true);
    const run = async () => {
      try {
        const result = await client.cancelOwnerCommand(agentId, runningId);
        if (result.error) setStopError(result.error);
        else if (!result.canceled) setStopError("The command has already stopped or finished.");
      } catch (error) {
        setStopError(
          error instanceof Error ? toErrorMessage(error) : "The command was not stopped.",
        );
      } finally {
        setStopping(false);
      }
    };
    void run();
  }, [agentId, client, runningId]);

  if (runningId) {
    return (
      <View style={styles.row} testID="composer-owner-command-running">
        <Text accessibilityRole="text" style={styles.notice}>
          {stopError ?? "Your command is still running."}
        </Text>
        <Button variant="outline" size="sm" loading={stopping} onPress={stop}>
          Stop command
        </Button>
      </View>
    );
  }
  if (action === "message") return null;
  return (
    <Text accessibilityRole="text" style={styles.notice} testID="composer-owner-command-notice">
      {action === "run"
        ? `Runs as a command ${target}, not sent as a message. Its output goes to the agent.`
        : `A command to run ${target}. You will be asked before it runs.`}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  notice: { flexShrink: 1, fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));
