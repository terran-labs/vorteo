import {
  type Dispatch,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { Text, View } from "react-native";
import { type UseQueryResult, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type {
  DaemonClient,
  ImportConversationResultItem,
  ImportConversationsFound,
  ImportConversationsResult,
} from "@getpaseo/client/internal/daemon-client";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { FoundStep, OtherComputer } from "@/components/import-conversations/found-step";
import { filterImportableConversationHosts } from "@/components/import-conversations/host-filter";
import { FolderImportSheet } from "@/components/import-conversations/folder-sheet";
import { ChooseStep } from "@/components/import-conversations/choose-step";
import { CheckStep, WhatToKnow } from "@/components/import-conversations/check-step";
import { RunStep } from "@/components/import-conversations/done-step";
import {
  type ConversationSelection,
  buildImportPlan,
  countLeftOut,
  countPrograms,
  defaultSelectionMode,
  type FoundStatus,
  filterGroupsByTitle,
  getSessionKey,
  groupEntriesByProject,
  IMPORT_BATCH_LIMIT,
  type ImportPlan,
  planSelection,
  type ProjectGroup,
  resolveChosenEntries,
  retrySelection,
  type RunProject,
  type RunSummary,
  selectionKey,
  selectRecentEntries,
  type SelectionMode,
  summarizeRun,
  threadToOpenAfterRun,
  toggleEntryPicked,
  toggleGroupPicked,
  toSelection,
} from "@/components/import-conversations/model";
import {
  type FlowAction,
  type FlowState,
  flowReducer,
  initialFlowState,
  type SentConversation,
} from "@/components/import-conversations/flow";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useFetchQuery } from "@/data/query";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected, useHosts } from "@/runtime/host-runtime";
import { toErrorMessage } from "@/utils/error-messages";
import { runConversationImport } from "@/components/import-conversations/run";

const SHEET_SNAP_POINTS = ["92%"];
const STEP_COUNT = 4;
const STEP_NUMBER = { found: 1, choose: 2, check: 3, run: 4 } as const;
const NO_PICKED_KEYS: ReadonlySet<string> = new Set();
/** A typed word is one filter pass, not one per keystroke. */
const SEARCH_DEBOUNCE_MS = 200;
const FOUND_STALE_MS = 30_000;
const EMPTY_SUMMARY: RunSummary = {
  verified: 0,
  unconfirmed: [],
  failures: [],
  changed: 0,
  missing: 0,
  stopped: 0,
  projects: [],
};

export type ImportConversationsClient = Pick<
  DaemonClient,
  "findImportConversations" | "importConversations"
>;

export interface ImportConversationsSheetProps {
  visible: boolean;
  client: ImportConversationsClient | null;
  serverId: string | null;
  onClose: () => void;
  /** Opens a thread the import created, in its own project; resolves false if it could not. */
  onOpenThread: (thread: { id: string; cwd: string }) => Promise<boolean>;
  /** The full client, for bringing in a folder named on the host where it supports that. */
  folderClient?: DaemonClient | null;
}

function FlowFooter({
  summary,
  isCompact,
  children,
}: {
  summary: string;
  isCompact: boolean;
  children: ReactNode;
}) {
  return (
    <View style={[styles.footer, isCompact && styles.footerCompact]}>
      <Text style={styles.footerSummary} testID="import-conversations-summary">
        {summary}
      </Text>
      <View style={[styles.footerActions, isCompact && styles.footerActionsCompact]}>
        {children}
      </View>
    </View>
  );
}

function toSent(items: ReadonlyArray<ImportConversationResultItem>): SentConversation[] {
  return items.map((item) => ({
    providerId: item.providerId,
    providerHandleId: item.providerHandleId,
    programId: item.programId,
    title: item.title,
  }));
}

function resolveFoundStatus(
  hasClient: boolean,
  connected: boolean,
  found: UseQueryResult<ImportConversationsFound>,
): FoundStatus {
  if (!hasClient) return "connect-host";
  // The listing waits for the Host; say why instead of looking busy.
  if (!connected && !found.data) return "offline";
  if (found.isError) return "failed";
  if (!found.data) return "loading";
  return found.data.conversations.length > 0 ? "found" : "nothing-found";
}

