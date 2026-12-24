import * as Clipboard from "expo-clipboard";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Text, View } from "react-native";
import { Copy } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useToast } from "@/contexts/toast-context";
import { useOwnerAccess } from "@/execution-installation/owner-access";
import { useProfileLibrary } from "@/execution-installation/profile-library";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { settingsStyles } from "@/styles/settings";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { toErrorMessage } from "@/utils/error-messages";
import {
  describeCaller,
  describeRow,
  describeStarted,
  formatLaunchTestReport,
  launchTestTargets,
  rankLaunchTestCallers,
  waitingLaunchTestRow,
  type LaunchTestCaller,
  type LaunchTestRow,
  type LaunchTestTarget,
} from "./launch-self-test-model";

const SNAP_POINTS = ["60%", "92%"];
/** Enough to find the thread that holds the Nodes without turning the sheet into a thread list. */
const CALLER_CHOICES = 6;
const ThemedCopy = withUnistyles(Copy);
const ThemedSpinner = withUnistyles(LoadingSpinner);
const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * The button on Settings, Profiles. The Host decides who may run the test; this only explains
 * why the button is off when the app already knows the answer.
 */
export function LaunchSelfTestButton({ serverId }: { serverId: string }): ReactElement {
  const supported = useHostFeature(serverId, "launchCheck");
  const owner = useOwnerAccess();
  const [visible, setVisible] = useState(false);
  const open = useCallback(() => setVisible(true), []);
  const close = useCallback(() => setVisible(false), []);
  let hint = "Checks whether a thread could start a worker on each profile and account.";
  if (!supported) hint = "Needs the next Host update.";
  else if (owner.status !== "unlocked") hint = "Unlock owner access to test launches.";
  return (
    <View style={styles.entry} testID="launch-self-test-entry">
      <Button
        variant="outline"
        onPress={open}
        disabled={!supported || owner.status !== "unlocked"}
        testID="launch-self-test-open"
      >
        Test worker launches
      </Button>
      <Text style={[settingsStyles.rowHint, styles.entryHint]}>{hint}</Text>
      {visible ? <LaunchSelfTestSheet serverId={serverId} onClose={close} /> : null}
    </View>
  );
}

