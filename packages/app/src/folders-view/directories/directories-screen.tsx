import { router } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";

import { ScreenTitle } from "@/components/headers/screen-title";
import { sidebarContainerRowStyles } from "@/components/sidebar/container-row";
import { sidebarIndentStyle } from "@/components/sidebar/indent";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import { useOpenAddProject } from "@/hooks/use-open-add-project";
import {
  useHostRuntimeAgentDirectoryStatus,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { hoverStyle } from "@/styles/hover";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";

import { SkeletonRows } from "@/components/ui/skeleton-rows";
import type { DirectoryNode } from "./by-directory";
import {
  confirmDirectoryAction,
  planDirectoryMerge,
  runDirectoryAction,
  type DirectoryAction,
} from "./directory-actions";
import { hostMovesThreads, mayArchiveEmptyRecord } from "./merge-plan";
import { performDirectoryAction, type DirectoryFeedback } from "./perform-action";
import { useDirectories } from "./use-directories";
import { DIRECTORY_KIND_LABELS, DIRECTORY_WORDS as words, threadCount } from "./words";

interface DirectoryRowsProps {
  nodes: DirectoryNode[];
  depth: number;
  busy: boolean;
  canReadEmptyRecords: boolean;
  canMove: boolean;
  agents: ReadonlyMap<string, Agent> | undefined;
  occupiedRecords: ReadonlySet<string>;
  records: ReadonlyMap<string, WorkspaceDescriptor> | undefined;
  onAction: (action: DirectoryAction) => void;
}

function DirectoryRows({ nodes, depth, ...rowProps }: DirectoryRowsProps) {
  return nodes.map((node) => (
    <View key={node.key}>
      <DirectoryRow node={node} depth={depth} {...rowProps} />
      <DirectoryRows nodes={node.children} depth={depth + 1} {...rowProps} />
    </View>
  ));
}

interface DirectoryRowProps extends Omit<DirectoryRowsProps, "nodes"> {
  node: DirectoryNode;
}

function DirectoryRow({
  node,
  depth,
  busy,
  canReadEmptyRecords,
  canMove,
  agents,
  occupiedRecords,
  records,
  onAction,
}: DirectoryRowProps) {
  const showRecords = node.recordIds.length > 1;
  const plan = useMemo(() => {
    if (!agents || node.kind === "worktree" || node.recordIds.length < 2) return null;
    const directoryAgents: Agent[] = [];
    for (const id of node.threadIds) {
      const agent = agents.get(id);
      if (agent) directoryAgents.push(agent);
    }
    return planDirectoryMerge(node, directoryAgents);
  }, [agents, node]);
  // An older Host cannot move threads, so it is never offered Merge.
  const mergePlan = canMove && plan?.kind === "plan" && plan.moves.length > 0 ? plan : null;
  // Only records with no thread, no running script or setup, and no protected flag.
  const emptyRecords = canReadEmptyRecords
    ? node.recordIds.slice(1).filter((id) =>
        mayArchiveEmptyRecord({
          node,
          record: records?.get(id),
          hasUnarchivedThread: occupiedRecords.has(id),
        }),
      )
    : [];

  const merge = useCallback(() => {
    if (mergePlan) onAction({ kind: "merge", node, plan: mergePlan });
  }, [node, mergePlan, onAction]);
  const openDirectory = useCallback(() => {
    router.push(buildHostWorkspaceRoute(node.serverId, node.recordIds[0]));
  }, [node]);

  return (
    <View>
      <View style={[sidebarContainerRowStyles.row, styles.directoryRow, sidebarIndentStyle(depth)]}>
        <PressHighlight
          accessibilityRole="link"
          onPress={openDirectory}
          style={[sidebarContainerRowStyles.main, styles.directoryLink]}
        >
          <View style={styles.directoryIdentity}>
            <Text numberOfLines={1} style={styles.name}>
              {node.name}
            </Text>
            <Text numberOfLines={1} style={sidebarContainerRowStyles.title}>
              {node.path}
            </Text>
          </View>
          <Text style={styles.metadata}>{DIRECTORY_KIND_LABELS[node.kind]}</Text>
          <Text style={styles.metadata}>{threadCount(node.threadIds.length)}</Text>
        </PressHighlight>
        {showRecords && (
          <View style={styles.recordControls}>
            <Text style={styles.metadata}>
              {node.recordIds.length} {words.records}
            </Text>
            {mergePlan && (
              <Button variant="outline" disabled={busy} onPress={merge}>
                {words.merge}
              </Button>
            )}
          </View>
        )}
      </View>
      {emptyRecords.map((id) => (
        <EmptyRecord
          key={id}
          node={node}
          depth={depth + 1}
          busy={busy}
          record={records?.get(id)}
          onAction={onAction}
        />
      ))}
    </View>
  );
}

interface EmptyRecordProps {
  node: DirectoryNode;
  depth: number;
  busy: boolean;
  record: WorkspaceDescriptor | undefined;
  onAction: (action: DirectoryAction) => void;
}

function EmptyRecord({ node, depth, busy, record, onAction }: EmptyRecordProps) {
  const archive = useCallback(() => {
    if (record) onAction({ kind: "archive", node, recordId: record.id });
  }, [node, record, onAction]);
  if (!record) return null;

  return (
    <View style={[styles.emptyRecord, sidebarIndentStyle(depth)]}>
      <Text numberOfLines={1} style={styles.metadata}>
        {record.name.trim() || record.id} · {words.empty}
      </Text>
      <Button variant="outline" disabled={busy} onPress={archive}>
        {words.archive}
      </Button>
    </View>
  );
}

export function DirectoriesScreen({ serverId }: { serverId: string }) {
  useDirectoryDemand(serverId);
  const { t } = useTranslation();
  const { nodes, agents } = useDirectories(serverId);
  const records = useSessionStore((state) => state.sessions[serverId]?.workspaces);
  const hydrated = useSessionStore((state) => state.sessions[serverId]?.hasHydratedWorkspaces);
  const directoryStatus = useHostRuntimeAgentDirectoryStatus(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const canMove = useSessionStore((state) =>
    hostMovesThreads(state.sessions[serverId]?.serverInfo?.features),
  );
  const openAddProject = useOpenAddProject();
  const openAddDirectory = useCallback(() => openAddProject(serverId), [openAddProject, serverId]);
  const occupiedRecords = useMemo(() => {
    const occupied = new Set<string>();
    for (const agent of agents?.values() ?? []) {
      if (!agent.archivedAt && agent.workspaceId !== undefined) occupied.add(agent.workspaceId);
    }
    return occupied;
  }, [agents]);

  const inFlight = useRef(false);
  const [feedback, setFeedback] = useState<DirectoryFeedback>({ pending: false, message: "" });

  const perform = useCallback(
    async (action: DirectoryAction) => {
      if (inFlight.current) return;
      inFlight.current = true;
      try {
        await performDirectoryAction({
          confirm: () =>
            confirmDirectoryAction(action, (count) =>
              t("workspace.tabs.confirmations.bulk.terminals", { terminals: count }),
            ),
          run: () => runDirectoryAction(action, t("sidebar.threads.untitled")),
          setFeedback,
        });
      } finally {
        inFlight.current = false;
      }
    },
    [t],
  );
  const ready = hydrated === true && directoryStatus === "ready";
  // Only when there are no rows to show, so known directories stay visible while it reconnects.
  let placeholder: string | null = null;
  if (nodes.length === 0) {
    if (!connected) placeholder = words.disconnected;
    else if (!ready) placeholder = words.loading;
    else placeholder = words.noDirectories;
  }
  const submit = useCallback(
    (action: DirectoryAction) => {
      void perform(action);
    },
    [perform],
  );

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <ScreenTitle>{words.title}</ScreenTitle>
        <Button variant="default" onPress={openAddDirectory}>
          {words.addDirectory}
        </Button>
      </View>
      {feedback.message !== "" && (
        <Text accessibilityLiveRegion="polite" style={styles.feedback}>
          {feedback.message}
        </Text>
      )}
      {placeholder === words.loading ? (
        <SkeletonRows
          label={words.loading}
          count={5}
          style={styles.skeletonList}
          rowStyle={styles.directoryLink}
          lineHeights={DIRECTORY_ROW_LINES}
          testID="directories-loading"
        />
      ) : (
        placeholder !== null && <Text style={styles.placeholder}>{placeholder}</Text>
      )}
      <ScrollView style={styles.scroll}>
        <DirectoryRows
          nodes={nodes}
          depth={0}
          busy={feedback.pending}
          canReadEmptyRecords={ready}
          canMove={canMove}
          agents={agents}
          occupiedRecords={occupiedRecords}
          records={records}
          onAction={submit}
        />
      </ScrollView>
    </View>
  );
}

// A directory row: its name over its path and thread count.
const DIRECTORY_ROW_LINES: readonly number[] = [17, 15];

const styles = StyleSheet.create((theme) => ({
  screen: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    padding: theme.spacing[4],
  },
  scroll: {
    flex: 1,
    paddingHorizontal: theme.spacing[3],
  },
  // The scroll area's own inset, so the placeholder rows sit where the directories will.
  skeletonList: {
    paddingHorizontal: theme.spacing[3],
  },
  placeholder: {
    color: theme.colors.foregroundMuted,
    paddingHorizontal: theme.spacing[4],
    paddingBottom: theme.spacing[2],
  },
  feedback: {
    color: theme.colors.foreground,
    paddingHorizontal: theme.spacing[4],
    paddingBottom: theme.spacing[2],
  },
  directoryRow: {
    flexWrap: "wrap",
  },
  directoryLink: {
    minHeight: 44,
    flexBasis: 250,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    ...hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  },
  directoryIdentity: {
    flex: 1,
    minWidth: 0,
  },
  name: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  metadata: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  recordControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  emptyRecord: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
    marginBottom: theme.spacing[2],
  },
}));
