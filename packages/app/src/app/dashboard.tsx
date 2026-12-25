import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { router } from "expo-router";
import type { DashboardSample } from "@getpaseo/protocol/messages";
import { DASHBOARD_SCOPE_MAX_HOURS } from "@getpaseo/protocol/validation/client";
import { PageLayout } from "@/components/page-layout";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { Button } from "@/components/ui/button";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  getHostRuntimeStore,
  useHosts,
  useHostRuntimeSnapshot,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useShallow } from "zustand/react/shallow";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import { useFetchQuery } from "@/data/query";
import { fetchAuthorizedDashboardHistory } from "@/screens/dashboard/cache";
import {
  getNewsletterSource,
  selectNewsletterSource,
  type NewsletterSource,
} from "@/screens/dashboard/newsletter";
import {
  installationHostServerId,
  readExecutionInstallation,
} from "@/execution-installation/policy";
import { DashboardScopeControls } from "@/screens/dashboard/scope-controls";
import {
  dashboardAuthorizationIdentity,
  dashboardDirectoryReady,
  dashboardScope,
  effectiveDashboardScopeSelection,
  isDashboardThreadActive,
  isDashboardWorkspaceActive,
  scopedDashboardHistoryKey,
  UNSCOPED_DASHBOARD,
} from "@/screens/dashboard/scope";
import { combineDashboardSources, sharedMetricIdentity } from "@/screens/dashboard/combined";
import { useDashboardSources, type DashboardEnvironment } from "@/screens/dashboard/use-dashboard";
import { getDashboardWindow } from "@/screens/dashboard/history";
import { dashboardRangeDays, type DashboardRange } from "@/screens/dashboard/projects";
import {
  DashboardMetrics,
  type DashboardMetricsProps,
} from "@/screens/dashboard/dashboard-metrics";
import { DashboardAttention } from "@/screens/dashboard/attention";
import { DashboardToolbar, useDashboardProjectNames } from "@/screens/dashboard/toolbar";
import { pollingInterval } from "@/runtime/polling";

/**
 * Content width needed to hold the title and the four filters (up to about 760 px) on one header
 * row. Narrower pages show the filters in a fixed row under the title.
 */
const HEADER_FILTERS_MIN_WIDTH = 960;

/** Filters shared by every dashboard view. */
type ViewFilters = Pick<DashboardMetricsProps, "range" | "project" | "setProject" | "query">;

function leaveDashboard() {
  if (router.canGoBack()) router.back();
  else router.replace("/");
}

function CombinedDashboard({
  environments,
  newsletterSource,
  filters,
}: {
  environments: DashboardEnvironment[];
  newsletterSource: NewsletterSource | null;
  filters: ViewFilters;
}) {
  const combined = combineDashboardSources(environments);
  const days = dashboardRangeDays(filters.range, combined.samples);
  const sources = [
    {
      id: "@combined",
      label: "All environments",
      samples: combined.samples,
      coverage: combined.coverage,
    },
    ...environments.flatMap(({ serverId, label, samples }) => {
      const shared = combined.sharedByServer.get(serverId);
      if (!shared) return [];
      return [
        {
          id: serverId,
          label,
          samples,
          includes: (key: string) => shared.has(sharedMetricIdentity(key) ?? ""),
        },
      ];
    }),
  ];
  return (
    <DashboardMetrics
      {...filters}
      sources={sources}
      vitalSamples={combined.samples}
      vitalCoverage={combined.coverage}
      days={days}
      newsletterSource={newsletterSource}
      footnote={
        "Workflow totals use observations from the same UTC hour" +
        (combined.latestObservedAt
          ? ", most recently " + new Date(combined.latestObservedAt).toLocaleString()
          : "") +
        ". A project registered in both environments counts once in each. Lighter bars show " +
        "partial environment coverage. Choose an environment to filter by top-level thread or thread."
      }
    />
  );
}

function IndividualDashboard({
  environment,
  filters,
}: {
  environment: DashboardEnvironment;
  filters: ViewFilters;
}) {
  const { serverId, label, samples } = environment;
  const newsletterSource = getNewsletterSource(toNewsletterEnvironment(environment));
  const latest = getDashboardWindow(samples, 1).latest;
  const count = useSessionStore((state) => {
    const session = state.sessions[serverId];
    return session?.hasHydratedWorkspaces ? session.workspaces.size : null;
  });
  const showCount = !latest && count !== null && environment.availability === "unsupported";
  const sources = useMemo(() => [{ id: serverId, label, samples }], [serverId, label, samples]);
  return (
    <>
      {showCount && (
        <Text style={styles.label}>{count.toLocaleString()} workspaces in this session</Text>
      )}
      <DashboardMetrics
        {...filters}
        sources={sources}
        vitalSamples={samples}
        days={dashboardRangeDays(filters.range, samples)}
        newsletterSource={newsletterSource}
      />
    </>
  );
}

