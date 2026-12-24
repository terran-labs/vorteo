import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { useToast } from "@/contexts/toast-api-context";
import type { SavedGraph } from "../model/engine";
import type { FlowProblem } from "../model/problems";
import { cannotRunYet, flowSteps } from "../model/steps";
import { useFlowVersion } from "../use-flows";
import type { FlowEditor } from "./use-flow-editor";
import { VersionMenu } from "./versions";

interface StatusProps {
  serverId: string;
  editor: FlowEditor;
  graph: SavedGraph;
  problems: readonly FlowProblem[];
  versions: readonly number[];
  /** The older version on screen, or null for the one being edited. */
  viewing: number | null;
  onView: (version: number | null) => void;
}

/** Which version this is, what is unsaved, and what still stands in the way. */
export function FlowStatus(props: StatusProps) {
  const { t } = useTranslation();
  const { versions, viewing } = props;
  const newest = versions.at(-1) ?? null;
  return (
    <View style={styles.status}>
      <StatusBadges {...props} newest={newest} />
      {viewing === null ? (
        <DraftNotices {...props} newest={newest} />
      ) : (
        <OldVersionNotice {...props} viewing={viewing} />
      )}
      <Text style={styles.text}>
        {t("graphFlows.device")} {t("graphFlows.rulesLater")}
      </Text>
    </View>
  );
}

function StatusBadges({
  editor,
  graph,
  problems,
  versions,
  viewing,
  onView,
  newest,
}: StatusProps & { newest: number | null }) {
  const { t } = useTranslation();
  const later = useMemo(
    () => flowSteps(graph).filter(({ step }) => cannotRunYet(step)).length,
    [graph],
  );
  const unfinished = new Set(problems.map((problem) => problem.place)).size;
  const unsaved = viewing === null && editor.changed;
  return (
    <View style={styles.line}>
      <VersionMenu versions={versions} viewing={viewing} onView={onView} />
      {unsaved ? <StatusBadge label={t("graphFlows.unsaved")} variant="warning" /> : null}
      {newest !== null && !unsaved ? <StatusBadge label={t("graphFlows.unchecked")} /> : null}
      {unfinished ? (
        <StatusBadge
          label={t("graphFlows.notes.problems", { count: unfinished })}
          variant="error"
        />
      ) : null}
      {later ? <StatusBadge label={t("graphFlows.notes.cannotRun", { count: later })} /> : null}
    </View>
  );
}

function OldVersionNotice({ editor, graph, viewing, onView }: StatusProps & { viewing: number }) {
  const { t } = useTranslation();
  const { replace } = editor;
  const startFrom = useCallback(() => {
    replace(graph);
    onView(null);
  }, [graph, onView, replace]);
  const toNewest = useCallback(() => onView(null), [onView]);
  return (
    <View style={styles.line}>
      <Text style={styles.text}>{t("graphFlows.notes.readOnly", { version: viewing })}</Text>
      <Button size="sm" variant="secondary" onPress={startFrom}>
        {t("graphFlows.actions.startFrom")}
      </Button>
      <Button size="sm" variant="ghost" onPress={toNewest}>
        {t("graphFlows.actions.toNewest")}
      </Button>
    </View>
  );
}

/** Why Save is off, a version saved meanwhile, and the way back to the saved flow. */
function DraftNotices({
  serverId,
  editor,
  graph,
  problems,
  newest,
}: StatusProps & { newest: number | null }) {
  const { t } = useTranslation();
  const toast = useToast();
  const { basedOn, changed, rebase, replace } = editor;
  const saved = useFlowVersion(serverId, graph.id, changed ? newest : null).data;
  const discard = useCallback(() => {
    if (!saved) return;
    replace(saved);
    rebase(saved.version);
    toast.show(t("graphFlows.notes.discarded"));
  }, [rebase, replace, saved, t, toast]);
  const keepMine = useCallback(() => {
    if (newest !== null) rebase(newest);
  }, [newest, rebase]);
  if (newest !== null && !changed) {
    return <Text style={styles.text}>{t("graphFlows.notes.noChanges", { version: newest })}</Text>;
  }
  return (
    <View style={styles.line}>
      {newest !== null && newest !== basedOn ? (
        <>
          <Text style={styles.text}>{t("graphFlows.notes.newer", { version: newest })}</Text>
          <Button size="sm" variant="secondary" onPress={keepMine}>
            {t("graphFlows.actions.keepMine")}
          </Button>
        </>
      ) : null}
      {problems.length ? <Text style={styles.text}>{t("graphFlows.notes.cannotSave")}</Text> : null}
      {saved ? (
        <Button size="sm" variant="ghost" onPress={discard}>
          {t("graphFlows.actions.discard")}
        </Button>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  status: { gap: theme.spacing[2], marginBottom: theme.spacing[4] },
  line: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.spacing[2] },
  text: { flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