function LaunchSelfTestSheet({
  serverId,
  onClose,
}: {
  serverId: string;
  onClose: () => void;
}): ReactElement {
  const toast = useToast();
  const client = useHostRuntimeClient(serverId);
  const agents = useSessionStore((state) => state.sessions[serverId]?.agents);
  const library = useProfileLibrary().library;
  const accounts = useProvidersSnapshot(serverId).entries;
  const callers = useMemo(() => rankLaunchTestCallers(agents?.values() ?? []), [agents]);
  const targets = useMemo(
    () =>
      launchTestTargets(
        library?.profiles ?? [],
        (accounts ?? []).filter((entry) => entry.enabled !== false && entry.status === "ready"),
      ),
    [accounts, library],
  );
  const [callerId, setCallerId] = useState<string | null>(null);
  const caller = callers.find((item) => item.id === callerId) ?? callers[0] ?? null;
  const [rows, setRows] = useState<LaunchTestRow[]>([]);
  const [notCovered, setNotCovered] = useState<string[]>([]);
  const [running, setRunning] = useState(false);
  const runIdRef = useRef(0);
  useEffect(() => () => void (runIdRef.current += 1), []);

  const patchRow = useCallback((key: string, patch: Partial<LaunchTestRow>) => {
    setRows((current) =>
      current.map((row) => (row.target.key === key ? { ...row, ...patch } : row)),
    );
  }, []);

  const check = useCallback(
    async (target: LaunchTestTarget, testAs: LaunchTestCaller, start: boolean) => {
      if (!client) throw new Error("The Host is not connected.");
      return client.checkAgentLaunch({
        callerAgentId: testAs.id,
        profileId: target.profileId,
        provider: target.provider,
        start,
      });
    },
    [client],
  );

  const run = useCallback(async () => {
    if (!caller) return;
    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    setRunning(true);
    setNotCovered([]);
    setRows(targets.map(waitingLaunchTestRow));
    // One at a time: each check resolves accounts and Nodes on the Host.
    for (const target of targets) {
      if (runIdRef.current !== runId) return;
      if (target.untestable) continue;
      patchRow(target.key, { state: "running" });
      try {
        const result = await check(target, caller, false);
        if (runIdRef.current !== runId) return;
        if (result.error) patchRow(target.key, { state: "failed", message: result.error });
        else if (result.ok) patchRow(target.key, { state: "ok" });
        else
          patchRow(target.key, {
            state: "refused",
            stage: result.stage,
            code: result.code,
            message: result.message,
          });
        if (result.notCovered.length > 0) setNotCovered(result.notCovered);
      } catch (error) {
        if (runIdRef.current !== runId) return;
        patchRow(target.key, { state: "failed", message: toErrorMessage(error) });
      }
    }
    if (runIdRef.current === runId) setRunning(false);
  }, [caller, check, patchRow, targets]);

  const startReal = useCallback(
    async (target: LaunchTestTarget) => {
      if (!caller) return;
      patchRow(target.key, { starting: true, started: undefined });
      try {
        const result = await check(target, caller, true);
        if (result.error) patchRow(target.key, { state: "failed", message: result.error });
        else if (!result.ok)
          patchRow(target.key, {
            state: "refused",
            stage: result.stage,
            code: result.code,
            message: result.message,
          });
        else patchRow(target.key, { started: result.started });
      } catch (error) {
        patchRow(target.key, {
          started: {
            agentId: null,
            outcome: "not-started",
            error: toErrorMessage(error),
            archived: false,
            archiveError: null,
          },
        });
      } finally {
        patchRow(target.key, { starting: false });
      }
    },
    [caller, check, patchRow],
  );

  const selectCaller = useCallback((id: string) => {
    runIdRef.current += 1;
    setRunning(false);
    setRows([]);
    setCallerId(id);
  }, []);

  const report = useMemo(
    () => formatLaunchTestReport({ caller, rows, notCovered }),
    [caller, notCovered, rows],
  );
  const copy = useCallback(() => {
    void Clipboard.setStringAsync(report)
      .then(() => toast.copied("Launch test results"))
      .catch(() => toast.error("Could not copy the results"));
  }, [report, toast]);
  const startRun = useCallback(() => void run(), [run]);

  const header = useMemo<SheetHeader>(
    () => ({
      title: "Test worker launches",
      actions:
        rows.length > 0 ? (
          <ToolbarButton
            onPress={copy}
            hitSlop={8}
            label="Copy the results"
            testID="launch-self-test-copy"
          >
            <ThemedCopy size={ICON_SIZE.sm} uniProps={mutedColor} />
          </ToolbarButton>
        ) : undefined,
    }),
    [copy, rows.length],
  );

  let runLabel = "Run the test";
  if (running) runLabel = "Testing";
  else if (rows.length > 0) runLabel = "Run again";

  return (
    <AdaptiveModalSheet
      header={header}
      visible
      onClose={onClose}
      snapPoints={SNAP_POINTS}
      testID="launch-self-test-sheet"
    >
      <View style={styles.body}>
        <Text style={styles.lead}>
          Runs each launch on the Host as the thread you pick, the way that thread would, and stops
          before a worker starts. No prompt is sent and no quota is used unless you start a real
          worker on a row, which is archived afterwards.
        </Text>
        <Text style={styles.heading}>Test as</Text>
        {callers.length === 0 ? (
          <Text style={styles.muted}>There is no open thread on this Host to test as.</Text>
        ) : (
          <View accessibilityRole="radiogroup" accessibilityLabel="Thread to test as">
            {callers.slice(0, CALLER_CHOICES).map((item) => (
              <CallerRow
                key={item.id}
                caller={item}
                selected={item.id === caller?.id}
                onSelect={selectCaller}
              />
            ))}
          </View>
        )}
        <View style={styles.actions}>
          <Button
            variant="default"
            onPress={startRun}
            disabled={!caller || running || !client}
            loading={running}
            testID="launch-self-test-run"
          >
            {runLabel}
          </Button>
        </View>
        {rows.length > 0 ? (
          <View testID="launch-self-test-results">
            <Text style={styles.heading}>Results</Text>
            {rows.map((row) => (
              <ResultRow key={row.target.key} row={row} busy={running} onStart={startReal} />
            ))}
          </View>
        ) : null}
        {notCovered.length > 0 ? (
          <View testID="launch-self-test-not-covered">
            <Text style={styles.heading}>Not covered by this test</Text>
            {notCovered.map((item) => (
              <Text key={item} style={styles.muted}>{`• ${item}`}</Text>
            ))}
          </View>
        ) : null}
      </View>
    </AdaptiveModalSheet>
  );
}

