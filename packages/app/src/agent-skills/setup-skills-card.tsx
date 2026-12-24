import { useCallback, useMemo, useState, type ReactElement } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { router } from "expo-router";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  RefreshCw,
} from "lucide-react-native";
import { useShallow } from "zustand/shallow";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import { CardDisclosure } from "@/agent-stream/card-disclosure";
import { TaskCard, TaskCardHeader } from "@/agent-stream/task-card";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { useCardDisclosure } from "@/agent-stream/use-card-disclosure";
import { CountBadge } from "@/components/ui/count-badge";
import { FadingSingleLineText } from "@/components/ui/fading-single-line-text";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useFetchQuery } from "@/data/query";
import { useProfileLibrary } from "@/execution-installation/profile-library";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import { buildSettingsSectionRoute } from "@/utils/host-routes";
import {
  buildThreadSetupSummary,
  classifyThreadSkills,
  findThreadProfile,
  type ThreadSetupSummary,
  type ThreadSkillClassification,
  type ThreadSkillGroup,
  type ThreadSkippedSkill,
} from "./setup-card-model";

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedRefreshCw = withUnistyles(RefreshCw);
const ThemedAlertTriangle = withUnistyles(AlertTriangle);

const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const warnIcon = (theme: Theme) => ({ color: theme.colors.statusWarning });

const HEADING_ICON = <TaskCardIcon kind="setupSkills" />;
const foldClosedIcon = <ThemedChevronRight size={13} uniProps={mutedIcon} />;
const foldOpenIcon = <ThemedChevronDown size={13} uniProps={mutedIcon} />;
const settingsGlyph = <ThemedExternalLink size={12} uniProps={mutedIcon} />;
const refreshGlyph = <ThemedRefreshCw size={12} uniProps={mutedIcon} />;
const issueGlyph = <ThemedAlertTriangle size={12} uniProps={warnIcon} />;

const STATE_EXPANDED = { expanded: true } as const;
const STATE_COLLAPSED = { expanded: false } as const;

/**
 * Dedicated collapsible Setup right-rail card below Context (desktop right rail and
 * phone thread cards sheet). Shows the active profile, recipe, access, rule freshness, and
 * active/skipped skills grouped cleanly by source (Project, Personal, Vorteo, Plugin).
 */
export function SetupSkillsCard({
  serverId,
  agentId,
}: {
  serverId: string;
  agentId: string;
}): ReactElement | null {
  const agent = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      const found = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      if (!found) return null;
      const modeLabel =
        found.availableModes.find((mode) => mode.id === found.currentModeId)?.label ??
        found.currentModeId;
      return {
        provider: found.provider,
        model: found.model,
        thinkingOptionId: found.thinkingOptionId,
        modeLabel,
        cwd: found.cwd,
        profile: found.profile,
        attachedNodeIds: found.attachedNodeIds,
        hostExcluded: found.hostExcluded,
      };
    }),
  );

  if (!agent) return null;

  return (
    <SetupSkillsCardContent
      serverId={serverId}
      provider={agent.provider}
      model={agent.model}
      thinkingOptionId={agent.thinkingOptionId}
      modeLabel={agent.modeLabel}
      cwd={agent.cwd}
      agentProfile={agent.profile}
      attachedNodeIds={agent.attachedNodeIds}
      hostExcluded={agent.hostExcluded}
    />
  );
}

