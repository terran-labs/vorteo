import { useCallback } from "react";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import type { ProjectMigrationPlan, ProjectOutcome } from "@/folders-view/model/project-migration";
import { confirmDialog } from "@/utils/confirm-dialog";
import { shortenPath } from "@/utils/shorten-path";
import { useMoveProjects } from "./use-move-projects";
import {
  MOVE_PROJECTS_ACTION,
  MOVE_PROJECTS_ARCHIVED,
  MOVE_PROJECTS_BRING_BACK,
  MOVE_PROJECTS_DONE,
  MOVE_PROJECTS_KEPT,
  MOVE_PROJECTS_LABEL,
  MOVE_PROJECTS_MAKE,
  MOVE_PROJECTS_OTHER,
  MOVE_PROJECTS_READING,
  MOVE_PROJECTS_REMOVED,
  MOVE_PROJECTS_TITLE,
  MOVE_PROJECTS_WAITING,
} from "./words";

function foldersWith(plan: ProjectMigrationPlan, outcome: ProjectOutcome): string[] {
  const names = new Map<string | null, string>();
  for (const entry of plan.outcomes)
    if (entry.outcome === outcome) names.set(entry.folderId, entry.project.name);
  return [...names.values()].sort((left, right) => left.localeCompare(right));
}

/** What the move would do, by folder name, so the owner sees it before agreeing. */
function describeMove(plan: ProjectMigrationPlan): string {
  const parts = [
    { names: foldersWith(plan, "new-folder"), words: "New folders" },
    { names: foldersWith(plan, "archived-folder"), words: "Archived folders" },
    { names: foldersWith(plan, "reopened-folder"), words: "Archived folders that come back" },
    { names: foldersWith(plan, "add-directory"), words: "Folders that gain a directory" },
  ].flatMap(({ names, words }) =>
    names.length > 0 ? [`${words} (${names.length}): ${names.join(", ")}.`] : [],
  );
  return [...parts, MOVE_PROJECTS_KEPT].join("\n");
}

function confirmMove(plan: ProjectMigrationPlan): Promise<boolean> {
  if (plan.patches.length === 0) return Promise.resolve(false);
  return confirmDialog({
    title: `${MOVE_PROJECTS_LABEL}?`,
    message: describeMove(plan),
    confirmLabel: MOVE_PROJECTS_ACTION,
  });
}

type Entry = ProjectMigrationPlan["outcomes"][number];

function LeftoverProject({
  entry,
  hint,
  host,
  onMake,
}: {
  entry: Entry;
  hint: string;
  host: string;
  onMake: (entry: Entry) => void;
}) {
  const { project, outcome } = entry;
  const make = useCallback(() => onMake(entry), [entry, onMake]);
  return (
    <SettingsAction
      label={project.name}
      hint={hint
        .replace("{path}", () => shortenPath(project.directory))
        .replace("{host}", () => host)}
      actionLabel={outcome === "reopened-folder" ? MOVE_PROJECTS_BRING_BACK : MOVE_PROJECTS_MAKE}
      onPress={make}
    />
  );
}

/** Why a project in use has no folder, or null when it has one or the move gives it one. */
function leftoverHint(outcome: ProjectOutcome, movable: boolean): string | null {
  if (outcome === "folder-removed") return MOVE_PROJECTS_REMOVED;
  if (outcome === "other-directory") return MOVE_PROJECTS_OTHER;
  if (movable) return null;
  if (outcome === "reopened-folder") return MOVE_PROJECTS_ARCHIVED;
  return outcome === "new-folder" ? MOVE_PROJECTS_WAITING : null;
}

/**
 * Moves projects that no folder stands for into folders, when the owner asks, and lists the ones
 * the move leaves alone because the owner removed their folder or gave it another directory. Those
 * rows show also while the move has to wait, so a project in use can always get its folder.
 */
export function MoveProjectsSection() {
  const { plan, live, blocker, problem, moving, move, makeFolder, hostName } =
    useMoveProjects(confirmMove);
  const start = useCallback(() => void move(), [move]);
  const leftovers = live.flatMap((entry) => {
    const hint = leftoverHint(entry.outcome, plan !== null);
    return hint === null ? [] : [{ entry, hint }];
  });
  return (
    <SettingsSection title={MOVE_PROJECTS_TITLE} status={problem}>
      <SettingsCard testID="settings-move-projects">
        {plan !== null && plan.patches.length > 0 ? (
          <SettingsAction
            label={MOVE_PROJECTS_LABEL}
            hint={describeMove(plan)}
            actionLabel={MOVE_PROJECTS_ACTION}
            onPress={start}
            disabled={moving}
          />
        ) : (
          <SettingsRow
            label={MOVE_PROJECTS_LABEL}
            hint={blocker ?? (plan === null ? MOVE_PROJECTS_READING : MOVE_PROJECTS_DONE)}
          />
        )}
        {leftovers.map(({ entry, hint }) => (
          <LeftoverProject
            key={`${entry.project.serverId}:${entry.project.directory}`}
            entry={entry}
            hint={hint}
            host={hostName(entry.project.serverId)}
            onMake={makeFolder}
          />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}