/** What the Host found, shaped for the steps. */
function useFoundConversations(input: {
  serverId: string | null;
  client: ImportConversationsClient | null;
  enabled: boolean;
}) {
  const findKey = useMemo(
    () => ["import-conversations", input.serverId, "find"] as const,
    [input.serverId],
  );
  const { client } = input;
  const found = useFetchQuery({
    queryKey: findKey,
    queryFn: () => client!.findImportConversations(),
    enabled: input.enabled && Boolean(client),
    retry: false,
    dataShape: "value",
    staleTimeMs: FOUND_STALE_MS,
  });
  const { entries: providerEntries } = useProvidersSnapshot(input.serverId, {
    enabled: input.enabled,
  });
  const shaped = useMemo(() => {
    const entries = found.data?.conversations ?? [];
    const labels = new Map(
      (providerEntries ?? []).map((entry) => [entry.provider, entry.label ?? entry.provider]),
    );
    const programs = countPrograms(entries, found.data?.limitedProviders ?? []);
    return {
      entries,
      programs,
      hasMore: programs.some((program) => program.hasMore),
      leftOut: countLeftOut(entries),
      importableCount: entries.filter((entry) => entry.status === "available").length,
      cwdByKey: new Map(entries.map((entry) => [getSessionKey(entry), entry.cwd])),
      errorRows: (found.data?.providerErrors ?? []).map((error) => ({
        provider: error.provider,
        label: labels.get(error.provider) ?? error.provider,
      })),
    };
  }, [found.data, providerEntries]);
  return { found, findKey, ...shaped };
}

/** The owner's choice and the groups the steps draw from it. */
function useChoice(input: {
  entries: ReturnType<typeof useFoundConversations>["entries"];
  state: FlowState;
  now: number;
}) {
  const { entries, state, now } = input;
  const mode = state.mode ?? defaultSelectionMode(entries, now);
  const pickedKeys = state.pickedKeys ?? NO_PICKED_KEYS;
  const debouncedSearch = useDebouncedValue(state.search, SEARCH_DEBOUNCE_MS);
  const recentEntries = useMemo(() => selectRecentEntries(entries, now), [entries, now]);
  const chosenEntries = useMemo(
    () => resolveChosenEntries({ entries, mode, pickedKeys, now }),
    [entries, mode, pickedKeys, now],
  );
  const allGroups = useMemo(() => groupEntriesByProject(entries), [entries]);
  const pickGroups = useMemo(
    () => (mode === "pick" ? filterGroupsByTitle(allGroups, debouncedSearch) : []),
    [allGroups, debouncedSearch, mode],
  );
  const chosenGroups = useMemo(() => groupEntriesByProject(chosenEntries), [chosenEntries]);
  const selection = useMemo(() => toSelection(chosenEntries), [chosenEntries]);
  return {
    mode,
    pickedKeys,
    debouncedSearch,
    recentEntries,
    chosenEntries,
    allGroups,
    pickGroups,
    chosenGroups,
    selection,
    tooMany: selection.length > IMPORT_BATCH_LIMIT,
  };
}

/**
 * The Host's dry run for the current choice. React Query keys the answer by that
 * choice, so an answer for an earlier choice can never stand in for this one.
 */
function useCheck(input: {
  serverId: string | null;
  client: ImportConversationsClient | null;
  enabled: boolean;
  selection: ConversationSelection[];
  leaveOutNewProjects: boolean;
}) {
  const { client, selection } = input;
  const check = useFetchQuery({
    queryKey: ["import-conversations", input.serverId, "check", selectionKey(selection)],
    queryFn: () =>
      client!.importConversations({
        dryRun: true,
        conversations: selection,
        newProjects: "create",
      }),
    enabled: input.enabled && Boolean(client) && selection.length > 0,
    retry: false,
    gcTime: 0,
    dataShape: "value",
    staleTimeMs: 0,
  });
  // A failed re-check keeps the earlier answer as data; only a fresh success counts.
  const ready = check.status === "success" && !check.isFetching;
  const plan = useMemo(
    () => (check.data ? buildImportPlan(check.data, input.leaveOutNewProjects) : null),
    [check.data, input.leaveOutNewProjects],
  );
  return { check, ready, plan };
}