function SetupSkillsCardContent({
  serverId,
  provider,
  model,
  thinkingOptionId,
  modeLabel,
  cwd,
  agentProfile,
  attachedNodeIds,
  hostExcluded,
}: {
  serverId: string;
  provider: string;
  model: string | null;
  thinkingOptionId: string | null | undefined;
  modeLabel: string | null | undefined;
  cwd: string;
  agentProfile: { id: string; name: string; canonicalId?: string } | undefined;
  attachedNodeIds: readonly string[] | undefined;
  hostExcluded: boolean | undefined;
}): ReactElement {
  const [expanded, setExpanded] = useCardDisclosure("setupSkills");
  const toggle = useCallback(() => setExpanded((value) => !value), [setExpanded]);

  const { library } = useProfileLibrary();
  const { config } = useDaemonConfig(serverId);
  const client = useHostRuntimeClient(serverId);
  const supported = useHostFeature(serverId, "skillLibrary");
  const canReadInventory = supported && client !== null;

  const providersMap = config?.providers ?? {};
  const providerType = resolveProviderType(provider, providersMap);
  const rawProviderLabel = providersMap[provider]?.label;
  const providerLabel =
    typeof rawProviderLabel === "string" && rawProviderLabel.trim()
      ? rawProviderLabel.trim()
      : providerType;
  const savedProfile = useMemo(
    () => findThreadProfile(library, agentProfile),
    [library, agentProfile],
  );

  const summary = useMemo(
    () =>
      buildThreadSetupSummary({
        agentProfile,
        savedProfile,
        providerLabel,
        modelLabel: model,
        thinkingLabel: thinkingOptionId,
        modeLabel,
        attachedNodeIds,
        hostExcluded,
      }),
    [
      agentProfile,
      savedProfile,
      providerLabel,
      model,
      thinkingOptionId,
      modeLabel,
      attachedNodeIds,
      hostExcluded,
    ],
  );

  // Lazy-read skill inventory only while expanded, matching ContextCard.
  const inventoryQuery = useFetchQuery({
    dataShape: "value",
    queryKey: ["skill-library", serverId, cwd],
    staleTimeMs: 30_000,
    enabled: expanded && canReadInventory,
    retry: false,
    queryFn: async () => {
      if (!client) throw new Error("Environment disconnected");
      return client.readSkillLibrary({ kind: "inventory", cwd });
    },
  });

  const skills = useMemo<ThreadSkillClassification | null>(() => {
    if (!canReadInventory || inventoryQuery.data?.kind !== "inventory") return null;
    return classifyThreadSkills({
      skills: inventoryQuery.data.inventory.skills,
      providerType,
      policy: savedProfile?.skillPolicy,
    });
  }, [canReadInventory, inventoryQuery.data, providerType, savedProfile?.skillPolicy]);

  const refetchInventory = inventoryQuery.refetch;
  const handleRefresh = useCallback(() => {
    void refetchInventory();
  }, [refetchInventory]);

  const handleOpenSettings = useCallback(() => {
    router.push(buildSettingsSectionRoute(summary.hasProfile ? "profiles" : "skills"));
  }, [summary.hasProfile]);

  // Collapsed, the card shows only its title. Open, the chip counts the skills once they load.
  const skillCount = expanded && skills ? skills.active.length : null;
  const badge = useMemo(
    () =>
      skillCount === null ? null : (
        <CountBadge
          label={`${skillCount}`}
          accessibilityLabel={`${skillCount} skills`}
          testID="agent-setup-skills-badge"
        />
      ),
    [skillCount],
  );

  return (
    <TaskCard testID="agent-setup-skills-card" bodyVisible={expanded}>
      <TaskCardHeader>
        <CardDisclosure
          icon={HEADING_ICON}
          title="Setup"
          expanded={expanded}
          onPress={toggle}
          count={badge}
          testID="agent-setup-skills-toggle"
        />
      </TaskCardHeader>
      {expanded ? (
        <View style={styles.body} testID="agent-setup-skills-body">
          <GroupedBySourceBody
            summary={summary}
            skills={skills}
            loading={inventoryQuery.isFetching}
            unavailable={!canReadInventory}
            error={inventoryQuery.error}
            onRefresh={canReadInventory && !inventoryQuery.isFetching ? handleRefresh : undefined}
            onOpenSettings={handleOpenSettings}
          />
        </View>
      ) : null}
    </TaskCard>
  );
}

