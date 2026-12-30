import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { PlaceRef } from "@getpaseo/protocol/sharing";
import type {
  SharingInviteView,
  SharingManagementError,
  SharingOverview,
} from "@getpaseo/protocol/sharing-management";
import { SettingsCard, SettingsCollapsibleRow, SettingsSwitch } from "@/components/settings";
import { CopyField } from "@/components/settings/copy-field";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { JoinedField } from "@/components/settings/joined-field";
import { SettingsStatusLine } from "@/components/settings/settings-status-line";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { useFetchQuery } from "@/data/query";
import { useHostFeatureMap } from "@/runtime/host-features";
import { useHostRuntimeClient, useHosts } from "@/runtime/host-runtime";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { settingsStyles } from "@/styles/settings";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import {
  describeAccess,
  formatDay,
  INVITE_LIFETIME_DAYS,
  invitationLink,
  inviteExpiry,
  isEmailAddress,
  sharingSummary,
  workspaceSharing,
  type SharingAccessRow,
  type WorkspaceSharing,
} from "./model";

/**
 * The owner's sharing screen (docs/sharing.md): who each workspace is shared with,
 * inviting a Google account to read it, revoking, and marking a workspace private.
 *
 * It renders one block per host that advertises `features.sharing`, and nothing at all
 * when none does. The settings catalog hides the whole section in that case too.
 */
export function SharingPane() {
  const hosts = useHosts();
  const serverIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const sharing = useHostFeatureMap(serverIds, "sharing");
  const sharingHosts = hosts.filter((host) => sharing.get(host.serverId) === true);
  return (
    <>
      {sharingHosts.map((host) => (
        <SharingHostSection
          key={host.serverId}
          serverId={host.serverId}
          // One host is the usual case; name the host only when there is a choice.
          title={sharingHosts.length > 1 ? `Sharing on ${host.label}` : "Sharing"}
        />
      ))}
    </>
  );
}

interface OverviewData {
  overview: SharingOverview;
  /** The share gateway's address, or null when the daemon is not configured with it. */
  publicOrigin: string | null;
}

/** An invitation just created. Its token is shown once and exists nowhere else. */
interface IssuedInvite {
  email: string;
  workspaceName: string;
  token: string;
  expiresAt: string;
}

const ERROR_TEXT: Record<string, string> = {
  access_denied: "Only the owner can manage sharing.",
  store_unavailable: "The host cannot read its sharing records, so nothing was changed.",
  place_unreachable: "This workspace cannot be shared right now.",
  capability_not_allowed: "This release only shares read-only access.",
  limit_reached: "The host has reached its limit for this. Revoke something first.",
  try_again: "Something else changed at the same moment. Try again.",
};

/** Turns a refusal into an error the screen can show. An unknown code keeps the host's words. */
function unwrap<Payload extends { error: SharingManagementError | null }>(payload: Payload) {
  if (payload.error)
    throw new Error(ERROR_TEXT[payload.error.code] ?? (payload.error.message || "Not changed."));
  return payload;
}

const RECONNECT = "Reconnect to this host to manage sharing.";