/** Starts a run or a retry; the run itself is a plain function in run.ts. */
function useRunImport(input: {
  client: ImportConversationsClient | null;
  connected: boolean;
  dispatch: Dispatch<FlowAction>;
  onSettled: (settled: {
    toSend: ConversationSelection[];
    items: ReadonlyArray<ImportConversationResultItem>;
    retry: boolean;
  }) => void;
}) {
  const { client, connected, dispatch, onSettled } = input;
  const runningRef = useRef(false);
  const attemptsRef = useRef(0);
  const stopperRef = useRef<AbortController | null>(null);
  const runImport = useCallback(
    async (run: {
      toSend: ConversationSelection[];
      sent: SentConversation[];
      newProjects: "create" | "skip";
      retry: boolean;
    }) => {
      // One run at a time, and only while the Host can hear it.
      if (!client || runningRef.current || !connected || run.toSend.length === 0) return;
      runningRef.current = true;
      attemptsRef.current += 1;
      const stopper = new AbortController();
      stopperRef.current = stopper;
      let items: ReadonlyArray<ImportConversationResultItem> = [];
      try {
        items = await runConversationImport({
          client,
          attempt: attemptsRef.current,
          toSend: run.toSend,
          sent: run.sent,
          newProjects: run.newProjects,
          stopSignal: stopper.signal,
          dispatch,
        });
      } finally {
        runningRef.current = false;
        if (stopperRef.current === stopper) stopperRef.current = null;
      }
      onSettled({ toSend: run.toSend, items, retry: run.retry });
    },
    [client, connected, dispatch, onSettled],
  );
  /** Asks the Host to stop the run in progress before its next conversation. */
  const stopRun = useCallback(() => {
    const stopper = stopperRef.current;
    if (!stopper || stopper.signal.aborted) return;
    stopper.abort();
    dispatch({ type: "stopRequested", attempt: attemptsRef.current });
  }, [dispatch]);
  return { runImport, runningRef, stopRun };
}

interface FooterProps {
  isCompact: boolean;
  onClose: () => void;
  onContinue: () => void;
}

function FoundFooter({
  isCompact,
  count,
  hasMore,
  canContinue,
  onContinue,
}: Omit<FooterProps, "onClose"> & { count: number; hasMore: boolean; canContinue: boolean }) {
  const { t } = useTranslation();
  const key = hasMore
    ? "importConversations.found.summaryOrMore"
    : "importConversations.found.summary";
  return (
    <FlowFooter isCompact={isCompact} summary={count > 0 ? t(key, { count }) : ""}>
      <Button
        variant="default"
        disabled={!canContinue}
        onPress={onContinue}
        testID="import-conversations-continue"
      >
        {t("importConversations.actions.continue")}
      </Button>
    </FlowFooter>
  );
}

function ChooseFooter({
  isCompact,
  count,
  tooMany,
  onContinue,
}: Omit<FooterProps, "onClose"> & { count: number; tooMany: boolean }) {
  const { t } = useTranslation();
  return (
    <FlowFooter
      isCompact={isCompact}
      summary={
        count > 0
          ? t("importConversations.choose.summary", { count })
          : t("importConversations.choose.summaryNone")
      }
    >
      <Button
        variant="default"
        disabled={count === 0 || tooMany}
        onPress={onContinue}
        testID="import-conversations-continue"
      >
        {t("importConversations.actions.continue")}
      </Button>
    </FlowFooter>
  );
}

function checkSummary(
  t: (key: string, options?: Record<string, unknown>) => string,
  input: { ready: boolean; failed: boolean; plan: ImportPlan | null },
): string {
  if (!input.ready) {
    return input.failed
      ? t("importConversations.check.failedShort")
      : t("importConversations.check.checking");
  }
  if (!input.plan || input.plan.conversationCount === 0) {
    return t("importConversations.check.summaryNone");
  }
  return t("importConversations.check.summary", {
    conversations: t("importConversations.count.conversations", {
      count: input.plan.conversationCount,
    }),
    projects: t("importConversations.count.projects", { count: input.plan.changes.length }),
  });
}

