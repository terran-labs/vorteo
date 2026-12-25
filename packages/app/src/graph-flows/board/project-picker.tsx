import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { ChevronDown } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuHint,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useProjectFactory } from "@/components/sidebar/factory-instructions";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { useProjectNames } from "@/screens/factory/project-names";
import { hoverStyle } from "@/styles/hover";
import { useFactoryList, type BoardProject, type ListedFactory } from "./board-project";
import { SAMPLE_PROJECT } from "./routes";

const ThemedChevronDown = withUnistyles(ChevronDown);

/** Chooses whose tasks the Factory flow shows: one of this Host's Factories, or the sample. */
export function ProjectPicker({ serverId, project }: { serverId: string; project: BoardProject }) {
  const { t } = useTranslation();
  const { chosen, choose } = project;
  const [open, setOpen] = useState(false);
  // The list is read when someone looks at it, so a board that shows the sample asks for nothing.
  const { projects, loading, failed } = useFactoryList(serverId, open);
  const projectId = chosen?.kind === "project" ? chosen.projectId : null;
  // What the board has read about the project it shows; this asks for nothing itself.
  const shown = useProjectFactory(serverId, projectId ?? "", false).data;
  const names = useProjectNames();
  const nameOf = (id: string, repository: string | null | undefined) =>
    names(serverId, id) ?? repository ?? id;
  const sample = t("projectFactory.scope.sample");
  const title = projectId ? nameOf(projectId, shown?.repository) : sample;
  const chooseSample = useCallback(() => choose(SAMPLE_PROJECT), [choose]);
  if (!chosen) return null;
  return (
    <View style={styles.row}>
      <Text style={styles.label}>{t("flowBoard.tasksFrom")}</Text>
      <DropdownMenu open={open} onOpenChange={setOpen}>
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
              key={entry.projectId}
              entry={entry}
              name={nameOf(entry.projectId, entry.repository)}
              selected={entry.projectId === projectId}
              choose={choose}
            />
          ))}
          {loading ? <DropdownMenuHint>{t("projectFactory.loading")}</DropdownMenuHint> : null}
          {failed ? (
            <DropdownMenuHint>{t("projectFactory.states.unavailable")}</DropdownMenuHint>
          ) : null}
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
  name,
  selected,
  choose,
}: {
  entry: ListedFactory;
  name: string;
  selected: boolean;
  choose: (project: string) => void;
}) {
  const { t } = useTranslation();
  const select = useCallback(() => choose(entry.projectId), [choose, entry.projectId]);
  const state = entry.state === "on" ? null : t(`projectFactory.scope.states.${entry.state}`);
  return (
    <DropdownMenuItem selected={selected} onSelect={select}>
      {state ? `${name} · ${state}` : name}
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
