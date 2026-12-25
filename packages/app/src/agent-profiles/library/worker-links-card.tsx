import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Switch } from "@/components/ui/switch";
import { useSessionStore } from "@/stores/session-store";
import { filledHoverStyle, hoverStyle } from "@/styles/hover";
import { settingsStyles } from "@/styles/settings";

const TITLE = "Worker links";
const DELEGATION_LABEL = "Let this profile's threads start workers";

/**
 * COMPAT(workerFreeChoice): whether the Host reads an empty saved list of links as free choice.
 * An older Host reads it as "this profile's threads cannot start workers". Read loosely because
 * an app built before the flag exists drops it, which keeps the cautious wording.
 */
export function useWorkerFreeChoice(serverId: string): boolean {
  return useSessionStore((state) => {
    const features: Record<string, unknown> | undefined =
      state.sessions[serverId]?.serverInfo?.features;
    return features?.workerFreeChoice === true;
  });
}

/** What the card says under its list; each line is true for the Host it is shown on. */
function linksNote(count: number, emptyListSaved: boolean, freeChoice: boolean): string {
  if (count > 0) return "Workers start only on these profiles.";
  if (emptyListSaved && !freeChoice)
    return "No links. Until this Host is updated, threads on this profile cannot start workers unless you add a link.";
  return "No links: this profile's threads choose the best profile or model for each worker themselves.";
}

/**
 * A profile's optional worker links. With none, its threads choose each worker's profile or
 * model themselves; with some, workers start only on the linked profiles.
 */
export function WorkerLinksCard({
  links,
  nameOf,
  candidates,
  emptyListSaved,
  freeChoice,
  delegationOff,
  disabled,
  onAdd,
  onRemove,
  onDelegationChange,
}: {
  links: string[];
  nameOf: (reference: string) => string | undefined;
  /** Profiles that can still be linked. */
  candidates: readonly AgentProfile[];
  /** The profile holds a saved, empty list of links (its last link was removed). */
  emptyListSaved: boolean;
  freeChoice: boolean;
  /** The profile's own setting stops its threads from starting workers. */
  delegationOff: boolean;
  disabled: boolean;
  onAdd: (profileId: string) => void;
  onRemove: (reference: string) => void;
  onDelegationChange: (allowed: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  // COMPAT(workerFreeChoice): an older Host ignores the setting, so the switch is not offered.
  const off = freeChoice && delegationOff;
  return (
    <View style={styles.group} testID="profile-worker-links">
      {freeChoice ? (
        <View style={styles.delegation}>
          <Text style={styles.delegationLabel}>{DELEGATION_LABEL}</Text>
          <Switch
            value={!delegationOff}
            onValueChange={onDelegationChange}
            disabled={disabled}
            accessibilityLabel={DELEGATION_LABEL}
            testID="profile-worker-delegation"
          />
        </View>
      ) : null}
      {off ? (
        <Text style={settingsStyles.rowHint} testID="profile-worker-links-note">
          Threads on this profile cannot start workers.
        </Text>
      ) : (
        <WorkerLinks
          links={links}
          nameOf={nameOf}
          candidates={candidates}
          emptyListSaved={emptyListSaved}
          freeChoice={freeChoice}
          disabled={disabled}
          open={open}
          onOpenChange={setOpen}
          onAdd={onAdd}
          onRemove={onRemove}
        />
      )}
    </View>
  );
}

function WorkerLinks({
  links,
  nameOf,
  candidates,
  emptyListSaved,
  freeChoice,
  disabled,
  open,
  onOpenChange,
  onAdd,
  onRemove,
}: {
  links: string[];
  nameOf: (reference: string) => string | undefined;
  candidates: readonly AgentProfile[];
  emptyListSaved: boolean;
  freeChoice: boolean;
  disabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdd: (profileId: string) => void;
  onRemove: (reference: string) => void;
}) {
  return (
    <>
      <View style={styles.heading}>
        <Text style={styles.label} accessibilityRole="header">
          {TITLE}
        </Text>
        <Text style={styles.optional}>Optional</Text>
      </View>
      {links.length > 0 ? (
        <View style={styles.links}>
          {links.map((reference, index) => (
            <WorkerLinkRow
              key={reference}
              last={index === links.length - 1}
              reference={reference}
              name={nameOf(reference)}
              disabled={disabled}
              onRemove={onRemove}
            />
          ))}
        </View>
      ) : null}
      <Text style={settingsStyles.rowHint} testID="profile-worker-links-note">
        {linksNote(links.length, emptyListSaved, freeChoice)}
      </Text>
      {candidates.length > 0 ? (
        <DropdownMenu open={open} onOpenChange={onOpenChange}>
          <DropdownMenuTrigger
            accessibilityRole="button"
            accessibilityLabel="Add worker link"
            disabled={disabled}
            style={styles.add}
            testID="profile-worker-link-add"
          >
            <Text style={styles.addText}>Add link</Text>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" width={280} sheetTitle="Add worker link">
            {candidates.map((candidate) => (
              <CandidateRow key={candidate.id} candidate={candidate} onAdd={onAdd} />
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </>
  );
}

function CandidateRow({
  candidate,
  onAdd,
}: {
  candidate: AgentProfile;
  onAdd: (profileId: string) => void;
}) {
  const select = useCallback(() => onAdd(candidate.id), [onAdd, candidate.id]);
  return (
    <DropdownMenuItem onSelect={select} testID={`profile-worker-link-option-${candidate.id}`}>
      {candidate.name}
    </DropdownMenuItem>
  );
}

function WorkerLinkRow({
  reference,
  name,
  last,
  disabled,
  onRemove,
}: {
  last: boolean;
  reference: string;
  name: string | undefined;
  disabled: boolean;
  onRemove: (reference: string) => void;
}) {
  const remove = useCallback(() => onRemove(reference), [onRemove, reference]);
  return (
    <View style={last ? styles.link : styles.linkDivided}>
      <View style={styles.linkText}>
        <Text style={styles.linkName} numberOfLines={1}>
          {name ?? "Profile no longer exists"}
        </Text>
        {name ? null : (
          <Text style={settingsStyles.rowHint} numberOfLines={1}>
            {reference}
          </Text>
        )}
      </View>
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={`Remove worker link to ${name ?? reference}`}
        disabled={disabled}
        onPress={remove}
        style={styles.linkRemove}
        testID={`profile-worker-link-remove-${reference}`}
      >
        <Text style={styles.linkRemoveText}>Remove</Text>
      </PressHighlight>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  group: { gap: theme.spacing[2] },
  heading: { flexDirection: "row", alignItems: "baseline", gap: theme.spacing[2] },
  delegation: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    minHeight: 44,
  },
  delegationLabel: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  label: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  optional: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
  // Standard themes get a filled surface with no outline. Themes with their own appearance keep
  // the outline they had.
  links: {
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.appearance ? 1 : 0,
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface2,
    overflow: "hidden",
  },
  link: { flexDirection: "row", alignItems: "center", minHeight: 44 },
  linkDivided: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    borderBottomWidth: theme.appearance ? 1 : 0,
    borderBottomColor: theme.colors.border,
  },
  linkText: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  linkName: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  linkRemove: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: theme.spacing[3],
    ...hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  },
  linkRemoveText: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
  add: {
    alignSelf: "flex-start",
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
    // A filled control keeps its fill and lifts over it; swapping in the bare tint dims it.
    ...filledHoverStyle(theme, theme.colors.surface3),
  },
  addText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
}));