function CardFooter({
  hasProfile,
  onRefresh,
  onOpenSettings,
}: {
  hasProfile: boolean;
  onRefresh?: () => void;
  onOpenSettings: () => void;
}): ReactElement {
  return (
    <View style={styles.footerRow}>
      <PressHighlight
        onPress={onOpenSettings}
        accessibilityRole="button"
        accessibilityLabel={hasProfile ? "Open Profiles in Settings" : "Open Skills in Settings"}
        testID="setup-skills-open-settings"
        style={styles.footerAction}
      >
        <Text style={styles.footerActionText}>{hasProfile ? "Profiles" : "Skills"}</Text>
        {settingsGlyph}
      </PressHighlight>
      {onRefresh ? (
        <PressHighlight
          onPress={onRefresh}
          accessibilityRole="button"
          accessibilityLabel="Refresh skills inventory"
          testID="setup-skills-refresh"
          style={styles.iconAction}
        >
          {refreshGlyph}
        </PressHighlight>
      ) : null}
    </View>
  );
}

function SkippedSkillRow({ item }: { item: ThreadSkippedSkill }): ReactElement {
  return (
    <View style={styles.skippedRow} testID={`setup-skipped-skill:${item.identity}`}>
      <View style={styles.skillTitleLine}>
        {item.isIssue ? issueGlyph : null}
        <View style={styles.shrink}>
          <FadingSingleLineText style={styles.skillNameMuted}>{item.name}</FadingSingleLineText>
        </View>
        <Text style={styles.ownerTag}>{item.ownerLabel}</Text>
      </View>
      <FadingSingleLineText style={item.isIssue ? styles.issueReason : styles.mutedCaption}>
        {item.reason}
      </FadingSingleLineText>
    </View>
  );
}