function SharingHostSection({ serverId, title }: { serverId: string; title: string }) {
  const client = useHostRuntimeClient(serverId);
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => ["host", serverId, "sharing-overview"] as const, [serverId]);
  const query = useFetchQuery<OverviewData, Error>({
    queryKey,
    queryFn: async () => {
      if (!client) throw new Error(RECONNECT);
      const payload = unwrap(await client.getSharingOverview());
      if (!payload.overview) throw new Error("The host sent no sharing records.");
      return { overview: payload.overview, publicOrigin: payload.publicOrigin ?? null };
    },
    enabled: client !== null,
    retry: false,
    dataShape: "value",
    staleTimeMs: 0,
  });
  const records = useSessionStore((state) => state.sessions[serverId]?.workspaces);
  const workspaces = useMemo(
    () =>
      [...(records?.values() ?? [])]
        .filter((workspace) => workspace.archivingAt === null)
        .sort((a, b) => workspaceName(a).localeCompare(workspaceName(b))),
    [records],
  );

  const [issued, setIssued] = useState<IssuedInvite | null>(null);
  const dismissIssued = useCallback(() => setIssued(null), []);

  // Every change is shown from the host's own answer: the list is patched at once from
  // the response, then read again so it never drifts from what the host holds.
  const patch = useCallback(
    (change: (overview: SharingOverview) => SharingOverview) => {
      queryClient.setQueryData<OverviewData>(queryKey, (current) =>
        current ? { ...current, overview: change(current.overview) } : current,
      );
      void queryClient.invalidateQueries({ queryKey });
    },
    [queryClient, queryKey],
  );

  const invite = useMutation({
    mutationFn: async (input: { workspace: WorkspaceDescriptor; email: string }) => {
      if (!client) throw new Error(RECONNECT);
      const place: PlaceRef = { kind: "workspace", id: input.workspace.id };
      const placed = query.data?.overview.placements.some(
        (placement) => placement.workspaceId === input.workspace.id,
      );
      // Nobody can reach a workspace until the owner places it. The first invitation is
      // that explicit act; it goes under the root, in no shared folder.
      if (!placed)
        unwrap(
          await client.placeSharingWorkspace({ workspaceId: input.workspace.id, spaceId: null }),
        );
      const payload = unwrap(
        await client.createSharingInvite({
          place,
          preset: "viewer",
          capabilities: null,
          // Only this Google account can use the link, and only once.
          emailAllowlist: [input.email],
          expiresAt: inviteExpiry(),
          maxUses: 1,
        }),
      );
      if (!payload.invite || !payload.token) throw new Error("The host returned no invitation.");
      return { invite: payload.invite, token: payload.token, input };
    },
    onSuccess: ({ invite: created, token, input }) => {
      setIssued({
        email: input.email,
        workspaceName: workspaceName(input.workspace),
        token,
        expiresAt: created.expiresAt,
      });
      patch((overview) => ({
        ...overview,
        placements: overview.placements.some((entry) => entry.workspaceId === input.workspace.id)
          ? overview.placements
          : [
              ...overview.placements,
              { workspaceId: input.workspace.id, spaceId: null, executionMode: "unset" },
            ],
        pendingInvites: [...overview.pendingInvites, created],
      }));
    },
  });

  const revokeGrant = useMutation({
    mutationFn: async (grantId: string) => {
      if (!client) throw new Error(RECONNECT);
      unwrap(await client.removeSharingGrant(grantId));
      return grantId;
    },
    onSuccess: (grantId) =>
      patch((overview) => ({
        ...overview,
        grants: overview.grants.filter((grant) => grant.id !== grantId),
      })),
  });

  const revokeInvite = useMutation({
    mutationFn: async (inviteId: string) => {
      if (!client) throw new Error(RECONNECT);
      unwrap(await client.revokeSharingInvite(inviteId));
      return inviteId;
    },
    onSuccess: (inviteId) =>
      patch((overview) => ({
        ...overview,
        pendingInvites: overview.pendingInvites.filter((entry) => entry.id !== inviteId),
      })),
  });

  const setPrivate = useMutation({
    mutationFn: async (input: { workspaceId: string; isPrivate: boolean }) => {
      if (!client) throw new Error(RECONNECT);
      const place: PlaceRef = { kind: "workspace", id: input.workspaceId };
      unwrap(await client.setSharingPrivate({ place, isPrivate: input.isPrivate }));
      return { place, isPrivate: input.isPrivate };
    },
    onSuccess: ({ place, isPrivate }) =>
      patch((overview) => {
        const others = overview.privateMarks.filter(
          (mark) => !(mark.place.kind === "workspace" && mark.place.id === place.id),
        );
        return {
          ...overview,
          privateMarks: isPrivate
            ? [...others, { place, markedAt: new Date().toISOString() }]
            : others,
        };
      }),
  });

  const handleInvite = useCallback(
    (workspace: WorkspaceDescriptor, email: string) => invite.mutate({ workspace, email }),
    [invite],
  );
  const handleRevokeGrant = useCallback(
    (row: SharingAccessRow) => {
      void confirmDialog({
        title: `Remove ${row.name}?`,
        message: "They lose access to this workspace immediately.",
        confirmLabel: "Remove",
        destructive: true,
      }).then((confirmed) => {
        if (confirmed) revokeGrant.mutate(row.grant.id);
        return undefined;
      });
    },
    [revokeGrant],
  );
  const handleRevokeInvite = useCallback(
    (inviteId: string) => revokeInvite.mutate(inviteId),
    [revokeInvite],
  );
  const handlePrivate = useCallback(
    (workspaceId: string, isPrivate: boolean) => setPrivate.mutate({ workspaceId, isPrivate }),
    [setPrivate],
  );

  const data = query.data;
  const failure =
    query.error ?? invite.error ?? revokeGrant.error ?? revokeInvite.error ?? setPrivate.error;

  return (
    <SettingsSection
      title={title}
      info="Give other people, signed in with Google, read-only access to a workspace. Nobody reaches a workspace until you invite them to it."
      testID={`sharing-${serverId}`}
    >
      <View style={[settingsStyles.card, styles.body]} testID="sharing-what-guests-see">
        <Text style={settingsStyles.rowTitle}>What a guest can do</Text>
        <Text style={settingsStyles.rowHint}>
          Guests can read the thread timelines of a workspace you share. Timelines include file
          paths on this host and anything an agent printed. Guests cannot send messages yet.
        </Text>
      </View>

      {issued ? (
        <IssuedInviteCard
          key={issued.token}
          issued={issued}
          publicOrigin={data?.publicOrigin ?? null}
          onDone={dismissIssued}
        />
      ) : null}

      <SettingsStatusLine message={failure ? toErrorMessage(failure) : null} />
      {data?.overview.truncated ? (
        <Text style={settingsStyles.rowHint}>
          The host holds more sharing records than it sends at once, so some are not listed.
        </Text>
      ) : null}

      {data ? (
        <SettingsCard testID="sharing-workspaces">
          {workspaces.map((workspace) => (
            <WorkspaceSharingRow
              key={workspace.id}
              workspace={workspace}
              sharing={workspaceSharing(data.overview, workspace.id)}
              inviting={invite.isPending && invite.variables?.workspace.id === workspace.id}
              busyGrantId={revokeGrant.isPending ? (revokeGrant.variables ?? null) : null}
              busyInviteId={revokeInvite.isPending ? (revokeInvite.variables ?? null) : null}
              privateBusy={
                setPrivate.isPending && setPrivate.variables?.workspaceId === workspace.id
              }
              onInvite={handleInvite}
              onRevokeGrant={handleRevokeGrant}
              onRevokeInvite={handleRevokeInvite}
              onPrivate={handlePrivate}
            />
          ))}
        </SettingsCard>
      ) : null}
      {data && workspaces.length === 0 ? (
        <Text style={settingsStyles.rowHint}>This host has no workspaces to share yet.</Text>
      ) : null}
    </SettingsSection>
  );
}

