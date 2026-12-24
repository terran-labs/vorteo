import { useCallback } from "react";
import { Text, View } from "react-native";
import { ChevronDown } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import type { FactoryScopeEntry } from "@/screens/factory/all-factories-model";
import { useProjectNames } from "@/screens/factory/project-names";
import { hoverStyle } from "@/styles/hover";
import type { BoardProject } from "./board-project";
import { SAMPLE_PROJECT } from "./routes";

const ThemedChevronDown = withUnistyles(ChevronDown);

/** Chooses whose tasks the Factory flow shows: one of this Host's Factories, or the sample. */
export function ProjectPicker({ serverId, project }: { serverId: string; project: BoardProject }) {
  const { t } = useTranslation();
  const { chosen, projects, choose } = project;
  const projectId = chosen?.kind === "project" ? chosen.projectId : null;
  const named = useProjectNames()(serverId, projectId ?? "");
  const listed = projects.find((entry) => entry.projectId === projectId)?.name;
  const sample = t("projectFactory.scope.sample");
  const title = projectId ? (named ?? listed ?? projectId) : sample;
  const chooseSample = useCallback(() => choose(SAMPLE_PROJECT), [choose]);
  if (!chosen) return null;
  return (
    <View style={styles.row}>
      <Text style={styles.label}>{t("flowBoard.tasksFrom")}</Text>
      <DropdownMenu>
        <DropdownMenuTrigger
          style={styles.trigger}
          accessibilityRole="button"
          accessibilityLabel={`${t("flowBoard.tasksFrom")} ${title}`}
          testID="flow-board-project"
        >
          <Text style={styles.name} numberOfLines={1}>
            {title}
          </Text>
          <ThemedChevronDown size={14} uniProps={mutedIconColorMapping} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {projects.map((entry) => (
            <ProjectOption
              key={entry.key}
              entry={entry}
              selected={entry.projectId === projectId}
              choose={choose}
            />
          ))}
          {projects.length ? <DropdownMenuSeparator /> : null}
          <DropdownMenuItem selected={chosen.kind === "sample"} onSelect={chooseSample}>
            {sample}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

function ProjectOption({
  entry,
  selected,
  choose,
}: {
  entry: FactoryScopeEntry;
  selected: boolean;
  choose: (project: string) => void;
}) {
  const { t } = useTranslation();
  const select = useCallback(() => choose(entry.projectId), [choose, entry.projectId]);
  const state = entry.status === "on" ? null : t(`projectFactory.scope.states.${entry.status}`);
  return (
    <DropdownMenuItem selected={selected} onSelect={select}>
      {state ? `${entry.name} · ${state}` : entry.name}
    </DropdownMenuItem>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2], flexShrink: 1 },
  label: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  trigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minHeight: 44,
    flexShrink: 1,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    ...hoverStyle({ backgroundColor: theme.colors.interactionHighlight }),
  },
  name: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
}));