function CallerRow({
  caller,
  selected,
  onSelect,
}: {
  caller: LaunchTestCaller;
  selected: boolean;
  onSelect: (id: string) => void;
}): ReactElement {
  const press = useCallback(() => onSelect(caller.id), [caller.id, onSelect]);
  const checked = useMemo(() => ({ checked: selected }), [selected]);
  return (
    <PressHighlight
      onPress={press}
      accessibilityRole="radio"
      accessibilityState={checked}
      style={selected ? [styles.caller, styles.callerSelected] : styles.caller}
      testID={`launch-self-test-caller-${caller.id}`}
    >
      <Text style={styles.rowTitle} numberOfLines={1}>
        {caller.title}
      </Text>
      <Text style={styles.muted}>{describeCaller(caller)}</Text>
    </PressHighlight>
  );
}

function ResultRow({
  row,
  busy,
  onStart,
}: {
  row: LaunchTestRow;
  busy: boolean;
  onStart: (target: LaunchTestTarget) => Promise<void>;
}): ReactElement {
  const start = useCallback(() => void onStart(row.target), [onStart, row.target]);
  const pending = row.state === "waiting" || row.state === "running";
  return (
    <View style={styles.result} testID={`launch-self-test-row-${row.target.key}`}>
      <View style={styles.resultMark}>
        {pending ? (
          <ThemedSpinner size={ICON_SIZE.sm} uniProps={mutedColor} />
        ) : (
          <View style={row.state === "ok" ? styles.dotOk : styles.dotRefused} />
        )}
      </View>
      <View style={styles.resultText}>
        <Text style={styles.rowTitle}>{row.target.label}</Text>
        <Text style={row.state === "ok" || pending ? styles.muted : styles.refusal} selectable>
          {describeRow(row)}
        </Text>
        {row.started ? (
          <Text style={styles.muted} selectable>
            {describeStarted(row.started)}
          </Text>
        ) : null}
        {row.state === "ok" ? (
          <View style={styles.startRow}>
            <Button
              variant="secondary"
              size="sm"
              onPress={start}
              disabled={busy || row.starting === true}
              loading={row.starting === true}
              testID={`launch-self-test-start-${row.target.key}`}
            >
              Start a real worker (uses quota)
            </Button>
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  entry: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[3],
    marginBottom: theme.spacing[4],
  },
  entryHint: { flex: 1, marginTop: 0, minWidth: 160 },
  // The sheet pads its own content.
  body: { gap: theme.spacing[2] },
  lead: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  heading: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[4],
    marginBottom: theme.spacing[1],
  },
  muted: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  refusal: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
  rowTitle: { color: theme.colors.foreground, fontSize: theme.fontSize.base, flexShrink: 1 },
  caller: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    minHeight: 44,
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
  },
  callerSelected: { backgroundColor: theme.colors.surface2 },
  actions: { flexDirection: "row", marginTop: theme.spacing[3] },
  result: {
    flexDirection: "row",
    gap: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  // Level with the row's title, however long its result is.
  resultMark: {
    alignSelf: "flex-start",
    width: 20,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  resultText: { flex: 1, gap: theme.spacing[1] },
  startRow: { flexDirection: "row", marginTop: theme.spacing[1] },
  dotOk: {
    width: 8,
    height: 8,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.statusSuccess,
  },
  dotRefused: {
    width: 8,
    height: 8,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.statusDanger,
  },
}));