function workspaceName(workspace: WorkspaceDescriptor): string {
  return workspace.title?.trim() || workspace.name;
}

/** The new invitation's link, shown once. Closing it does not revoke the invitation. */
function IssuedInviteCard({
  issued,
  publicOrigin,
  onDone,
}: {
  issued: IssuedInvite;
  publicOrigin: string | null;
  onDone: () => void;
}) {
  const link = invitationLink(publicOrigin, issued.token);
  return (
    <View style={[settingsStyles.card, styles.body]} testID="sharing-issued-invite">
      <Text style={settingsStyles.rowTitle}>{`Invitation for ${issued.email}`}</Text>
      <Text style={settingsStyles.rowHint}>
        {`Send this to them yourself. It opens ${issued.workspaceName} read-only, works once, only for that Google account, until ${formatDay(issued.expiresAt)}. It will not be shown again.`}
      </Text>
      {link ? (
        <CopyField label="Invitation link" value={link} testID="sharing-issued-link" />
      ) : (
        <CopyField
          label="Invitation token"
          value={issued.token}
          hint="The share address is not configured on this host, so there is no link to send. Add publicOrigin to the host's sharing configuration, then invite again."
          testID="sharing-issued-token"
        />
      )}
      <View style={styles.actions}>
        <Button variant="ghost" onPress={onDone}>
          Done
        </Button>
      </View>
    </View>
  );
}