function SkippedDisclosure({
  skipped,
}: {
  skipped: readonly ThreadSkippedSkill[];
}): ReactElement | null {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((cur) => !cur), []);
  if (skipped.length === 0) return null;
  const issueCount = skipped.filter((item) => item.isIssue).length;
  const issueLabel = `${issueCount} ${issueCount === 1 ? "issue" : "issues"}`;
  return (
    <View style={styles.sectionSpaced}>
      <PressHighlight
        onPress={toggle}
        accessibilityRole="button"
        accessibilityState={open ? STATE_EXPANDED : STATE_COLLAPSED}
        testID="setup-skills-skipped-toggle"
        style={styles.foldRow}
      >
        {open ? foldOpenIcon : foldClosedIcon}
        <Text style={styles.sectionLabel}>Skipped skills</Text>
        <CountBadge
          label={`${skipped.length}`}
          accessibilityLabel={`${skipped.length} skipped skills`}
          testID="setup-skills-skipped-count"
        />
        {issueCount > 0 ? <Text style={styles.issueReason}>{issueLabel}</Text> : null}
      </PressHighlight>
      {open ? (
        <View style={styles.skippedList}>
          {skipped.map((item) => (
            <SkippedSkillRow key={item.identity} item={item} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function SourceSkillGroup({
  group,
  first,
}: {
  group: ThreadSkillGroup;
  first: boolean;
}): ReactElement {
  const heading = `${group.label} skills`;
  return (
    <View
      style={first ? styles.sectionBlock : styles.sectionSpaced}
      testID={`setup-skill-group:${group.owner}`}
    >
      <View style={styles.sectionHeading}>
        <Text style={styles.sectionLabel} accessibilityRole="header">
          {heading}
        </Text>
        <CountBadge
          label={`${group.skills.length}`}
          accessibilityLabel={`${group.skills.length} ${heading.toLowerCase()}`}
          testID={`setup-skill-group-count:${group.owner}`}
        />
      </View>
      {group.skills.map((skill) => (
        <View
          key={skill.identity}
          style={styles.groupedSkillRow}
          testID={`setup-skill:${skill.identity}`}
        >
          <FadingSingleLineText style={styles.skillName}>{skill.name}</FadingSingleLineText>
          {skill.description ? (
            <FadingSingleLineText style={styles.mutedCaption}>
              {skill.description}
            </FadingSingleLineText>
          ) : null}
        </View>
      ))}
    </View>
  );
}

function GroupedBySourceBody({
  summary,
  skills,
  loading,
  unavailable,
  error,
  onRefresh,
  onOpenSettings,
}: {
  summary: ThreadSetupSummary;
  skills: ThreadSkillClassification | null;
  loading: boolean;
  unavailable: boolean;
  error: Error | null;
  onRefresh?: () => void;
  onOpenSettings: () => void;
}): ReactElement {
  return (
    <>
      <View style={styles.summaryHeaderBox}>
        <FadingSingleLineText style={styles.kvValue}>
          {`${summary.profileLabel} · ${summary.recipeLine}`}
        </FadingSingleLineText>
        <FadingSingleLineText style={styles.mutedCaption}>
          {`${summary.accessLine} · ${summary.rulesLine}`}
        </FadingSingleLineText>
      </View>

      {loading ? <Text style={styles.mutedCaption}>Reading skills…</Text> : null}
      {unavailable ? <Text style={styles.mutedCaption}>Skills inventory unavailable.</Text> : null}
      {error ? <Text style={styles.issueReason}>Could not load skills.</Text> : null}
      {!loading && !error && skills && skills.groupedActive.length === 0 ? (
        <Text style={styles.mutedCaption}>No matching skills in the inventory.</Text>
      ) : null}
      {skills?.groupedActive.map((group, index) => (
        <SourceSkillGroup key={group.owner} group={group} first={index === 0} />
      ))}

      {skills ? <SkippedDisclosure skipped={skills.skipped} /> : null}
      <CardFooter
        hasProfile={summary.hasProfile}
        onRefresh={onRefresh}
        onOpenSettings={onOpenSettings}
      />
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: {
    gap: theme.spacing[2],
  },
  kvValue: {
    color: theme.colors.foreground,
    fontSize: 11.5,
    fontWeight: "500",
  },
  summaryHeaderBox: {
    gap: 2,
    paddingBottom: 2,
  },
  // Subsections are separated by space above each heading, never by a rule.
  sectionBlock: {
    gap: 4,
  },
  sectionSpaced: {
    gap: 4,
    marginTop: theme.spacing[3],
  },
  sectionHeading: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  sectionLabel: {
    color: theme.colors.foreground,
    fontSize: 12,
    fontWeight: "600",
  },
  groupedSkillRow: {
    gap: 1,
    paddingVertical: 2,
  },
  skillTitleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  skillName: {
    color: theme.colors.foreground,
    fontSize: 11.5,
    fontWeight: "500",
  },
  skillNameMuted: {
    color: theme.colors.foregroundMuted,
    fontSize: 11.5,
    fontWeight: "500",
  },
  ownerTag: {
    color: theme.colors.foregroundMuted,
    fontSize: 10.5,
    flexShrink: 0,
  },
  mutedCaption: {
    color: theme.colors.foregroundMuted,
    fontSize: 11,
  },
  issueReason: {
    color: theme.colors.statusWarning,
    fontSize: 11,
  },
  foldRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 2,
  },
  skippedList: {
    gap: 4,
    paddingLeft: theme.spacing[3],
  },
  skippedRow: {
    gap: 1,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: theme.spacing[3],
  },
  footerAction: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 2,
  },
  footerActionText: {
    color: theme.colors.foregroundMuted,
    fontSize: 11.5,
    fontWeight: "500",
  },
  iconAction: {
    padding: 4,
    borderRadius: theme.borderRadius.sm,
  },
  shrink: {
    flex: 1,
    minWidth: 0,
  },
}));
