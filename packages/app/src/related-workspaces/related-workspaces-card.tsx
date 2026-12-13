import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { WorkspaceMatch } from "@getpaseo/protocol/messages";
import { Button } from "@/components/ui/button";
import type { ComposerTextSource } from "@/composer/text-source";
import { useFetchQuery } from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import { formatCompactTimeAgo } from "@/utils/time";
import { resolveQueryDraft, selectDisplayedMatches, selectStrongMatch } from "./matches";

/**
 * Offers the existing workspace a new chat belongs to, above the new workspace composer.
 *
 * It subscribes to the draft text itself so typing re-renders this card instead of the whole
 * screen, and it reports only the strong match upward, which changes rarely.
 */

/** Long enough that a pause in typing, not every keystroke, asks the host. */
const DEBOUNCE_MS = 800;
const SUGGESTION_TTL_MS = 5 * 60_000;

export interface RelatedWorkspaceTarget {
  workspaceId: string;
  workspaceDirectory: string;
  title: string;
}

interface Props {
  serverId: string;
  projectId: string | null;
  textSource: ComposerTextSource;
  /** False when the user turned the setting off. */
  enabled: boolean;
  /** The screen's launch target. Only a chat can continue in an existing workspace. */
  launchTargetKind: string;
  /** True while a workspace is being created, when there is nothing left to suggest. */
  submitting: boolean;
  /** True once Send was pressed with a strong match waiting for a decision. */
  deciding: boolean;
  onStrongMatchChange: (match: WorkspaceMatch | null) => void;
  onContinue: (target: RelatedWorkspaceTarget) => void;
  onCreateNew: () => void;
}

export function RelatedWorkspacesCard(props: Props) {
  // COMPAT(workspaceMatchSuggestions): added in v26.11, remove gate after 2027-06-30.
  const supported = useHostFeature(props.serverId, "workspaceMatchSuggestions");
  const active =
    supported && props.enabled && !props.submitting && props.launchTargetKind === "chat";
  const { onStrongMatchChange } = props;
  // Turning the setting off, or losing the capability, must also release a match already held:
  // the screen would otherwise keep asking before creating a workspace.
  useEffect(() => {
    if (!active) onStrongMatchChange(null);
  }, [active, onStrongMatchChange]);
  if (!active) return null;
  return (
    <SupportedRelatedWorkspaces
      key={JSON.stringify([props.serverId, props.projectId])}
      {...props}
    />
  );
}