function CheckFooter({
  isCompact,
  ready,
  failed,
  plan,
  connected,
  onStart,
}: Pick<FooterProps, "isCompact"> & {
  ready: boolean;
  failed: boolean;
  plan: ImportPlan | null;
  connected: boolean;
  onStart: () => void;
}) {
  const { t } = useTranslation();
  const count = ready && plan ? plan.conversationCount : 0;
  return (
    <FlowFooter isCompact={isCompact} summary={checkSummary(t, { ready, failed, plan })}>
      <Button
        variant="default"
        disabled={count === 0 || !connected}
        onPress={onStart}
        testID="import-conversations-start"
      >
        {ready
          ? t("importConversations.check.bringIn", { count })
          : t("importConversations.check.bringInPending")}
      </Button>
    </FlowFooter>
  );
}

function RunFooter({
  isCompact,
  running,
  canStop,
  stopping,
  verified,
  total,
  onClose,
  onStop,
  onBringInMore,
}: Pick<FooterProps, "isCompact" | "onClose"> & {
  running: boolean;
  /** The Host can stop a run between conversations. */
  canStop: boolean;
  stopping: boolean;
  verified: number;
  total: number;
  onStop: () => void;
  onBringInMore: () => void;
}) {
  const { t } = useTranslation();
  if (running) {
    return (
      <FlowFooter isCompact={isCompact} summary={t("importConversations.run.footnote")}>
        {canStop ? (
          <Button
            variant="outline"
            disabled={stopping}
            onPress={onStop}
            testID="import-conversations-stop"
          >
            {stopping
              ? t("importConversations.run.stopping")
              : t("importConversations.actions.stop")}
          </Button>
        ) : null}
        <Button variant="outline" onPress={onClose} testID="import-conversations-run-in-background">
          {t("importConversations.actions.runInBackground")}
        </Button>
      </FlowFooter>
    );
  }
  return (
    <FlowFooter
      isCompact={isCompact}
      summary={t("importConversations.run.summary", { done: verified, total })}
    >
      <Button variant="outline" onPress={onBringInMore} testID="import-conversations-bring-in-more">
        {t("importConversations.actions.bringInMore")}
      </Button>
      <Button variant="default" onPress={onClose} testID="import-conversations-done">
        {t("importConversations.actions.done")}
      </Button>
    </FlowFooter>
  );
}

function SheetFooter(props: {
  step: FlowState["step"];
  isCompact: boolean;
  onClose: () => void;
  onContinue: () => void;
  found: Pick<ReturnType<typeof useFoundConversations>, "entries" | "hasMore" | "importableCount">;
  choice: Pick<ReturnType<typeof useChoice>, "chosenEntries" | "tooMany">;
  checkReady: boolean;
  checkFailed: boolean;
  plan: ImportPlan | null;
  connected: boolean;
  onStart: () => void;
  running: boolean;
  canStop: boolean;
  stopping: boolean;
  onStop: () => void;
  verified: number;
  total: number;
  onBringInMore: () => void;
}) {
  if (props.step === "found") {
    return (
      <FoundFooter
        isCompact={props.isCompact}
        count={props.found.entries.length}
        hasMore={props.found.hasMore}
        canContinue={props.found.importableCount > 0}
        onContinue={props.onContinue}
      />
    );
  }
  if (props.step === "choose") {
    return (
      <ChooseFooter
        isCompact={props.isCompact}
        count={props.choice.chosenEntries.length}
        tooMany={props.choice.tooMany}
        onContinue={props.onContinue}
      />
    );
  }
  if (props.step === "check") {
    return (
      <CheckFooter
        isCompact={props.isCompact}
        ready={props.checkReady}
        failed={props.checkFailed}
        plan={props.plan}
        connected={props.connected}
        onStart={props.onStart}
      />
    );
  }
  return (
    <RunFooter
      isCompact={props.isCompact}
      running={props.running}
      canStop={props.canStop}
      stopping={props.stopping}
      verified={props.verified}
      total={props.total}
      onClose={props.onClose}
      onStop={props.onStop}
      onBringInMore={props.onBringInMore}
    />
  );
}

function checkPendingText(
  t: (key: string, options?: Record<string, unknown>) => string,
  error: Error | null,
  connected: boolean,
): string {
  if (error) return t("importConversations.check.failed", { message: toErrorMessage(error) });
  // The check waits for the Host; say why instead of looking busy.
  return connected ? t("importConversations.check.checking") : t("importConversations.offline");
}

