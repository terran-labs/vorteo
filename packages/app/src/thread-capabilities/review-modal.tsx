import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { OwnerLockBadge } from "@/components/settings/owner-lock";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StatusBadge } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import { useOptionalToast } from "@/contexts/toast-context";
import { useOwnerAccess } from "@/execution-installation/owner-access";
import { createProfileFollower } from "./follow-profile";
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  filterReviews,
  planBulk,
  planFix,
  withProfileRuleDrift,
  type Difference,
  type FixKind,
  type FixPlan,
  type PlannedChange,
  type ProfileRuleDrift,
  type ReviewFilter,
  type ThreadReview,
} from "./model";
import {
  applyFixPlan,
  followNodeAccessOnHost,
  HostReviewCollector,
  readProfileRuleDrift,
  type HostAbilities,
  type HostReview,
} from "./use-review-data";

const HEADER = { title: "Thread permissions and capabilities" };
const FILTERS: { value: ReviewFilter; label: string }[] = [
  { value: "attention", label: "Needs attention" },
  { value: "all", label: "All" },
];
const BULK_TITLES: Record<"grant-missing" | "match-profile" | "share", string> = {
  "grant-missing": "Grant missing nodes to all",
  "match-profile": "Match profile for all",
  share: "Share nodes with workers for all",
};

type Outcome = { ok: true } | { ok: false; message: string };
type NodeNamer = (nodeId: string) => string;

interface Pending {
  title: string;
  plans: FixPlan[];
  skippedSelfManaged: number;
  bulk: boolean;
  /** One line per thread for a single thread, a summary by kind for many. */
  lines: string[];
}

function describeChange(change: PlannedChange, name: NodeNamer): string {
  const node = change.nodeId ? name(change.nodeId) : "";
  const text: Record<PlannedChange["kind"], string> = {
    "add-node": `Grant ${node}`,
    "remove-node": `Remove ${node}`,
    "host-on": "Allow the Host",
    "host-off": "Prefer nodes over the Host",
    primary: `Make ${node} the primary node`,
    "share-on": "Share nodes with workers",
    "share-off": "Stop sharing nodes with new workers",
    "browser-on": "Turn browser access on",
    "browser-off": "Turn browser access off",
    "worker-links": "Update worker links from its profile",
    instructions: "Update profile instructions, from its next message",
    skills: "Update skills from its profile",
    reserve: "Update usage reserve from its profile",
  };
  return text[change.kind];
}

