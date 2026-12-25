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
import { UnreadableNotice } from "../unreadable-notice";
import { useFlowKeeper, useFlowsOutOfReach } from "../use-flows";
import { notReadWords, notStoredWords, problemWords } from "../words";
import type { FlowEditor } from "./use-flow-editor";
import type { SavedVersions } from "./use-newest-version";
import { VersionMenu } from "./versions";

interface StatusProps {
  serverId: string;
  editor: FlowEditor;
  graph: SavedGraph;
  problems: readonly FlowProblem[];
  saved: SavedVersions;
  /** The older version on screen, or null for the one being edited. */
  viewing: number | null;
  onView: (version: number | null) => void;
}

/** Which version this is, what is unsaved, and what still stands in the way. */
export function FlowStatus(props: StatusProps) {
  const { t } = useTranslation();
  const { graph, problems, saved, serverId, viewing } = props;
  const onHost = useFlowKeeper(serverId) === "host";
  const outOfReach = useFlowsOutOfReach(serverId);
  // The items say what is wrong with them. An empty flow says so in its outline.
  const whole = graph.items.length ? problems.filter(({ place }) => place === null) : [];
  let kept = t("graphFlows.device");
  if (onHost) kept = t(saved.newest === null ? "graphFlows.notes.onlyHere" : "graphFlows.host");
  return (
    <View style={styles.status}>
      <StatusBadges {...props} onHost={onHost} />
      {outOfReach ? (
        <Text style={styles.warning} accessibilityRole="alert">
          {t("workspace.terminal.hostDisconnected")}
        </Text>
      ) : null}
      <UnreadableNotice serverId={props.serverId} flowId={props.graph.id} />
      {viewing === null ? (
        <DraftNotices {...props} />
      ) : (
        <OldVersionNotice {...props} viewing={viewing} />
      )}
      {whole.map((problem) => (
        <Text key={`${problem.field}:${problem.reason}`} style={styles.problem}>
          {problemWords(problem, t)}
        </Text>
      ))}
      <Text style={styles.text}>{kept}</Text>
    </View>
  );
}

function StatusBadges({
  editor,
  graph,
  problems,
  saved: { newest, versions },
  viewing,
  onView,
  onHost,
}: StatusProps & { onHost: boolean }) {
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
      {newest !== null && !unsaved && !onHost ? (
        <StatusBadge label={t("graphFlows.unchecked")} />
      ) : null}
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

/**
 * Says that what is on screen is not stored: another tab changed the draft, or the storage refused
 * it. It belongs where it stays in view while the flow is edited.
 */
export function NotStoredNotice({ editor }: { editor: FlowEditor }) {
  const { t } = useTranslation();
  const { elsewhere, keepThis, notKept, takeOther } = editor;
  if (!elsewhere && !notKept) return null;
  return (
    <View style={styles.notStored}>
      {notKept ? (
        <Text style={styles.warning} accessibilityRole="alert">
          {notStoredWords(notKept.error, t)} {t("graphFlows.notes.copyFirst")}
        </Text>
      ) : null}
      {elsewhere ? (
        <View style={styles.line} accessibilityRole="alert" testID="flow-elsewhere">
          <Text style={styles.warning}>{t("graphFlows.notes.elsewhere")}</Text>
          <Button size="sm" variant="secondary" onPress={takeOther}>
            {t("graphFlows.actions.takeOther")}
          </Button>
          <Button size="sm" variant="ghost" onPress={keepThis}>
            {t("graphFlows.actions.keepThis")}
          </Button>
        </View>
      ) : null}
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
function DraftNotices({ editor, problems, saved: { newest, newer } }: StatusProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const { changed, rebase, saved, saving, take } = editor;
  const back = newer ? newer.graph : saved;
  const discard = useCallback(() => {
    if (!back) return;
    take(back);
    toast.show(t("graphFlows.notes.discarded"));
  }, [back, t, take, toast]);
  const keepMine = useCallback(() => {
    if (newer) rebase(newer.version, newer.graph);
  }, [newer, rebase]);
  const notOpened = newer?.error ? (
    <Text style={styles.warning}>
      {t("graphFlows.notes.notOpened", {
        version: newer.version,
        reason: notReadWords(newer.error, t),
      })}
    </Text>
  ) : null;
  if (newest !== null && !changed) {
    return (
      notOpened ?? (
        <Text style={styles.text}>{t("graphFlows.notes.noChanges", { version: newest })}</Text>
      )
    );
  }
  return (
    <View style={styles.line}>
      {newer ? (
        <>
          <Text style={styles.text}>{t("graphFlows.notes.newer", { version: newer.version })}</Text>
          <Button size="sm" variant="secondary" onPress={keepMine} disabled={newer.loading}>
            {t("graphFlows.actions.keepMine")}
          </Button>
        </>
      ) : null}
      {notOpened}
      {problems.length ? <Text style={styles.text}>{t("graphFlows.notes.cannotSave")}</Text> : null}
      {back ? (
        <Button size="sm" variant="ghost" onPress={discard} disabled={saving}>
          {t("graphFlows.actions.discard")}
        </Button>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  status: { gap: theme.spacing[2], marginBottom: theme.spacing[4] },
  notStored: { gap: theme.spacing[2] },
  line: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.spacing[2] },
  text: { flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  problem: { flexShrink: 1, color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
  warning: { flexShrink: 1, color: theme.colors.statusWarning, fontSize: theme.fontSize.sm },
}));