function WorkspaceSharingRow({
  workspace,
  sharing,
  inviting,
  busyGrantId,
  busyInviteId,
  privateBusy,
  onInvite,
  onRevokeGrant,
  onRevokeInvite,
  onPrivate,
}: {
  workspace: WorkspaceDescriptor;
  sharing: WorkspaceSharing;
  inviting: boolean;
  busyGrantId: string | null;
  busyInviteId: string | null;
  privateBusy: boolean;
  onInvite: (workspace: WorkspaceDescriptor, email: string) => void;
  onRevokeGrant: (row: SharingAccessRow) => void;
  onRevokeInvite: (inviteId: string) => void;
  onPrivate: (workspaceId: string, isPrivate: boolean) => void;
}) {
  const [email, setEmail] = useState("");
  const [resetKey, setResetKey] = useState(0);
  const address = email.trim().toLowerCase();
  const submit = useCallback(() => {
    if (!isEmailAddress(address)) return;
    onInvite(workspace, address);
    setEmail("");
    setResetKey((key) => key + 1);
  }, [address, onInvite, workspace]);
  const togglePrivate = useCallback(
    (value: boolean) => onPrivate(workspace.id, value),
    [onPrivate, workspace.id],
  );
  const shared = sharing.access.length > 0 || sharing.invites.length > 0 || sharing.private;
  return (
    <SettingsCollapsibleRow
      label={workspaceName(workspace)}
      summary={sharingSummary(sharing)}
      hint={workspace.projectDisplayName}
      defaultExpanded={shared}
      testID={`sharing-workspace-${workspace.id}`}
    >
      {sharing.access.map((row) => (
        <AccessRow
          key={row.grant.id}
          row={row}
          busy={busyGrantId === row.grant.id}
          onRevoke={onRevokeGrant}
        />
      ))}
      {sharing.invites.map((pending) => (
        <InviteRow
          key={pending.id}
          invite={pending}
          busy={busyInviteId === pending.id}
          onRevoke={onRevokeInvite}
        />
      ))}
      <View style={styles.invite}>
        {/* Inviting issues a link, so it stays an explicit submit. */}
        <JoinedField
          label="Google address to invite"
          initialValue=""
          resetKey={resetKey}
          onChangeText={setEmail}
          onSubmit={submit}
          submitLabel="Invite"
          submitAccessibilityLabel={`Invite to ${workspaceName(workspace)}`}
          submitDisabled={!isEmailAddress(address)}
          busy={inviting}
          placeholder="name@gmail.com"
          autoCapitalize="none"
          autoCorrect={false}
          inputMode="email"
          maxLength={320}
          testID={`sharing-invite-${workspace.id}`}
        />
        <Text style={settingsStyles.rowHint}>
          {`Read-only. The link works once, for that account, for ${INVITE_LIFETIME_DAYS} days.`}
        </Text>
      </View>
      <SettingsSwitch
        label="Private"
        hint="Access given through a shared folder stops here. People invited to this workspace itself keep theirs."
        value={sharing.private}
        onValueChange={togglePrivate}
        disabled={privateBusy}
        testID={`sharing-private-${workspace.id}`}
      />
    </SettingsCollapsibleRow>
  );
}

function AccessRow({
  row,
  busy,
  onRevoke,
}: {
  row: SharingAccessRow;
  busy: boolean;
  onRevoke: (row: SharingAccessRow) => void;
}) {
  const revoke = useCallback(() => onRevoke(row), [onRevoke, row]);
  const granted = `${describeAccess(row.grant.capabilities)} · granted ${formatDay(row.grant.createdAt)}`;
  return (
    <View style={settingsStyles.row} testID={`sharing-grant-${row.grant.id}`}>
      <View style={settingsStyles.rowContent}>
        <View style={styles.heading}>
          <Text style={settingsStyles.rowTitle} numberOfLines={1}>
            {row.name}
          </Text>
          {row.disabled ? <StatusBadge label="Disabled" variant="muted" /> : null}
        </View>
        {row.detail ? <Text style={settingsStyles.rowHint}>{row.detail}</Text> : null}
        <Text style={settingsStyles.rowHint}>
          {row.through ? `${granted} · through ${row.through}` : granted}
        </Text>
      </View>
      {/* Access that comes through a folder is changed on the folder, not from one workspace. */}
      {row.through === null ? (
        <Button
          variant="outline"
          onPress={revoke}
          disabled={busy}
          accessibilityLabel={`Remove ${row.name}`}
        >
          {busy ? "Removing..." : "Remove"}
        </Button>
      ) : null}
    </View>
  );
}

function InviteRow({
  invite,
  busy,
  onRevoke,
}: {
  invite: SharingInviteView;
  busy: boolean;
  onRevoke: (inviteId: string) => void;
}) {
  const revoke = useCallback(() => onRevoke(invite.id), [invite.id, onRevoke]);
  const who = invite.emailAllowlist?.join(", ") ?? "Anyone with the link";
  return (
    <View style={settingsStyles.row} testID={`sharing-invite-row-${invite.id}`}>
      <View style={settingsStyles.rowContent}>
        <View style={styles.heading}>
          <Text style={settingsStyles.rowTitle} numberOfLines={1}>
            {who}
          </Text>
          <StatusBadge label="Invited" variant="warning" />
        </View>
        <Text style={settingsStyles.rowHint}>
          {`${describeAccess(invite.capabilities)} · not used yet · expires ${formatDay(invite.expiresAt)}`}
        </Text>
      </View>
      <Button
        variant="outline"
        onPress={revoke}
        disabled={busy}
        accessibilityLabel={`Revoke invitation for ${who}`}
      >
        {busy ? "Revoking..." : "Revoke"}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: {
    padding: theme.spacing[4],
    gap: theme.spacing[3],
  },
  actions: {
    flexDirection: "row",
    gap: theme.spacing[2],
  },
  heading: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  invite: {
    padding: theme.spacing[4],
    gap: theme.spacing[2],
  },
}));
