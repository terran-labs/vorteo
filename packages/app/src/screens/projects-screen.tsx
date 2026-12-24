import { useCallback, useMemo } from "react";
import { Pressable, Text, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { hoverStyle } from "@/styles/hover";
import { ChevronRight } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { ProjectIconView } from "@/components/project-icon-view";
import { SkeletonRows } from "@/components/ui/skeleton-rows";
import { useProjects, type ProjectHostError } from "@/hooks/use-projects";
import { useProjectIcons } from "@/projects/icons";
import { createProjectIconTarget } from "@/projects/icon-target";
import { settingsStyles } from "@/styles/settings";
import { SettingsListSummary, useCloseSettingsDialog } from "@/components/settings/list-summary";
import { openProjectSettings } from "@/navigation/settings-navigation";
import type { ProjectHostEntry, ProjectSummary } from "@/utils/projects";
import { readExecutionInstallation } from "@/execution-installation/policy";
import type { ExecutionInstallation } from "@getpaseo/protocol/execution-installation";
import { toErrorMessage } from "@/utils/error-messages";

interface ProjectsScreenProps {
  serverId?: string;
}

interface HostProject {
  project: ProjectSummary;
  host: ProjectHostEntry;
}

export default function ProjectsScreen({ serverId }: ProjectsScreenProps) {
  const { t } = useTranslation();
  const { projects, hostErrors, isLoading } = useProjects();
  // The loaded project row's own box. Read here, not at module scope, so no style resolves
  // before the saved theme loads.
  const skeletonRowStyle = useMemo(() => [settingsStyles.row, styles.row], []);
  // One row per project. Placements in a shared Projects folder edit the same paseo.json, so
  // the installation-wide list opens the Host placement, else the first.
  const hostProjects = useMemo<HostProject[]>(
    () =>
      projects.flatMap((project) => {
        if (serverId !== undefined) {
          return project.hosts
            .filter((host) => host.serverId === serverId)
            .map((host) => ({ project, host }));
        }
        const host = preferredProjectHost(project, readExecutionInstallation());
        return host ? [{ project, host }] : [];
      }),
    [projects, serverId],
  );
  const scopedErrors = hostErrors.filter(
    (error) => serverId === undefined || error.serverId === serverId,
  );
  const iconTargets = useMemo(
    () =>
      hostProjects.flatMap(({ project, host }) => {
        const target = createProjectIconTarget({
          projectViewKey: project.viewKey,
          placement: { ...host, iconWorkingDir: host.repoRoot },
        });
        return target ? [target] : [];
      }),
    [hostProjects],
  );
  const iconDataByProjectViewKey = useProjectIcons({
    projects: iconTargets,
  });

  if (isLoading && hostProjects.length === 0) {
    return (
      <View testID="projects-list" style={settingsStyles.section}>
        <SkeletonRows
          label={t("settings.projects")}
          count={3}
          style={settingsStyles.card}
          rowStyle={skeletonRowStyle}
          leadingSize={16}
          trailingWidth={16}
          testID="projects-loading"
        />
      </View>
    );
  }

  if (hostProjects.length === 0) {
    return (
      <View style={styles.centered} testID="projects-list">
        {scopedErrors.length > 0 ? <HostErrorsBanner errors={scopedErrors} /> : null}
        <Text style={styles.emptyText}>{t("sidebar.project.empty.title")}</Text>
      </View>
    );
  }

  return (
    // The section margin keeps the next pane, such as Plugins, a section gap below the list.
    <View testID="projects-list" style={settingsStyles.section}>
      {scopedErrors.length > 0 ? <HostErrorsBanner errors={scopedErrors} /> : null}
      <SettingsListSummary
        title={t("settings.projects")}
        count={hostProjects.length}
        noun={PROJECT_NOUN}
        preview={hostProjects.map(({ host }) => host.projectName)}
        actionLabel="Show all"
        testID="projects-list-summary"
      >
        <View style={settingsStyles.card}>
          {hostProjects.map(({ project, host }, index) => (
            <ProjectRow
              key={`${host.serverId}:${host.projectId}`}
              project={project}
              host={host}
              isFirst={index === 0}
              iconDataUri={iconDataByProjectViewKey.get(project.viewKey) ?? null}
            />
          ))}
        </View>
      </SettingsListSummary>
    </View>
  );
}

const PROJECT_NOUN = { one: "project", other: "projects" };

function preferredProjectHost(
  project: ProjectSummary,
  installation: ExecutionInstallation | null,
): ProjectHostEntry | undefined {
  const hostServerId = installation?.environments.find(
    (environment) => environment.kind === "host",
  )?.serverId;
  return project.hosts.find((host) => host.serverId === hostServerId) ?? project.hosts[0];
}

function HostErrorsBanner({ errors }: { errors: ProjectHostError[] }) {
  const { t } = useTranslation();
  return (
    <View style={styles.errorsBanner} testID="projects-host-errors">
      {errors.map((error) => (
        <Text key={error.serverId} style={styles.errorsBannerText}>
          {t("settings.projectList.hostLoadFailed", {
            hostName: error.serverName,
            message: toErrorMessage(error.message),
          })}
        </Text>
      ))}
    </View>
  );
}

interface ProjectRowProps {
  project: ProjectSummary;
  host: ProjectHostEntry;
  isFirst: boolean;
  iconDataUri: string | null;
}

function ProjectRow({ project, host, isFirst, iconDataUri }: ProjectRowProps) {
  const { t } = useTranslation();
  const { theme } = useUnistyles();
  const { viewKey } = project;
  const { projectName } = host;
  const closeDialog = useCloseSettingsDialog();
  const handleNavigate = useCallback(() => {
    closeDialog();
    openProjectSettings(host.serverId, host.projectId);
  }, [closeDialog, host.projectId, host.serverId]);

  const rowStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      settingsStyles.row,
      !isFirst && settingsStyles.rowBorder,
      styles.row,
      !pressed && styles.rowHovered,
      pressed && styles.rowPressed,
    ],
    [isFirst],
  );

  return (
    <Pressable
      style={rowStyle}
      onPress={handleNavigate}
      accessibilityRole="button"
      accessibilityLabel={t("settings.projectList.editProject", {
        projectName,
      })}
      testID={`project-row-${viewKey}`}
    >
      <View style={styles.rowMain}>
        <View style={styles.leading}>
          <ProjectRowIcon
            iconDataUri={iconDataUri}
            projectName={projectName}
            projectViewKey={viewKey}
          />
        </View>
        <Text style={settingsStyles.rowTitle} numberOfLines={1}>
          {projectName}
        </Text>
      </View>
      <ChevronRight size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

function ProjectRowIcon({
  iconDataUri,
  projectName,
  projectViewKey,
}: {
  iconDataUri: string | null;
  projectName: string;
  projectViewKey: string;
}) {
  const initial = projectName.trim().charAt(0).toUpperCase() || "?";
  return (
    <ProjectIconView
      iconDataUri={iconDataUri}
      initial={initial}
      projectViewKey={projectViewKey}
      size={16}
      textStyle={styles.iconFallbackText}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  centered: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[6],
  },
  emptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  errorsBanner: {
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.appearance ? theme.colors.surface2 : "transparent",
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing[3],
    marginBottom: theme.spacing[3],
    gap: theme.spacing[1],
  },
  errorsBannerText: {
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
  },
  row: {
    gap: theme.spacing[3],
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  rowHovered: hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  rowPressed: {
    backgroundColor: theme.colors.surface3,
  },
  leading: {
    width: 16,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  iconFallbackText: {
    fontSize: theme.fontSize.sm,
  },
}));
