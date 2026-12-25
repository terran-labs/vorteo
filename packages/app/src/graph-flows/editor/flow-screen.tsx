import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { router } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import * as Clipboard from "expo-clipboard";
import { MoreHorizontal, Undo2 } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useAgentProfiles } from "@/agent-profiles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { BackHeader } from "@/components/headers/back-header";
import { PageLayout } from "@/components/page-layout";
import { SettingsCard, SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { ScrollView } from "@/components/ui/scroll-view";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-api-context";
import { FlowPracticeSection } from "../board/practice-section";
import { FlowStatisticsSection } from "../board/statistics-section";
import { FlowWorkSection } from "../board/work-section";
import { itemAt } from "../model/draft";
import type { SavedGraph } from "../model/engine";
import { flowsRoute } from "../routes";
import type { OpenFlow } from "../model/flow-store";
import {
  useFlowKeeper,
  useFlowProblems,
  useFlowsOutOfReach,
  useFlowVersion,
  useOpenFlow,
} from "../use-flows";
import { itemTitle, notReadWords, notStoredWords, problemWords } from "../words";
import { FlowDiagram } from "./diagram";
import {
  FlowChat,
  PaneSwitch,
  ProposalNotice,
  useFlowPane,
  useProposalMarks,
  type FlowProposalMarks,
} from "./flow-chat";
import { FlowStatus, NotStoredNotice } from "./flow-status";
import { FlowSettings, ItemPanel } from "./item-panel";
import { FlowOutline } from "./outline";
import { useFlowEditor, type FlowEditor } from "./use-flow-editor";
import { useSavedVersions } from "./use-newest-version";

const ThemedMore = withUnistyles(MoreHorizontal);

/** One flow: its outline and its fields, ready to change. */
export function FlowScreen({ serverId, flowId }: { serverId: string; flowId: string }) {
  const { t } = useTranslation();
  const { data, error } = useOpenFlow(serverId, flowId);
  const outOfReach = useFlowsOutOfReach(serverId);
  const keeper = useFlowKeeper(serverId);
  const back = useCallback(() => router.navigate(flowsRoute(serverId)), [serverId]);
  const graph = data?.draft?.graph ?? data?.newest;
  if (data && graph) {
    return (
      <FlowPage
        key={`${keeper}:${flowId}`}
        serverId={serverId}
        open={data}
        graph={graph}
        onBack={back}
      />
    );
  }
  let words = t(data ? "graphFlows.missing" : "graphFlows.loading");
  if (outOfReach) words = t("workspace.terminal.hostDisconnected");
  else if (error) words = notReadWords(error, t);
  return (
    <PageLayout title={t("graphFlows.title")} onBack={back} headerTitle>
      <Text style={styles.text}>{words}</Text>
      {data ? (
        <Button variant="secondary" onPress={back} style={styles.start}>
          {t("graphFlows.back")}
        </Button>
      ) : null}
    </PageLayout>
  );
}

function FlowPage({
  serverId,
  open,
  graph: opened,
  onBack,
}: {
  serverId: string;
  open: OpenFlow;
  graph: SavedGraph;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const editor = useFlowEditor(serverId, open, opened);
  const { select } = editor;
  const saved = useSavedVersions(serverId, editor);
  const [viewing, setViewing] = useState<number | null>(null);
  const older = useFlowVersion(serverId, opened.id, viewing).data;
  const readOnly = viewing !== null;
  const graph = readOnly && older ? older : editor.graph;
  const problems = useFlowProblems(serverId, graph);
  const view = useCallback(
    (version: number | null) => {
      select(null);
      setViewing(version);
    },
    [select],
  );
  const [pane, setPane] = useFlowPane(editor);
  const showFlow = useCallback(() => {
    setViewing(null);
    setPane("flow");
  }, [setPane]);
  const marks = useProposalMarks(serverId, editor, showFlow);
  const shared = { serverId, editor, graph, problems, readOnly };
  const outOfReach = useFlowsOutOfReach(serverId);
  // The Host would refuse a flow that did not start from its newest version.
  const blocked = problems.length > 0 || outOfReach || saved.newer !== null;
  const next = (saved.newest ?? 0) + 1;
  const actions = useMemo(
    () => (
      <FlowActions
        serverId={serverId}
        editor={editor}
        next={next}
        blocked={blocked}
        readOnly={readOnly}
        compact={compact}
      />
    ),
    [blocked, compact, editor, next, readOnly, serverId],
  );
  const paneSwitch = useMemo(
    () => <PaneSwitch pane={pane} onChange={setPane} compact={compact} />,
    [compact, pane, setPane],
  );
  const notStored = editor.elsewhere !== null || editor.notKept !== null;
  const fixedHeader = useMemo(
    () =>
      compact || notStored ? (
        <View style={styles.fixedHeader}>
          {compact ? paneSwitch : null}
          <NotStoredNotice editor={editor} />
        </View>
      ) : undefined,
    [compact, editor, notStored, paneSwitch],
  );
  const title = graph.name || t("graphFlows.unnamed");
  const chat = (
    <View style={styles.chat}>
      <FlowChat
        serverId={serverId}
        editor={editor}
        newest={saved.newest}
        viewing={viewing}
        onView={view}
        onOpenProposal={marks.open}
      />
    </View>
  );
  if (compact && pane === "chat") {
    return (
      <View style={styles.phoneChat}>
        <BackHeader title={title} onBack={onBack} />
        <View style={styles.phoneSwitch}>{paneSwitch}</View>
        {chat}
      </View>
    );
  }
  const page = (
    <PageLayout
      title={title}
      onBack={onBack}
      actions={actions}
      fixedHeader={fixedHeader}
      wide
      headerTitle
      fullWidth
      testID="flow-editor"
    >
      <FlowStatus {...shared} saved={saved} viewing={viewing} onView={view} />
      <FlowSections {...shared} newest={saved.newest} marks={marks} compact={compact} />
    </PageLayout>
  );
  if (compact) {
    return (
      <>
        {page}
        <ItemSheet {...shared} />
      </>
    );
  }
  return (
    <View style={styles.columns}>
      <View style={styles.grow}>{page}</View>
      <View style={styles.rail} testID="flow-rail">
        <View style={styles.railSwitch}>{paneSwitch}</View>
        {pane === "chat" ? chat : <Details {...shared} />}
      </View>
    </View>
  );
}

/** The flow itself: its diagram, then the outline that changes it. */
function FlowSections({
  newest,
  marks,
  compact,
  ...shared
}: Shared & { newest: number | null; marks: FlowProposalMarks; compact: boolean }) {
  const { t } = useTranslation();
  const { editor, graph, problems, readOnly, serverId } = shared;
  const { profiles } = useAgentProfiles(serverId);
  const active = useIsFocused();
  const marked = useMemo(() => {
    const words = new Map<string, string>();
    for (const problem of problems) {
      const shape = shapeOf(problem.place);
      if (shape === null) continue;
      const said = problemWords(problem, t);
      const before = words.get(shape);
      // Two sides of one shape often have the same problem.
      if (!before?.includes(said)) words.set(shape, before ? `${before} ${said}` : said);
    }
    return words;
  }, [problems, t]);
  const changed = readOnly ? undefined : marks.changed;
  return (
    <>
      {readOnly ? null : <ProposalNotice marks={marks} />}
      {graph.items.length ? (
        <SettingsSection title={t("graphFlows.flow")}>
          <SettingsCard>
            <FlowDiagram
              graph={graph}
              profiles={profiles}
              selected={editor.selected}
              onSelect={editor.select}
              marked={marked}
              changed={changed}
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}
      <SettingsSection title={t("graphFlows.outline")}>
        <SettingsCard>
          {graph.items.length ? null : (
            <Text style={styles.empty}>{t("graphFlows.notes.empty")}</Text>
          )}
          <View style={styles.outline}>
            <FlowOutline {...shared} profiles={profiles} changed={changed} />
          </View>
        </SettingsCard>
      </SettingsSection>
      {compact ? (
        <SettingsSection title={t("graphFlows.settings")}>
          <FlowSettings {...shared} />
        </SettingsSection>
      ) : null}
      <FlowWorkSection serverId={serverId} flow={graph} active={active} />
      <FlowPracticeSection serverId={serverId} flow={graph} newest={newest} active={active} />
      <FlowStatisticsSection serverId={serverId} flow={graph} active={active} />
    </>
  );
}

/** The fields of what is selected, or of the flow itself. They scroll apart from the page. */
function Details(props: Shared) {
  const { t } = useTranslation();
  const { editor, graph } = props;
  return (
    <ScrollView style={styles.grow} keyboardShouldPersistTaps="handled">
      <View style={styles.railContent}>
        <Text style={styles.railTitle}>
          {railTitle(editor, graph, t) ?? t("graphFlows.settings")}
        </Text>
        {editor.selected ? (
          <ItemPanel {...props} path={editor.selected} />
        ) : (
          <FlowSettings {...props} />
        )}
      </View>
    </ScrollView>
  );
}

/** The item to mark for a problem: a path's or side's own problem marks the shape it belongs to. */
function shapeOf(place: string | null): string | null {
  return place && place.replace(/\.[ps]:\d+$/u, "");
}

function railTitle(
  editor: FlowEditor,
  graph: SavedGraph,
  t: ReturnType<typeof useTranslation>["t"],
): string | null {
  const item = itemAt(graph, editor.selected);
  return item && itemTitle(item, t);
}

type Shared = Omit<Parameters<typeof ItemPanel>[0], "path">;

function ItemSheet(props: Shared) {
  const { t } = useTranslation();
  const { editor, graph } = props;
  const { select, selected } = editor;
  const close = useCallback(() => select(null), [select]);
  const title = railTitle(editor, graph, t) ?? "";
  const header = useMemo(() => ({ title }), [title]);
  return (
    <AdaptiveModalSheet header={header} visible={selected !== null} onClose={close}>
      <NotStoredNotice editor={editor} />
      {selected ? <ItemPanel {...props} path={selected} /> : null}
    </AdaptiveModalSheet>
  );
}

function FlowActions({
  serverId,
  editor,
  next,
  blocked,
  readOnly,
  compact,
}: {
  serverId: string;
  editor: FlowEditor;
  /** The number a save would give the flow. */
  next: number;
  blocked: boolean;
  readOnly: boolean;
  compact: boolean;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const onHost = useFlowKeeper(serverId) === "host";
  const { changed, graph, save: saveFlow, saving } = editor;
  const save = useCallback(async () => {
    try {
      const result = await saveFlow();
      if (result.kind === "saved") {
        toast.show(t("graphFlows.notes.saved", { version: result.graph.version }));
      } else if (result.kind === "newer-version") {
        toast.error(t("graphFlows.notes.newer", { version: result.version }));
      } else {
        // Nothing is marked for a problem of the flow as a whole.
        const whole = result.problems.find(({ place }) => place === null);
        toast.error(whole ? problemWords(whole, t) : t("graphFlows.notes.cannotSave"));
      }
    } catch (error) {
      toast.error(notStoredWords(error, t));
    }
  }, [saveFlow, t, toast]);
  const press = useCallback(() => void save(), [save]);
  const copy = useCallback(async () => {
    await Clipboard.setStringAsync(JSON.stringify(graph, null, 2));
    toast.show(t(onHost ? "graphFlows.unreadable.copied" : "graphFlows.actions.copyHint"));
  }, [graph, onHost, t, toast]);
  const copyJson = useCallback(() => void copy(), [copy]);
  return (
    <View style={styles.actions}>
      {readOnly ? null : (
        <>
          <Button
            size="sm"
            variant="ghost"
            leftIcon={Undo2}
            onPress={editor.undo}
            disabled={!editor.canUndo}
            accessibilityLabel={t("graphFlows.actions.undo")}
            testID="flow-undo"
          />
          <Button
            size="sm"
            onPress={press}
            disabled={blocked || !changed || saving}
            testID="flow-save"
          >
            {compact ? t("common.actions.save") : t("graphFlows.actions.save", { version: next })}
          </Button>
        </>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger
          accessibilityLabel={t("graphFlows.more")}
          style={styles.more}
          testID="flow-more"
        >
          <ThemedMore size={16} uniProps={mutedIconColorMapping} />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="bottom" align="end" width={260}>
          <DropdownMenuItem
            onSelect={copyJson}
            description={onHost ? undefined : t("graphFlows.actions.copyHint")}
            descriptionFull
          >
            {t("graphFlows.actions.copyJson")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  columns: { flex: 1, flexDirection: "row", minHeight: 0 },
  grow: { flex: 1, minWidth: 0 },
  fixedHeader: { gap: theme.spacing[2] },
  rail: {
    width: 380,
    minHeight: 0,
    borderLeftWidth: 1,
    borderLeftColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  railSwitch: {
    padding: theme.spacing[3],
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  chat: { flex: 1, minHeight: 0 },
  phoneChat: { flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 },
  phoneSwitch: { paddingHorizontal: theme.spacing[4], paddingVertical: theme.spacing[2] },
  railContent: { gap: theme.spacing[4], padding: theme.spacing[4] },
  railTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.medium,
  },
  text: { flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  empty: {
    padding: theme.spacing[4],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  outline: { padding: theme.spacing[2] },
  start: { alignSelf: "flex-start" },
  actions: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  more: {
    minWidth: 32,
    minHeight: 32,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.lg,
  },
}));