function ScopedEnvironmentDashboard({
  environment,
  snapshot,
  filters,
}: {
  environment: DashboardEnvironment;
  snapshot: HostRuntimeSnapshot;
  filters: ViewFilters;
}) {
  const { serverId } = environment;
  const [selection, setSelection] = useState(UNSCOPED_DASHBOARD);
  // "All" asks for every scoped hour the daemon keeps; the scoped history is its own dataset.
  const hours =
    filters.range === "all"
      ? DASHBOARD_SCOPE_MAX_HOURS
      : Math.min(Number(filters.range) * 24, DASHBOARD_SCOPE_MAX_HOURS);
  const client = snapshot.client;
  const online = environment.availability === "available" && Boolean(client);
  useDirectoryDemand(online ? serverId : null);
  const directory = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      if (!session) return undefined;
      const { workspaces, agents, hasHydratedWorkspaces, hasHydratedAgents } = session;
      return { workspaces, agents, hasHydratedWorkspaces, hasHydratedAgents };
    }),
  );
  const ready = dashboardDirectoryReady(directory) && snapshot.agentDirectoryStatus === "ready";
  const effective = useMemo(() => {
    if (online && !ready) return UNSCOPED_DASHBOARD;
    return effectiveDashboardScopeSelection(selection, directory, online);
  }, [selection, directory, online, ready]);
  useEffect(() => {
    if (online && ready && effective !== selection) {
      setSelection((current) => (current === selection ? effective : current));
    }
  }, [online, ready, effective, selection]);
  const chooseWorkspace = useCallback(
    (id: string | null) => {
      if (!online || !ready) return;
      if (id !== null && !isDashboardWorkspaceActive(directory?.workspaces.get(id))) return;
      setSelection({ workspaceId: id, thread: null });
    },
    [directory, online, ready],
  );
  const chooseThread = useCallback(
    (id: string | null) => {
      if (!online || !ready) return;
      const { workspaceId } = effective;
      const agent = id === null ? undefined : directory?.agents.get(id);
      if (id !== null && !isDashboardThreadActive(agent, workspaceId, directory)) return;
      setSelection({
        workspaceId,
        thread: id === null ? null : { id, workspaceId: agent?.workspaceId ?? null },
      });
    },
    [directory, effective, online, ready],
  );
  const scope = dashboardScope(effective.workspaceId, effective.thread?.id ?? null);
  const query = useFetchQuery({
    dataShape: "value",
    queryKey: scopedDashboardHistoryKey(snapshot, scope, hours),
    enabled: online && scope !== null,
    gcTime: 5 * 60_000,
    staleTimeMs: 60_000,
    refetchInterval: pollingInterval({ activeMs: 60_000, idleMs: 300_000 }),
    retry: false,
    queryFn: async () => {
      const current = getHostRuntimeStore().getSnapshot(serverId);
      const currentDirectory = useSessionStore.getState().sessions[serverId];
      if (
        !client ||
        !scope ||
        !current ||
        current.client !== client ||
        current.connectionStatus !== "online" ||
        current.authFailureReason ||
        current.authorizationGeneration !== snapshot.authorizationGeneration ||
        current.connectionEpoch !== snapshot.connectionEpoch ||
        current.agentDirectoryStatus !== "ready" ||
        effectiveDashboardScopeSelection(effective, currentDirectory, true) !== effective
      ) {
        throw new Error("The dashboard scope is no longer available.");
      }
      return fetchAuthorizedDashboardHistory(() =>
        client.getDashboardScopedMetrics({ scope, hours }),
      );
    },
  });
  return (
    <>
      <DashboardScopeControls
        directory={directory}
        online={online}
        ready={ready}
        workspaceId={effective.workspaceId}
        threadId={effective.thread?.id ?? null}
        chooseWorkspace={chooseWorkspace}
        chooseThread={chooseThread}
      />
      {scope ? (
        <ScopedMetrics
          query={query}
          online={online}
          filters={filters}
          sourceId={JSON.stringify([environment.serverId, scope.kind, scope.id])}
          label={environment.label}
        />
      ) : (
        <IndividualDashboard environment={environment} filters={filters} />
      )}
    </>
  );
}

const EMPTY_SAMPLES: readonly DashboardSample[] = [];

function ScopedMetrics({
  query,
  online,
  filters,
  sourceId,
  label,
}: {
  query: ReturnType<
    typeof useFetchQuery<Awaited<ReturnType<typeof fetchAuthorizedDashboardHistory>>>
  >;
  online: boolean;
  filters: ViewFilters;
  sourceId: string;
  label: string;
}) {
  const { data, refetch, isError, isPending, isFetching } = query;
  const retry = useCallback(() => void refetch(), [refetch]);
  const samples = data?.access === "granted" ? data.samples : EMPTY_SAMPLES;
  const sources = useMemo(() => [{ id: sourceId, label, samples }], [sourceId, label, samples]);
  const days = dashboardRangeDays(filters.range, samples);
  let status: string | undefined;
  if (data?.access === "denied") status = "Dashboard access denied";
  else if (!online) status = "Environment offline";
  else if (isError) status = "Could not refresh scoped dashboard data";
  else if (isPending) status = "Loading observations...";
  else if (!samples.length) status = "No observations for this scope and time range";
  const latest = getDashboardWindow(samples, days).latest;
  return (
    <>
      {status && <Text style={styles.label}>{status}</Text>}
      {latest && (
        <Text style={styles.label}>
          Latest scoped observation · {new Date(latest.at).toLocaleString()}
        </Text>
      )}
      {online && isError && (
        <Button variant="outline" style={styles.retry} onPress={retry} loading={isFetching}>
          Retry
        </Button>
      )}
      {samples.length > 0 && (
        <DashboardMetrics
          {...filters}
          sources={sources}
          vitalSamples={samples}
          days={days}
          newsletterSource={null}
        />
      )}
    </>
  );
}

