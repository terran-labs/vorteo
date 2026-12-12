import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ActionFooter } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import {
  pendingOwnerCommand,
  showHiddenCharacters,
  type PendingOwnerCommand,
} from "./owner-command";

/**
 * Asks before a command the owner did not type key by key is run. The whole command is shown
 * in the app's own sheet, every line of it and scrollable, with characters that cannot be
 * seen written out, and with the machine and account it would run on. Declining leaves the
 * text with the owner, unsent and not run. The question belongs to the thread it was asked
 * in: if the owner is taken to another thread while it is open, it is gone, not carried over.
 */
export function useOwnerCommandConfirmation(input: {
  target: string;
  thread: string | undefined;
  run: (command: string, text: string) => void;
  /** Declined: the composer puts the text back if the gesture that asked had cleared it. */
  declined: (text: string) => void;
}): { ask: (command: string, text: string) => void; sheet: ReactNode } {
  const { target, thread, run, declined } = input;
  const [asked, setAsked] = useState<PendingOwnerCommand | null>(null);
  const request = pendingOwnerCommand(asked, thread);
  const ask = useCallback(
    (command: string, text: string) => setAsked({ command, text, thread }),
    [thread],
  );
  const cancel = useCallback(() => {
    setAsked(null);
    if (request) declined(request.text);
  }, [declined, request]);
  const confirm = useCallback(() => {
    if (!request) return;
    setAsked(null);
    run(request.command, request.text);
  }, [request, run]);
  const header = useMemo(() => ({ title: "Run this command?" }), []);
  const footer = useMemo(
    () => (
      <ActionFooter style={styles.actions}>
        <Button variant="ghost" onPress={cancel} testID="owner-command-confirm-cancel">
          Cancel
        </Button>
        <Button onPress={confirm} testID="owner-command-confirm-run">
          Run command
        </Button>
      </ActionFooter>
    ),
    [cancel, confirm],
  );
  const shown = request ? showHiddenCharacters(request.command) : "";
  const sheet = request ? (
    <AdaptiveModalSheet
      visible
      header={header}
      footer={footer}
      onClose={cancel}
      testID="owner-command-confirm"
    >
      <View style={styles.body}>
        {/* Above the command, so a long one cannot push it out of view. */}
        <Text style={styles.note} testID="owner-command-confirm-target">
          {`It runs ${target}, not on this device. Its output goes to the agent.`}
        </Text>
        <View style={styles.command}>
          <Text selectable style={styles.commandText} testID="owner-command-confirm-command">
            {shown}
          </Text>
        </View>
        {shown === request.command ? null : (
          <Text style={styles.note} testID="owner-command-confirm-hidden">
            Hidden characters and marker brackets are shown above by their code, such as ⟨U+202E⟩.
          </Text>
        )}
        <Text style={styles.note}>
          To send this text as a message instead, cancel and put a space before the first character.
        </Text>
      </View>
    </AdaptiveModalSheet>
  ) : null;
  return { ask, sheet };
}

const styles = StyleSheet.create((theme) => ({
  body: { padding: theme.spacing[4], gap: theme.spacing[3] },
  actions: { flexDirection: "row", justifyContent: "flex-end", gap: theme.spacing[2] },
  command: {
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  commandText: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
  },
  note: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));