function summarizePlans(plans: readonly FixPlan[], name: NodeNamer): string[] {
  const counts = new Map<string, number>();
  for (const plan of plans) {
    for (const change of plan.changes) {
      const line = describeChange(change, name);
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
  }
  return [...counts].map(
    ([line, count]) => `${line}: ${count} ${count === 1 ? "thread" : "threads"}`,
  );
}

const FIXED_DIFFERENCE_TEXT: Partial<Record<Difference["field"], string>> = {
  "worker-links": "Worker links differ from its profile.",
  instructions: "Its profile's instructions changed since it started.",
  skills: "Its profile's skills changed since it started.",
  reserve: "Usage reserve differs from its profile.",
  settings: "Its profile's default effort or permission level changed. Not changed from here.",
};

function describeDifference(difference: Difference, review: ThreadReview, name: NodeNamer): string {
  const names = (ids: readonly string[]) => ids.map(name).join(", ");
  switch (difference.field) {
    case "profile":
      return "Its profile is no longer in this installation.";
    case "nodes": {
      const parts: string[] = [];
      if (review.missingNodeIds.length) parts.push(`Missing ${names(review.missingNodeIds)}.`);
      if (review.blockedNodeIds.length) {
        parts.push(
          `Cannot be given ${names(review.blockedNodeIds)} until its parent thread has it.`,
        );
      }
      if (review.extraNodeIds.length) {
        parts.push(`Has ${names(review.extraNodeIds)}, which its profile does not list.`);
      }
      return parts.join(" ");
    }
    case "host":
      return difference.expected === "off"
        ? "Uses the Host; its profile prefers nodes."
        : "Prefers nodes; its profile allows the Host.";
    case "primary":
      return `Primary node should be ${difference.expected ? name(difference.expected) : "the Host"}.`;
    case "sharing":
      return "Does not share its nodes with workers.";
    case "browser":
      return `Browser access is ${difference.actual}; its profile sets it ${difference.expected}.`;
    case "model":
      return difference.expected
        ? `Runs ${difference.actual}; its profile lists ${difference.expected}. Change it in the thread's own profile menu.`
        : "Model or effort changed since it started. Change it in the thread's own profile menu.";
    case "effort":
      return `Effort is ${difference.actual ?? "the default"}; its profile sets ${difference.expected}. Change it in the thread's own profile menu.`;
    case "permission":
      return `Permission mode is ${difference.actual}; its profile sets ${difference.expected}. Not changed from here.`;
    default:
      return FIXED_DIFFERENCE_TEXT[difference.field] ?? "";
  }
}

function confirmText(pending: Pending): string {
  if (pending.plans.length === 0) return "Nothing to change for the threads shown.";
  if (!pending.bulk) {
    return "Only what is listed changes. No running turn is interrupted, and model and permission level stay as they are.";
  }
  const count = pending.plans.length;
  return `This changes ${count} ${count === 1 ? "thread" : "threads"}. No running turn is interrupted, no node is removed, and model and permission level stay as they are.`;
}

function abilityNotice(abilities: HostAbilities, ownerLocked: boolean): string | null {
  if (!abilities.supportsNodeChanges) {
    return "This Host cannot change a running thread's nodes. Showing what it reports; fixes need a Host update.";
  }
  if (ownerLocked) return "Unlock settings to change anything here.";
  if (abilities.refusal === "password_not_configured") {
    return "This Host has no owner password, so thread nodes cannot be changed from the interface.";
  }
  if (!abilities.mayChangeNodes) {
    return "Only a direct, signed-in owner session can change a thread's nodes. This view is read-only.";
  }
  return null;
}

function NodeChips(props: { review: ThreadReview; name: NodeNamer }) {
  const { review, name } = props;
  const { thread } = review;
  if (thread.withoutTools) return <Text style={styles.muted}>Chat only: holds no nodes.</Text>;
  return (
    <View style={styles.chips}>
      {thread.hostExcluded ? null : (
        <View style={styles.chip}>
          <Text style={styles.chipText}>Host</Text>
        </View>
      )}
      {thread.attachedNodeIds.map((nodeId) => (
        <View key={nodeId} style={styles.chip}>
          <Text style={styles.chipText} numberOfLines={1}>
            {name(nodeId)}
            {thread.primaryNodeId === nodeId ? " · primary" : ""}
          </Text>
        </View>
      ))}
      {[...review.missingNodeIds, ...review.blockedNodeIds].map((nodeId) => (
        <View key={nodeId} style={[styles.chip, styles.chipMissing]}>
          <Text style={[styles.chipText, styles.chipMissingText]} numberOfLines={1}>
            Missing {name(nodeId)}
          </Text>
        </View>
      ))}
    </View>
  );
}

function RowControls(props: {
  review: ThreadReview;
  abilities: HostAbilities;
  locked: boolean;
  onShare: (value: boolean) => void;
  onBrowser: (value: boolean) => void;
  onMatch: () => void;
}) {
  const { review, abilities, locked } = props;
  const { thread } = review;
  const matchable =
    planFix(review, "match-profile", {
      removeExtraNodes: true,
      canSetBrowserAccess: abilities.keepsProfileOnBrowserChange,
    }) !== null;
  return (
    <View style={styles.controls}>
      {abilities.supportsSharing && !thread.withoutTools ? (
        <View style={styles.control}>
          <Text style={styles.controlLabel}>Share nodes with workers</Text>
          <Switch
            value={review.sharesWithWorkers}
            disabled={locked}
            accessibilityLabel={`Share nodes with workers: ${thread.title}`}
            onValueChange={props.onShare}
          />
        </View>
      ) : null}
      <View style={styles.control}>
        <Text style={styles.controlLabel}>Browser access</Text>
        {thread.browserAccess === null ? (
          <Text style={styles.muted}>Not offered</Text>
        ) : (
          <Switch
            value={thread.browserAccess}
            disabled={locked || !abilities.keepsProfileOnBrowserChange}
            accessibilityLabel={`Browser access: ${thread.title}`}
            accessibilityHint="Applies from the thread's next turn"
            onValueChange={props.onBrowser}
          />
        )}
      </View>
      <View style={styles.grow} />
      {review.profileState === "found" ? (
        <Button
          variant="secondary"
          size="sm"
          disabled={locked || !matchable}
          onPress={props.onMatch}
          testID={`thread-capabilities-match-${thread.id}`}
        >
          Match profile
        </Button>
      ) : null}
    </View>
  );
}

function ThreadRow(props: {
  review: ThreadReview;
  abilities: HostAbilities;
  canChange: boolean;
  busy: boolean;
  outcome: Outcome | undefined;
  name: NodeNamer;
  onMatch: (review: ThreadReview) => void;
  onToggle: (review: ThreadReview, kind: FixKind, value: boolean) => void;
}) {
  const { review, abilities, canChange, busy, outcome, name, onMatch, onToggle } = props;
  const { thread } = review;
  const share = useCallback(
    (value: boolean) => onToggle(review, value ? "share" : "stop-sharing", value),
    [onToggle, review],
  );
  const browser = useCallback(
    (value: boolean) => onToggle(review, "browser", value),
    [onToggle, review],
  );
  const match = useCallback(() => onMatch(review), [onMatch, review]);
  let profileLabel = "Own settings, no profile";
  if (review.profileState !== "none") profileLabel = thread.profileName ?? "Profile";
  return (
    <View style={styles.row} testID={`thread-capabilities-row-${thread.id}`}>
      <View style={styles.rowHead}>
        <Text style={styles.rowTitle} numberOfLines={1}>
          {thread.title}
        </Text>
        {thread.running ? <StatusBadge label="Running" variant="muted" size="xs" /> : null}
        {review.managesOwnNodes ? (
          <StatusBadge label="Manages its own nodes" variant="muted" size="xs" />
        ) : null}
        {review.needsAttention ? (
          <StatusBadge label="Differs" variant="warning" size="xs" />
        ) : (
          <StatusBadge label="Matches" variant="success" size="xs" />
        )}
      </View>
      <Text style={styles.muted} numberOfLines={1}>
        {profileLabel}
        {thread.parentId ? " · worker" : ""}
        {thread.detached ? " · detached" : ""}
      </Text>
      <NodeChips review={review} name={name} />
      {review.differences.map((difference) => (
        <Text key={difference.field} style={styles.difference}>
          {describeDifference(difference, review, name)}
        </Text>
      ))}
      {review.unregisteredNodeIds.length ? (
        <Text style={styles.muted}>
          Its profile lists {review.unregisteredNodeIds.join(", ")}, which this Host no longer has.
        </Text>
      ) : null}
      <RowControls
        review={review}
        abilities={abilities}
        locked={!canChange || busy}
        onShare={share}
        onBrowser={browser}
        onMatch={match}
      />
      {outcome ? (
        <Text style={outcome.ok ? styles.success : styles.failure} accessibilityRole="alert">
          {outcome.ok ? "Updated." : `Not changed: ${outcome.message}`}
        </Text>
      ) : null}
    </View>
  );
}

interface Section {
  key: string;
  title: string;
  host: HostReview;
  reviews: ThreadReview[];
}

function buildSections(
  hosts: readonly HostReview[],
  hostLabels: Record<string, string>,
  filter: ReviewFilter,
  missingNodeId: string | null,
): Section[] {
  const sections: Section[] = [];
  for (const host of hosts) {
    const byFolder = new Map<string, ThreadReview[]>();
    for (const review of filterReviews(host.reviews, filter, missingNodeId)) {
      const folder = host.folders[review.thread.id] ?? "";
      byFolder.set(folder, [...(byFolder.get(folder) ?? []), review]);
    }
    for (const [folder, reviews] of [...byFolder].sort(([a], [b]) => a.localeCompare(b))) {
      const label =
        hosts.length > 1 ? `${hostLabels[host.serverId] ?? "Host"} · ${folder}` : folder;
      sections.push({ key: `${host.serverId}:${folder}`, title: label, host, reviews });
    }
  }
  return sections;
}

export function ThreadCapabilitiesReviewModal(props: {
  visible: boolean;
  onClose: () => void;
  /** Fixed data in place of the connected Hosts, for previews and tests. */
  demo?: HostReview[];
  /** Opens on the threads that lack this node. */
  initialMissingNodeId?: string | null;
}) {
  const { visible, onClose, demo } = props;
  const owner = useOwnerAccess();
  const hosts = useHosts();
  const connected = useSessionStore((state) => Object.keys(state.sessions).join("|"));
  const [collected, setCollected] = useState<Record<string, HostReview>>({});
  const [filter, setFilter] = useState<ReviewFilter>("attention");
  const [missingNodeId, setMissingNodeId] = useState<string | null>(
    props.initialMissingNodeId ?? null,
  );
  const [includeSelfManaged, setIncludeSelfManaged] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);

  const collect = useCallback((review: HostReview) => {
    setCollected((current) => ({ ...current, [review.serverId]: review }));
  }, []);
  const serverIds = useMemo(
    () => (demo ? [] : connected.split("|").filter(Boolean)),
    [connected, demo],
  );
  const rawReviews = useMemo(
    () => demo ?? serverIds.flatMap((id) => (collected[id] ? [collected[id]] : [])),
    [demo, serverIds, collected],
  );
  const [drift, setDrift] = useState<Record<string, ProfileRuleDrift>>({});
  const [driftRound, setDriftRound] = useState(0);
  // Which threads to ask about: a short signature, so a thread's ordinary updates do not re-ask.
  const driftAsk = useMemo(
    () =>
      rawReviews
        .filter((host) => host.ready && host.abilities.reportsProfileDrift)
        .map((host) => {
          const ids = host.reviews.filter((entry) => entry.profile).map((entry) => entry.thread.id);
          return `${host.serverId}=${ids.join(",")}`;
        })
        .join(";"),
    [rawReviews],
  );
  useEffect(() => {
    if (demo || !driftAsk) return undefined;
    let cancelled = false;
    void (async () => {
      const next: Record<string, ProfileRuleDrift> = {};
      for (const entry of driftAsk.split(";")) {
        const [serverId, ids] = entry.split("=");
        // A Host that cannot answer leaves its threads without this part of the review.
        const read = await readProfileRuleDrift(serverId, ids ? ids.split(",") : []).catch(
          () => ({}),
        );
        Object.assign(next, read);
      }
      if (!cancelled) setDrift(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [demo, driftAsk, driftRound]);
  const hostReviews = useMemo(
    () =>
      rawReviews.map((host) => ({
        ...host,
        reviews: host.reviews.map((entry) => withProfileRuleDrift(entry, drift[entry.thread.id])),
      })),
    [rawReviews, drift],
  );
  const hostLabels = useMemo(
    () => Object.fromEntries(hosts.map((host) => [host.serverId, host.label])),
    [hosts],
  );
  const abilitiesOf = useCallback(
    (serverId: string) => hostReviews.find((host) => host.serverId === serverId)?.abilities,
    [hostReviews],
  );
  const name = useCallback<NodeNamer>(
    (nodeId) => {
      for (const host of hostReviews) if (host.nodeLabels[nodeId]) return host.nodeLabels[nodeId];
      return nodeId;
    },
    [hostReviews],
  );
  const ownerLocked = owner.status === "locked" || owner.status === "checking";
  const sections = useMemo(
    () => buildSections(hostReviews, hostLabels, filter, missingNodeId),
    [hostReviews, hostLabels, filter, missingNodeId],
  );
  const shown = useMemo(() => sections.flatMap((section) => section.reviews), [sections]);
  const everyReview = useMemo(() => hostReviews.flatMap((host) => host.reviews), [hostReviews]);
  const attentionCount = everyReview.filter((review) => review.needsAttention).length;
  const lacking = useMemo(() => {
    const counts = new Map<string, number>();
    for (const review of everyReview) {
      for (const nodeId of [...review.missingNodeIds, ...review.blockedNodeIds]) {
        counts.set(nodeId, (counts.get(nodeId) ?? 0) + 1);
      }
    }
    return [...counts];
  }, [everyReview]);
  const canChangeOn = useCallback(
    (serverId: string) => {
      const abilities = abilitiesOf(serverId);
      return Boolean(abilities?.supportsNodeChanges && abilities.mayChangeNodes && !ownerLocked);
    },
    [abilitiesOf, ownerLocked],
  );
  const changeable = useMemo(
    () => shown.filter((review) => canChangeOn(review.thread.serverId)),
    [shown, canChangeOn],
  );

  const run = useCallback(
    async (plans: readonly FixPlan[]) => {
      setBusy(true);
      let done = 0;
      for (const plan of plans) {
        setProgress(`Applying ${done + 1} of ${plans.length}`);
        const abilities = abilitiesOf(plan.serverId);
        let outcome: Outcome = { ok: true };
        try {
          if (!abilities) throw new Error("This Host is not connected.");
          if (!demo) await applyFixPlan(plan, abilities);
        } catch (error) {
          outcome = { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
        setOutcomes((current) => ({ ...current, [plan.threadId]: outcome }));
        done += 1;
      }
      setProgress(null);
      setBusy(false);
      setDriftRound((round) => round + 1);
    },
    [abilitiesOf, demo],
  );

  const askBulk = useCallback(
    (kind: "grant-missing" | "match-profile" | "share") => {
      const browserCapable = changeable.every(
        (review) => abilitiesOf(review.thread.serverId)?.keepsProfileOnBrowserChange,
      );
      const { plans, skippedSelfManaged } = planBulk(changeable, kind, {
        includeSelfManaged,
        canSetBrowserAccess: browserCapable,
      });
      setPending({
        title: BULK_TITLES[kind],
        plans,
        skippedSelfManaged,
        bulk: true,
        lines: summarizePlans(plans, name),
      });
    },
    [changeable, includeSelfManaged, abilitiesOf, name],
  );
  const grantAll = useCallback(() => askBulk("grant-missing"), [askBulk]);
  const matchAll = useCallback(() => askBulk("match-profile"), [askBulk]);
  const shareAll = useCallback(() => askBulk("share"), [askBulk]);
  const askMatch = useCallback(
    (review: ThreadReview) => {
      const plan = planFix(review, "match-profile", {
        removeExtraNodes: true,
        canSetBrowserAccess: abilitiesOf(review.thread.serverId)?.keepsProfileOnBrowserChange,
      });
      if (!plan) return;
      setPending({
        title: `Match profile: ${review.thread.title}`,
        plans: [plan],
        skippedSelfManaged: 0,
        bulk: false,
        lines: plan.changes.map((change) => describeChange(change, name)),
      });
    },
    [abilitiesOf, name],
  );
  const toggle = useCallback(
    (review: ThreadReview, kind: FixKind, value: boolean) => {
      const plan = planFix(review, kind, { browserAccess: value });
      if (plan) void run([plan]);
    },
    [run],
  );
  const confirm = useCallback(() => {
    if (!pending) return;
    const { plans } = pending;
    setPending(null);
    void run(plans);
  }, [pending, run]);
  const cancel = useCallback(() => setPending(null), []);
  const clearNode = useCallback(() => setMissingNodeId(null), []);

  const counts = useMemo(() => {
    const options = { includeSelfManaged, canSetBrowserAccess: false };
    return {
      grant: planBulk(changeable, "grant-missing", options).plans.length,
      match: planBulk(changeable, "match-profile", options).plans.length,
      share: planBulk(changeable, "share", options).plans.length,
    };
  }, [changeable, includeSelfManaged]);
  const filterOptions = useMemo(
    () => [
      { value: FILTERS[0].value, label: `${FILTERS[0].label} (${attentionCount})` },
      { value: FILTERS[1].value, label: `${FILTERS[1].label} (${everyReview.length})` },
    ],
    [everyReview.length, attentionCount],
  );
  const notices = [
    ...new Set(hostReviews.flatMap((host) => abilityNotice(host.abilities, ownerLocked) ?? [])),
  ];
  const waitsForBrowser = hostReviews.some((host) => !host.abilities.keepsProfileOnBrowserChange);
  const failed = Object.values(outcomes).filter((outcome) => !outcome.ok).length;
  const succeeded = Object.values(outcomes).length - failed;

  return (
    <AdaptiveModalSheet
      compactFullScreen
      visible={visible}
      onClose={onClose}
      header={HEADER}
      desktopMaxWidth={860}
      testID="thread-capabilities-review"
    >
      {serverIds.map((serverId) => (
        <HostReviewCollector key={serverId} serverId={serverId} onChange={collect} />
      ))}
      <View style={styles.body}>
        <View style={styles.toolbar}>
          <SegmentedControl
            options={filterOptions}
            value={filter}
            onValueChange={setFilter}
            size="sm"
            accessibilityLabel="Which threads to show"
            testID="thread-capabilities-filter"
          />
          {ownerLocked ? <OwnerLockBadge reserveErrorSpace={false} /> : null}
        </View>
        {lacking.length > 0 ? (
          <View style={styles.chips}>
            <Text style={styles.muted}>Show threads missing</Text>
            {lacking.map(([nodeId, count]) => (
              <NodeFilterChip
                key={nodeId}
                label={`${name(nodeId)} (${count})`}
                selected={missingNodeId === nodeId}
                nodeId={nodeId}
                onSelect={setMissingNodeId}
              />
            ))}
            {missingNodeId ? (
              <Button variant="ghost" size="sm" onPress={clearNode}>
                Clear
              </Button>
            ) : null}
          </View>
        ) : null}
        {notices.map((notice) => (
          <Text key={notice} style={styles.notice}>
            {notice}
          </Text>
        ))}
        {pending ? (
          <View style={styles.panel} testID="thread-capabilities-confirm">
            <Text style={styles.rowTitle}>{pending.title}</Text>
            <Text style={styles.muted}>{confirmText(pending)}</Text>
            {pending.lines.map((line) => (
              <Text key={line} style={styles.difference}>
                {line}
              </Text>
            ))}
            {pending.skippedSelfManaged > 0 ? (
              <Text style={styles.muted}>
                Left out: {pending.skippedSelfManaged} that manage their own nodes.
              </Text>
            ) : null}
            <View style={styles.controls}>
              <View style={styles.grow} />
              <Button variant="ghost" size="sm" onPress={cancel}>
                Cancel
              </Button>
              <Button
                variant="default"
                size="sm"
                disabled={pending.plans.length === 0}
                onPress={confirm}
                testID="thread-capabilities-confirm-apply"
              >
                Apply
              </Button>
            </View>
          </View>
        ) : (
          <View style={styles.panel}>
            <View style={styles.controls}>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || !counts.grant}
                onPress={grantAll}
              >
                {`${BULK_TITLES["grant-missing"]} (${counts.grant})`}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || !counts.match}
                onPress={matchAll}
              >
                {`${BULK_TITLES["match-profile"]} (${counts.match})`}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || !counts.share}
                onPress={shareAll}
              >
                {`${BULK_TITLES.share} (${counts.share})`}
              </Button>
            </View>
            <View style={styles.control}>
              <Switch
                value={includeSelfManaged}
                onValueChange={setIncludeSelfManaged}
                accessibilityLabel="Include threads that manage their own nodes"
              />
              <Text style={styles.controlLabel}>Include threads that manage their own nodes</Text>
            </View>
            {progress ? <Text style={styles.muted}>{progress}</Text> : null}
            {!progress && succeeded + failed > 0 ? (
              <Text style={failed ? styles.failure : styles.success} accessibilityRole="alert">
                {`${succeeded} updated, ${failed} not changed. Each thread below shows its result.`}
              </Text>
            ) : null}
          </View>
        )}
        {sections.length === 0 ? (
          <Text style={styles.empty}>
            {hostReviews.some((host) => !host.ready)
              ? "Reading threads, profiles and nodes."
              : "Every open thread matches its profile and has its nodes."}
          </Text>
        ) : null}
        {sections.map((section) => (
          <View key={section.key} style={styles.section}>
            <Text style={styles.sectionTitle}>{section.title}</Text>
            {section.reviews.map((review) => (
              <ThreadRow
                key={review.thread.id}
                review={review}
                abilities={section.host.abilities}
                canChange={canChangeOn(review.thread.serverId)}
                busy={busy}
                outcome={outcomes[review.thread.id]}
                name={name}
                onMatch={askMatch}
                onToggle={toggle}
              />
            ))}
          </View>
        ))}
        <Text style={styles.muted}>
          Node changes apply right away and reach workers of a thread that shares its nodes. Browser
          access applies from the thread&apos;s next turn.
          {waitsForBrowser
            ? " Changing browser access here needs the next Host update; until then use the thread's own profile menu."
            : ""}
        </Text>
      </View>
    </AdaptiveModalSheet>
  );
}

const WATCH_REFRESH_MS = 60_000;

/**
 * Counts open threads that lack a node they should have, while the review is closed. It reads
 * each connected Host again every minute, so a node brought online is noticed without a reload.
 */
function MissingNodesWatcher(props: { onCount: (count: number) => void }) {
  const { onCount } = props;
  const connected = useSessionStore((state) => Object.keys(state.sessions).join("|"));
  const [tick, setTick] = useState(0);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const owner = useOwnerAccess();
  const ownerOpen = owner.status === "unlocked" || owner.status === "none";
  const toast = useOptionalToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const [follow] = useState(() =>
    createProfileFollower({
      apply: applyFixPlan,
      catchUp: followNodeAccessOnHost,
      report: ({ granted, failed }) => {
        if (granted > 0) {
          toastRef.current?.show(
            `Updated the nodes of ${granted} ${granted === 1 ? "thread" : "threads"} to follow their profile.`,
          );
        }
        if (failed > 0) {
          toastRef.current?.error(
            `${failed} ${failed === 1 ? "thread" : "threads"} could not follow their profile's nodes. Open Review thread capabilities for details.`,
          );
        }
      },
    }),
  );
  useEffect(() => {
    const timer = setInterval(() => setTick((value) => value + 1), WATCH_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);
  const collect = useCallback(
    (review: HostReview) => {
      // A Host still loading its nodes would read as nothing missing; keep the last full reading.
      if (!review.ready) return;
      follow(
        review,
        ownerOpen && review.abilities.supportsNodeChanges && review.abilities.mayChangeNodes,
      );
      const lacking = review.reviews.filter(
        (entry) => entry.missingNodeIds.length + entry.blockedNodeIds.length > 0,
      ).length;
      setCounts((current) =>
        current[review.serverId] === lacking ? current : { ...current, [review.serverId]: lacking },
      );
    },
    [follow, ownerOpen],
  );
  const serverIds = useMemo(() => connected.split("|").filter(Boolean), [connected]);
  const total = serverIds.reduce((sum, id) => sum + (counts[id] ?? 0), 0);
  useEffect(() => onCount(total), [onCount, total]);
  return (
    <>
      {serverIds.map((serverId) => (
        <HostReviewCollector key={`${serverId}:${tick}`} serverId={serverId} onChange={collect} />
      ))}
    </>
  );
}

/**
 * The modal and the action that opens it, for a menu entry. With `watch`, it also counts the
 * open threads missing a node, for a badge beside that entry.
 */
export function useThreadCapabilitiesReview(options?: { watch?: boolean }): {
  open: () => void;
  modal: ReactNode;
  missingCount: number;
} {
  const [visible, setVisible] = useState(false);
  const [missingCount, setMissingCount] = useState(0);
  const open = useCallback(() => setVisible(true), []);
  const close = useCallback(() => setVisible(false), []);
  const watch = options?.watch === true;
  // One stable result, so a menu that holds it is not rebuilt on every render.
  return useMemo(() => {
    // The watcher stays mounted while the review is open, so it never misses a profile change.
    const modal = (
      <>
        {watch ? <MissingNodesWatcher onCount={setMissingCount} /> : null}
        {visible ? <ThreadCapabilitiesReviewModal visible onClose={close} /> : null}
      </>
    );
    return { open, modal, missingCount };
  }, [visible, watch, open, close, missingCount]);
}

function NodeFilterChip(props: {
  label: string;
  nodeId: string;
  selected: boolean;
  onSelect: (nodeId: string) => void;
}) {
  const { nodeId, onSelect } = props;
  const select = useCallback(() => onSelect(nodeId), [onSelect, nodeId]);
  return (
    <Button variant={props.selected ? "default" : "secondary"} size="sm" onPress={select}>
      {props.label}
    </Button>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { padding: theme.spacing[4], gap: theme.spacing[3] },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  panel: {
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
  },
  section: { gap: theme.spacing[2] },
  sectionTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: "600",
  },
  row: {
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
  },
  rowHead: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2], flexWrap: "wrap" },
  rowTitle: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: "600",
  },
  muted: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  notice: { color: theme.colors.statusWarning, fontSize: theme.fontSize.sm },
  difference: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  success: { color: theme.colors.statusSuccess, fontSize: theme.fontSize.sm },
  failure: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
  empty: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    paddingVertical: theme.spacing[6],
    textAlign: "center",
  },
  chips: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.spacing[1] },
  chip: {
    maxWidth: 220,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  chipMissing: { backgroundColor: theme.colors.statusWarningTint },
  chipMissingText: { color: theme.colors.statusWarning },
  chipText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  controls: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  control: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  controlLabel: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  grow: { flex: 1 },
}));