function EnvironmentDetails({
  environment,
  filters,
}: {
  environment: DashboardEnvironment;
  filters: ViewFilters;
}) {
  const snapshot = useHostRuntimeSnapshot(environment.serverId);
  const supported = useSessionStore(
    (state) =>
      state.sessions[environment.serverId]?.serverInfo?.features?.dashboardScopedMetrics === true,
  );
  if (
    snapshot &&
    !snapshot.authFailureReason &&
    supported &&
    environment.query.data?.access === "granted"
  ) {
    return (
      <ScopedEnvironmentDashboard
        key={JSON.stringify(dashboardAuthorizationIdentity(snapshot))}
        environment={environment}
        snapshot={snapshot}
        filters={filters}
      />
    );
  }
  return (
    <>
      {environment.availability === "available" && !supported && (
        <Text style={styles.label}>
          Workspace and thread filters need a newer environment version
        </Text>
      )}
      <IndividualDashboard environment={environment} filters={filters} />
    </>
  );
}

function toNewsletterEnvironment(environment: DashboardEnvironment) {
  const { serverId, label, samples, availability, query } = environment;
  return { serverId, label, samples, online: availability === "available" && !query.isError };
}

function Dashboard() {
  const environments = useDashboardSources(useHosts());
  const newsletterSource = selectNewsletterSource(
    environments.map(toNewsletterEnvironment),
    installationHostServerId(readExecutionInstallation()),
  );
  const [environmentId, setEnvironmentId] = useState<string | null>(null);
  const [range, setRange] = useState<DashboardRange>("1");
  const [project, setProject] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const selected = environments.find(({ serverId }) => serverId === environmentId);
  const projectNames = useDashboardProjectNames(environments, Boolean(newsletterSource));
  const compact = useIsCompactFormFactor();
  // The header holds the filters beside the title only when the page, not the window, is wide
  // enough; an open sidebar or long labels otherwise push them into the fixed row below.
  const [pageWidth, setPageWidth] = useState(0);
  const measurePage = useCallback(
    (event: LayoutChangeEvent) => setPageWidth(event.nativeEvent.layout.width),
    [],
  );
  const inHeader = !compact && pageWidth >= HEADER_FILTERS_MIN_WIDTH;
  // JSON keeps labels with tabs or newlines intact while giving the toolbar a stable value.
  const environmentNames = JSON.stringify(
    environments.map(({ serverId, label }) => [serverId, label]),
  );
  const selectedId = selected?.serverId ?? null;
  const toolbar = useMemo(
    () =>
      environmentNames !== "[]" ? (
        <DashboardToolbar
          compact={!inHeader}
          environments={environmentNames}
          environmentId={selectedId}
          chooseEnvironment={setEnvironmentId}
          projects={projectNames}
          project={project}
          chooseProject={setProject}
          range={range}
          chooseRange={setRange}
          query={query}
          changeQuery={setQuery}
        />
      ) : null,
    [inHeader, environmentNames, selectedId, projectNames, project, range, query],
  );
  const filters = useMemo(() => ({ range, project, setProject, query }), [range, project, query]);
  return (
    <PageLayout
      title="Dashboard"
      wide
      headerTitle
      onBack={leaveDashboard}
      actions={inHeader ? toolbar : undefined}
      fixedHeader={inHeader ? undefined : toolbar}
    >
      {environments.length === 0 ? (
        <Text style={styles.label}>Connect an environment to view its dashboard.</Text>
      ) : (
        <View style={styles.page} onLayout={measurePage}>
          <DashboardAttention environments={environments} />
          {selected ? (
            <EnvironmentDetails key={selected.serverId} environment={selected} filters={filters} />
          ) : (
            <CombinedDashboard
              environments={environments}
              newsletterSource={newsletterSource}
              filters={filters}
            />
          )}
        </View>
      )}
    </PageLayout>
  );
}

export default function DashboardRoute() {
  return (
    <HostRouteBootstrapBoundary>
      <Dashboard />
    </HostRouteBootstrapBoundary>
  );
}

const styles = StyleSheet.create((theme) => ({
  page: { gap: theme.spacing[3], paddingBottom: theme.spacing[8] },
  label: { color: theme.colors.foregroundMuted },
  retry: { alignSelf: "flex-start" },
}));