function CheckPending({
  error,
  connected,
  onRetry,
}: {
  error: Error | null;
  connected: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.checkStatus} testID="import-conversations-checking">
      <Text style={styles.statusText}>{checkPendingText(t, error, connected)}</Text>
      {error ? (
        <Button
          variant="ghost"
          size="sm"
          onPress={onRetry}
          testID="import-conversations-retry-check"
        >
          {t("common.actions.retry")}
        </Button>
      ) : null}
    </View>
  );
}

function useSheetHeader(step: FlowState["step"], onBack: () => void): SheetHeader {
  const { t } = useTranslation();
  return useMemo<SheetHeader>(
    () => ({
      title: t("importConversations.stepTitle", { step: STEP_NUMBER[step], total: STEP_COUNT }),
      progress: STEP_NUMBER[step] / STEP_COUNT,
      ...(step === "choose" || step === "check" ? { back: { onPress: onBack } } : {}),
    }),
    [onBack, step, t],
  );
}

function SideSheet({
  visible,
  sheet,
  onClose,
}: {
  visible: boolean;
  sheet: FlowState["sideSheet"];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const header = useMemo<SheetHeader>(
    () => ({
      title:
        sheet === "other-computer"
          ? t("importConversations.otherComputer.title")
          : t("importConversations.check.know.title"),
    }),
    [sheet, t],
  );
  const footer = useMemo(
    () => (
      <Button variant="default" onPress={onClose} testID="import-conversations-side-done">
        {t("importConversations.actions.done")}
      </Button>
    ),
    [onClose, t],
  );
  return (
    <AdaptiveModalSheet
      visible={visible && sheet !== null}
      onClose={onClose}
      header={header}
      footer={footer}
      testID="import-conversations-side-sheet"
    >
      {sheet === "other-computer" ? <OtherComputer /> : <WhatToKnow />}
    </AdaptiveModalSheet>
  );
}

/**
 * Bring in conversations, slice 1: what the Host's own Claude Code and Codex
 * folders hold. The Host finds them, plans the import for the Check step, and
 * imports and verifies exactly what that plan listed; nothing changes before
 * "Bring in" is pressed.
 */
export function ImportConversationsSheet({
  visible,
  client,
  serverId,
  onClose,
  onOpenThread,
  folderClient,
}: ImportConversationsSheetProps) {
  const [folderOpen, setFolderOpen] = useState(false);
  const isCompact = useIsCompactFormFactor();
  const queryClient = useQueryClient();
  const connected = useHostRuntimeIsConnected(serverId ?? "");
  const [state, dispatch] = useReducer(flowReducer, initialFlowState);
  // "Recent" is measured from when the owner started looking, not from each render.
  const [now, setNow] = useState(() => Date.now());
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  const found = useFoundConversations({ serverId, client, enabled: visible && connected });
  const choice = useChoice({ entries: found.entries, state, now });
  const {
    check,
    ready: checkReady,
    plan,
  } = useCheck({
    serverId,
    client,
    enabled: visible && connected && state.step === "check" && !choice.tooMany,
    selection: choice.selection,
    leaveOutNewProjects: state.leaveOutNewProjects,
  });

  const { cwdByKey, findKey } = found;
  const handleRunSettled = useCallback(
    async ({
      toSend,
      items,
      retry,
    }: {
      toSend: ConversationSelection[];
      items: ReadonlyArray<ImportConversationResultItem>;
      retry: boolean;
    }) => {
      void queryClient.invalidateQueries({ queryKey: findKey });
      const only = threadToOpenAfterRun({ toSend, items, retry });
      if (!only?.agentId || !visibleRef.current) return;
      const opened = await onOpenThread({
        id: only.agentId,
        cwd: cwdByKey.get(getSessionKey(only)) ?? "",
      });
      if (opened) {
        dispatch({ type: "reset" });
        onClose();
      }
    },
    [cwdByKey, findKey, onClose, onOpenThread, queryClient],
  );
  const canStop = useHostFeature(serverId, "conversationImportCancel");
  const { runImport, runningRef, stopRun } = useRunImport({
    client,
    connected,
    dispatch,
    onSettled: handleRunSettled,
  });

  useEffect(() => {
    if (visible) {
      setNow(Date.now());
      return;
    }
    // A run sent to the background keeps its place, so reopening shows how it went.
    if (runningRef.current) return;
    dispatch({ type: "reset" });
  }, [runningRef, visible]);

  const handleStartRun = useCallback(() => {
    if (!check.data || !checkReady) return;
    const dryRun: ImportConversationsResult = check.data;
    const toSend = planSelection(dryRun, state.leaveOutNewProjects, choice.selection);
    const planned = new Set(toSend.map(getSessionKey));
    const sent = toSent(dryRun.items.filter((item) => planned.has(getSessionKey(item))));
    void runImport({
      toSend,
      sent,
      newProjects: state.leaveOutNewProjects ? "skip" : "create",
      retry: false,
    });
  }, [check.data, checkReady, choice.selection, runImport, state.leaveOutNewProjects]);

  const summary = useMemo(
    () =>
      state.run && !state.run.running
        ? summarizeRun(state.run.results, state.run, cwdByKey)
        : EMPTY_SUMMARY,
    [cwdByKey, state.run],
  );

  const handleRetryFailed = useCallback(() => {
    if (!state.run) return;
    const toSend = retrySelection(state.run.results);
    const keys = new Set(toSend.map(getSessionKey));
    const sent = toSent(
      [...state.run.results.values()].filter((item) => keys.has(getSessionKey(item))),
    );
    void runImport({ toSend, sent, newProjects: state.run.newProjects, retry: true });
  }, [runImport, state.run]);

  const handleOpenProject = useCallback(
    async (project: RunProject) => {
      dispatch({ type: "openFailed", value: false });
      if (await onOpenThread({ id: project.agentId, cwd: project.cwd })) {
        dispatch({ type: "reset" });
        onClose();
      } else {
        dispatch({ type: "openFailed", value: true });
      }
    },
    [onClose, onOpenThread],
  );

  const { recentEntries, allGroups, pickedKeys } = choice;
  const handleModeChange = useCallback(
    (next: SelectionMode) =>
      dispatch({
        type: "mode",
        mode: next,
        recentKeys: recentEntries.map(getSessionKey),
        firstGroup: allGroups[0]?.key ?? null,
      }),
    [allGroups, recentEntries],
  );
  const handleToggleOpen = useCallback((key: string) => dispatch({ type: "toggleOpen", key }), []);
  const handleToggleGroup = useCallback(
    (group: ProjectGroup) =>
      dispatch({ type: "picked", keys: toggleGroupPicked(group, pickedKeys) }),
    [pickedKeys],
  );
  const handleToggleEntry = useCallback(
    (key: string) => dispatch({ type: "picked", keys: toggleEntryPicked(key, pickedKeys) }),
    [pickedKeys],
  );
  const handleSearch = useCallback((value: string) => dispatch({ type: "search", value }), []);
  const handleLeaveOut = useCallback(
    (value: boolean) => dispatch({ type: "leaveOutNewProjects", value }),
    [],
  );
  const handleBringInMore = useCallback(() => {
    dispatch({ type: "reset" });
    setNow(Date.now());
    void queryClient.invalidateQueries({ queryKey: findKey });
  }, [findKey, queryClient]);
  const handleBack = useCallback(() => dispatch({ type: "back" }), []);
  const handleContinue = useCallback(() => dispatch({ type: "continue" }), []);
  const handleOpenWhatToKnow = useCallback(
    () => dispatch({ type: "sideSheet", sheet: "what-to-know" }),
    [],
  );
  // A host that reads a named folder offers that; otherwise the note that this is not built yet.
  const handleOpenOtherComputer = useCallback(() => {
    if (folderClient?.supportsHostConversationSources()) setFolderOpen(true);
    else dispatch({ type: "sideSheet", sheet: "other-computer" });
  }, [folderClient]);
  const handleCloseFolder = useCallback(() => setFolderOpen(false), []);
  const handleCloseSideSheet = useCallback(() => dispatch({ type: "sideSheet", sheet: null }), []);
  const refetchFound = found.found.refetch;
  const handleRetryFind = useCallback(() => void refetchFound(), [refetchFound]);
  const refetchCheck = check.refetch;
  const handleRetryCheck = useCallback(() => void refetchCheck(), [refetchCheck]);

  const hosts = useHosts();
  const importableHosts = useMemo(() => filterImportableConversationHosts(hosts), [hosts]);
  const hostLabel = useMemo(
    () => hosts.find((host) => host.serverId === serverId)?.label ?? serverId ?? "",
    [hosts, serverId],
  );

  const header = useSheetHeader(state.step, handleBack);
  const footer = useMemo(
    () => (
      <SheetFooter
        step={state.step}
        isCompact={isCompact}
        onClose={onClose}
        onContinue={handleContinue}
        found={found}
        choice={choice}
        checkReady={checkReady}
        checkFailed={check.isError}
        plan={plan}
        connected={connected}
        onStart={handleStartRun}
        running={state.run?.running ?? false}
        canStop={canStop}
        stopping={state.run?.stopping ?? false}
        onStop={stopRun}
        verified={summary.verified}
        total={state.run?.results.size ?? 0}
        onBringInMore={handleBringInMore}
      />
    ),
    [
      canStop,
      check.isError,
      checkReady,
      choice,
      connected,
      found,
      handleBringInMore,
      handleContinue,
      handleStartRun,
      isCompact,
      onClose,
      plan,
      state.run?.results.size,
      state.run?.running,
      state.run?.stopping,
      stopRun,
      state.step,
      summary.verified,
    ],
  );

  return (
    <>
      <AdaptiveModalSheet
        compactFullScreen
        visible={visible}
        onClose={onClose}
        header={header}
        footer={footer}
        testID="import-conversations-sheet"
        desktopMaxWidth={720}
        desktopHeight="85%"
        snapPoints={SHEET_SNAP_POINTS}
      >
        {state.step === "found" ? (
          <FoundStep
            serverId={serverId}
            status={resolveFoundStatus(Boolean(client), connected, found.found)}
            hostLabel={hostLabel}
            nameHost={importableHosts.length > 1}
            programs={found.programs}
            leftOut={found.leftOut}
            errorRows={found.errorRows}
            onRetry={handleRetryFind}
            onOtherComputer={handleOpenOtherComputer}
          />
        ) : null}
        {state.step === "choose" ? (
          <ChooseStep
            serverId={serverId}
            mode={choice.mode}
            onModeChange={handleModeChange}
            recentCount={recentEntries.length}
            totalCount={found.importableCount}
            hasMore={found.hasMore}
            chosenGroups={choice.chosenGroups}
            chosenCount={choice.chosenEntries.length}
            pickGroups={choice.pickGroups}
            pickedKeys={pickedKeys}
            search={state.search}
            isSearching={choice.debouncedSearch.trim().length > 0}
            onSearchChange={handleSearch}
            openGroupKey={state.openGroupKey}
            onToggleOpen={handleToggleOpen}
            onToggleGroup={handleToggleGroup}
            onToggleEntry={handleToggleEntry}
            leftOut={found.leftOut}
          />
        ) : null}
        {state.step === "check" && checkReady && plan ? (
          <CheckStep
            serverId={serverId}
            isCompact={isCompact}
            programs={found.programs}
            plan={plan}
            leaveOutNewProjects={state.leaveOutNewProjects}
            onDecideNewProjects={handleLeaveOut}
            onOpenWhatToKnow={handleOpenWhatToKnow}
          />
        ) : null}
        {state.step === "check" && !checkReady ? (
          <CheckPending
            error={check.isError ? check.error : null}
            connected={connected}
            onRetry={handleRetryCheck}
          />
        ) : null}
        {state.step === "run" && state.run ? (
          <RunStep
            total={state.run.total}
            done={state.run.done}
            running={state.run.running}
            summary={summary}
            connected={connected}
            openFailed={state.openFailed}
            onRetryFailed={handleRetryFailed}
            onOpenProject={handleOpenProject}
          />
        ) : null}
      </AdaptiveModalSheet>
      <SideSheet visible={visible} sheet={state.sideSheet} onClose={handleCloseSideSheet} />
      <FolderImportSheet
        visible={visible && folderOpen}
        client={folderClient}
        onClose={handleCloseFolder}
      />
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[4],
  },
  footerCompact: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: theme.spacing[2],
  },
  footerSummary: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  // The primary action sits last in the row; stacked, that puts it on top.
  footerActionsCompact: {
    flexDirection: "column-reverse",
    alignItems: "stretch",
  },
  checkStatus: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  statusText: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
