import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProfile, ProfileLibrary } from "@getpaseo/protocol/agent-profile";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ActionFooter, ActionFooterLeading } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { settingsStyles } from "@/styles/settings";
import {
  cannotBeHelper,
  hasReferences,
  profileReferences,
  referenceLines,
  replacementChoices,
} from "./profiles-flow-model";

interface Props {
  library: ProfileLibrary;
  target: AgentProfile;
  /** False on a Host that cannot move references yet: the dialog explains and changes nothing. */
  canMove: boolean;
  /** The profile being deleted has edits that were not saved. */
  unsaved: boolean;
  busy: boolean;
  /** A replacement the Host said cannot be a helper, so the owner confirms that once more. */
  removesLinksFor?: string;
  onCancel: () => void;
  /** `warned` when the dialog already said helper links are removed rather than moved. */
  onConfirm: (replacementId: string, warned: boolean) => void;
}

/**
 * Deleting a profile moves what pointed at it to another one the owner picks: the default,
 * helper links and the earlier ids that older threads and schedules still open it with.
 */
export function DeleteProfileDialog({
  library,
  target,
  canMove,
  unsaved,
  busy,
  removesLinksFor,
  onCancel,
  onConfirm,
}: Props) {
  const references = useMemo(() => profileReferences(library, target), [library, target]);
  const choices = useMemo(() => replacementChoices(library, target), [library, target]);
  const [picked, setPicked] = useState(choices[0]?.id ?? "");
  const heir = choices.find((profile) => profile.id === picked) ?? choices[0];
  const options = useMemo(
    () =>
      choices.map((profile) => ({
        id: profile.id,
        value: profile.id,
        label: profile.name,
        description: profile.id === library.defaultProfileId ? "Default" : undefined,
        testID: `profile-delete-move-to-${profile.id}`,
      })),
    [choices, library.defaultProfileId],
  );
  const display = useMemo(() => (heir ? { label: heir.name } : null), [heir]);
  const removesLinks =
    !!heir &&
    references.linkedFrom.length > 0 &&
    (removesLinksFor === heir.id || cannotBeHelper(library, heir, target));
  const confirm = useCallback(() => {
    if (heir) onConfirm(heir.id, removesLinks);
  }, [heir, onConfirm, removesLinks]);
  const header = useMemo(() => ({ title: `Delete ${target.name}?` }), [target.name]);
  const footer = useMemo(
    () => (
      <ActionFooter style={styles.actions}>
        <ActionFooterLeading>
          <Button variant="ghost" onPress={onCancel} disabled={busy}>
            Cancel
          </Button>
        </ActionFooterLeading>
        <Button
          variant="destructive"
          onPress={confirm}
          disabled={busy || !canMove || !heir}
          testID="profile-delete-confirm"
        >
          {removesLinks ? "Delete and remove links" : "Move and delete"}
        </Button>
      </ActionFooter>
    ),
    [busy, canMove, confirm, heir, onCancel, removesLinks],
  );
  const lines = referenceLines(references);
  return (
    <AdaptiveModalSheet
      visible
      header={header}
      footer={footer}
      onClose={onCancel}
      testID="profile-delete-dialog"
    >
      <View style={styles.body}>
        <View style={styles.group}>
          <Text style={styles.text}>
            {hasReferences(references) ? "This points at it:" : "Nothing in Settings points at it."}
          </Text>
          {lines.map((line) => (
            <Text key={line} style={styles.text}>
              {`• ${line}`}
            </Text>
          ))}
        </View>
        {canMove ? (
          <SelectField
            label="Move these to"
            value={heir?.id ?? null}
            selectedDisplay={display}
            options={options}
            onChange={setPicked}
            searchable={options.length > 6}
            size="md"
            disabled={busy}
            placeholder="Choose a profile"
            emptyText="No other profiles"
            hint={
              heir
                ? `Threads, schedules and roles saved with ${target.name} use ${heir.name} from now on.`
                : undefined
            }
            triggerTestID="profile-delete-move-to"
          />
        ) : (
          <Text accessibilityRole="alert" style={styles.text} testID="profile-delete-needs-host">
            {`This Host cannot move earlier profile IDs to another profile yet, so ${target.name} stays for now. Update the Host, then delete it. Nothing has changed.`}
          </Text>
        )}
        {canMove && removesLinks && heir ? (
          <Text style={styles.text} testID="profile-delete-removes-links">
            {`${heir.name} cannot be a helper: it has helpers of its own or no model. ${references.linkedFrom.join(", ")} will lose this helper instead. Everything else still moves.`}
          </Text>
        ) : null}
        {unsaved ? <Text style={settingsStyles.rowHint}>Unsaved changes will be lost.</Text> : null}
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { padding: theme.spacing[4], gap: theme.spacing[4] },
  group: { gap: theme.spacing[1] },
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  actions: { flexDirection: "row", justifyContent: "flex-end", gap: theme.spacing[2] },
}));