function SupportedRelatedWorkspaces({
  serverId,
  projectId,
  textSource,
  deciding,
  onStrongMatchChange,
  onContinue,
  onCreateNew,
}: Props) {
  const draft = useSyncExternalStore(
    textSource.subscribe,
    textSource.getSnapshot,
    textSource.getSnapshot,
  );
  const settled = useSettledDraft(draft);
  const [dismissed, setDismissed] = useState(false);
  const trimmed = settled.trim();
  // Clearing the composer starts a new thought, so an earlier dismissal no longer applies.
  useEffect(() => {
    if (trimmed.length === 0) setDismissed(false);
  }, [trimmed]);

  // Only a material change advances the key, so continuing a sentence reuses the answer.
  const [queryDraft, setQueryDraft] = useState("");
  useEffect(() => {
    setQueryDraft((current) => resolveQueryDraft(current, trimmed));
  }, [trimmed]);

  // Drop stale matches immediately while the next request is debouncing.
  const current =
    queryDraft.length > 0 && resolveQueryDraft(queryDraft, draft.trim()) === queryDraft;
  const suggestions = useFetchQuery({
    dataShape: "value",
    enabled: !dismissed && current,
    queryKey: ["related-workspaces", serverId, projectId ?? "", queryDraft],
    queryFn: async (): Promise<WorkspaceMatch[]> => {
      const client = getHostRuntimeStore().getClient(serverId);
      if (!client) return [];
      return client.suggestWorkspaceMatches({
        draft: queryDraft,
        ...(projectId ? { projectId } : {}),
      });
    },
    staleTimeMs: SUGGESTION_TTL_MS,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const matches = dismissed || !current ? [] : (suggestions.data ?? []);
  const visible = selectDisplayedMatches(matches);
  const firstAvailable = useAvailableWorkspace(serverId, visible[0]);
  const secondAvailable = useAvailableWorkspace(serverId, visible[1]);
  const displayed = visible.filter((_, index) => (index === 0 ? firstAvailable : secondAvailable));
  const strongMatch = selectStrongMatch(displayed);
  useEffect(() => {
    onStrongMatchChange(strongMatch);
  }, [strongMatch, onStrongMatchChange]);

  // Leaving the screen, or switching to a terminal launch, releases the held match so the next
  // send is not questioned by a suggestion that is no longer on screen.
  useEffect(() => () => onStrongMatchChange(null), [onStrongMatchChange]);

  const dismiss = useCallback(() => setDismissed(true), []);
  // While a decision is open the card always renders: it holds the draft, so Create a new
  // workspace instead has to stay reachable even if the suggestion has since gone away.
  if (displayed.length === 0 && !deciding) return null;

  return (
    <View style={styles.card} testID="related-workspaces">
      <View style={styles.header}>
        <Text style={styles.heading}>{resolveHeading(deciding, displayed.length > 0)}</Text>
        {deciding ? null : (
          <Button
            variant="ghost"
            size="sm"
            onPress={dismiss}
            accessibilityLabel="Hide related workspaces"
            testID="related-workspaces-dismiss"
          >
            Dismiss
          </Button>
        )}
      </View>
      {displayed.map((match) => (
        <RelatedWorkspaceRow
          key={match.workspaceId}
          serverId={serverId}
          match={match}
          onContinue={onContinue}
        />
      ))}
      {deciding ? (
        <Button
          variant="secondary"
          size="md"
          onPress={onCreateNew}
          testID="related-workspaces-create-new"
        >
          Create a new workspace instead
        </Button>
      ) : null}
    </View>
  );
}

function resolveHeading(deciding: boolean, hasMatches: boolean): string {
  if (!deciding) return "Already working on this?";
  return hasMatches ? "Continue in an existing workspace?" : "Create a new workspace?";
}

/**
 * Holds off until typing pauses. The draft is also the query key, so this is what keeps a long
 * message from asking the host once per keystroke.
 */
function useSettledDraft(draft: string): string {
  const [settled, setSettled] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSettled(draft), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [draft]);
  return settled;
}

// A cached suggestion can outlive the workspace. Only interrupt Send for a usable destination.
function useAvailableWorkspace(serverId: string, match: WorkspaceMatch | undefined) {
  return useWorkspaceFields(serverId, match?.workspaceId ?? null, (workspace) =>
    Boolean(
      !workspace.archivingAt &&
      !workspace.background &&
      workspace.workspaceDirectory &&
      (workspace.title ?? workspace.name),
    ),
  );
}

function RelatedWorkspaceRow({
  serverId,
  match,
  onContinue,
}: {
  serverId: string;
  match: WorkspaceMatch;
  onContinue: (target: RelatedWorkspaceTarget) => void;
}) {
  const workspace = useWorkspaceFields(serverId, match.workspaceId, (candidate) => ({
    title: candidate.title ?? candidate.name,
    projectName: candidate.projectCustomName ?? candidate.projectDisplayName,
    workspaceDirectory: candidate.workspaceDirectory,
    branch: candidate.project?.checkout.currentBranch ?? null,
    activityAt: candidate.lastUserMessageAt ?? candidate.statusEnteredAt,
  }));
  const title = workspace?.title ?? "";
  const workspaceDirectory = workspace?.workspaceDirectory ?? "";
  const handleContinue = useCallback(() => {
    if (!workspaceDirectory) return;
    onContinue({ workspaceId: match.workspaceId, workspaceDirectory, title });
  }, [match.workspaceId, onContinue, title, workspaceDirectory]);
  // A workspace this client has not loaded cannot be described or opened accurately.
  if (!workspace || !title || !workspaceDirectory) return null;

  const meta = [
    workspace.projectName,
    workspace.branch,
    workspace.activityAt ? formatCompactTimeAgo(workspace.activityAt) : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(" · ");

  return (
    <View style={styles.row} testID={`related-workspace-${match.workspaceId}`}>
      <View style={styles.rowText}>
        <Text style={styles.title} numberOfLines={1}>
          {title}
        </Text>
        {meta ? (
          <Text style={styles.meta} numberOfLines={1}>
            {meta}
          </Text>
        ) : null}
        {match.reason ? (
          <Text style={styles.reason} numberOfLines={2}>
            {match.reason}
          </Text>
        ) : null}
      </View>
      <Button
        variant="default"
        size="md"
        onPress={handleContinue}
        accessibilityLabel={`Continue in ${title}`}
        testID={`related-workspace-continue-${match.workspaceId}`}
      >
        Continue here
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    gap: theme.spacing[2],
    marginBottom: theme.spacing[2],
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  heading: { color: theme.colors.foreground, fontSize: theme.fontSize.sm, fontWeight: "600" },
  row: { flexDirection: "row", alignItems: "center", gap: theme.spacing[3] },
  rowText: { flex: 1, gap: 2 },
  title: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  meta: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  reason: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
