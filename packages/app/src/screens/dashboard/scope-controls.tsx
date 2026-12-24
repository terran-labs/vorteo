import { useMemo } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SelectField, type SelectFieldOption } from "@/components/ui/select-field";
import type { SessionState } from "@/stores/session-store";
import { isDashboardThreadActive, isDashboardWorkspaceActive } from "./scope";

export type ScopeDirectoryView = Pick<
  SessionState,
  "workspaces" | "agents" | "hasHydratedWorkspaces" | "hasHydratedAgents"
>;

interface ScopeControlsProps {
  directory?: ScopeDirectoryView;
  online: boolean;
  ready: boolean;
  workspaceId: string | null;
  threadId: string | null;
  chooseWorkspace: (id: string | null) => void;
  chooseThread: (id: string | null) => void;
}

function selectedDisplay(options: SelectFieldOption<string | null>[], selection: string | null) {
  return options.find(({ value }) => value === selection) ?? null;
}

export function DashboardScopeControls({
  directory,
  online,
  ready,
  workspaceId,
  threadId,
  chooseWorkspace,
  chooseThread,
}: ScopeControlsProps) {
  const workspaces = directory?.workspaces;
  const agents = directory?.agents;
  const workspaceOptions = useMemo<SelectFieldOption<string | null>[]>(
    () => [
      { id: "all", value: null, label: "All top-level threads" },
      ...Array.from(workspaces?.values() ?? [])
        .filter(isDashboardWorkspaceActive)
        .map((workspace) => ({
          id: "workspace:" + workspace.id,
          value: workspace.id,
          label: workspace.title || workspace.name,
          description: workspace.projectDisplayName,
        }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    ],
    [workspaces],
  );
  const threadOptions = useMemo<SelectFieldOption<string | null>[]>(
    () => [
      { id: "all", value: null, label: "All threads" },
      ...Array.from(agents?.values() ?? [])
        .filter((agent) => isDashboardThreadActive(agent, workspaceId, directory))
        .map((agent) => ({
          id: "thread:" + agent.id,
          value: agent.id,
          label: agent.title || "Untitled thread",
          description:
            (agent.workspaceId && workspaces?.get(agent.workspaceId)?.name) || agent.provider,
        }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    ],
    [agents, workspaceId, workspaces, directory],
  );
  return (
    <View style={styles.fields}>
      <SelectField
        label="Top-level thread"
        value={workspaceId}
        selectedDisplay={selectedDisplay(workspaceOptions, workspaceId)}
        options={workspaceOptions}
        onChange={chooseWorkspace}
        placeholder="Choose a top-level thread"
        emptyText="No top-level threads"
        loading={online && !ready}
        disabled={!online || !ready}
        searchable
      />
      <SelectField
        label="Thread"
        value={threadId}
        selectedDisplay={selectedDisplay(threadOptions, threadId)}
        options={threadOptions}
        onChange={chooseThread}
        placeholder="Choose a top-level thread"
        emptyText="No top-level threads"
        loading={online && !ready}
        disabled={!online || !ready}
        searchable
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  fields: { gap: theme.spacing[3] },
}));
