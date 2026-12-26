import { useCallback, useEffect, useMemo, useState } from "react";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import type { AgentModelDefinition, ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { ProviderCliUpdate } from "@getpaseo/protocol/messages";
import { useHosts, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useMaintenanceTask } from "@/execution-installation/use-maintenance-task";
import { buildCliUpgradePrompt } from "@/provider-selection/cli-upgrade-prompt";
import { i18n } from "@/i18n/i18next";
import { usePublishPromptRow, type PromptRow } from "@/open-questions/prompt-rows";
import storage from "@/storage/app-storage";
import {
  acknowledgedReleaseModelIds,
  formatReleaseNoticeTitle,
  newModelIds,
  releaseModels,
  shouldSurfaceHarnessNotice,
} from "./model-upgrades";
import { ModelUpgradeReview } from "./model-upgrade-review";

const HOUR = 3600000;
const lastCheck = new Map<string, number>();

export function ModelReleaseNotices() {
  const hosts = useHosts();
  return (
    <>
      {hosts.map((host) => (
        <HostCatalog
          key={host.serverId}
          serverId={host.serverId}
          label={host.label}
          several={hosts.length > 1}
        />
      ))}
    </>
  );
}

function HostCatalog({
  serverId,
  label,
  several,
}: {
  serverId: string;
  label: string;
  /** More than one computer is listed, so each notice's line names its own. */
  several: boolean;
}) {
  const connected = useHostRuntimeIsConnected(serverId);
  const { config } = useDaemonConfig(serverId);
  const { entries, refresh, supportsSnapshot } = useProvidersSnapshot(serverId, { cwd: null });
  const groups = useMemo(() => {
    const grouped = new Map<string, ProviderSnapshotEntry[]>();
    if (!config || !connected) return grouped;
    for (const entry of entries ?? []) {
      if (!entry.enabled || entry.status !== "ready") continue;
      const provider = resolveProviderType(entry.provider, config.providers);
      const accounts = grouped.get(provider) ?? [];
      accounts.push(entry);
      grouped.set(provider, accounts);
    }
    return grouped;
  }, [entries, config, connected]);

  useEffect(() => {
    if (!connected || !supportsSnapshot || !entries?.length) return;
    const check = () => {
      const now = Date.now();
      const due = entries.filter(
        (entry) =>
          entry.enabled &&
          entry.status !== "loading" &&
          now -
            Math.max(
              Date.parse(entry.fetchedAt ?? "") || 0,
              lastCheck.get(serverId + "/" + entry.provider) ?? 0,
            ) >=
            HOUR,
      );
      if (!due.length) return;
      for (const entry of due) lastCheck.set(serverId + "/" + entry.provider, now);
      void refresh(due.map((entry) => entry.provider)).catch(() => {
        // Keep prior observations. The next check retries failed providers.
      });
    };
    check();
    const timer = setInterval(check, 60000);
    return () => clearInterval(timer);
  }, [entries, refresh, connected, supportsSnapshot, serverId]);

  return (
    <>
      {[...groups].map(([provider, accounts]) => {
        const group = config?.sharedProviderPreferences?.providers[provider];
        const models = releaseModels(accounts);
        const harnessUpdate = accounts.find((entry) =>
          shouldSurfaceHarnessNotice(entry.cliUpdate),
        )?.cliUpdate;
        return (
          <ProviderNotices
            key={provider}
            serverId={serverId}
            label={label}
            several={several}
            provider={provider}
            models={models}
            harnessUpdate={harnessUpdate}
            configured={(group?.workflows ?? []).map(
              (profile) => profile.model ?? group?.defaults.model,
            )}
          />
        );
      })}
    </>
  );
}

function ProviderNotices({
  serverId,
  label,
  several,
  provider,
  models,
  harnessUpdate,
  configured,
}: {
  serverId: string;
  label: string;
  several: boolean;
  provider: string;
  models: AgentModelDefinition[];
  harnessUpdate?: ProviderCliUpdate;
  configured: (string | undefined)[];
}) {
  return (
    <>
      {harnessUpdate ? (
        <HarnessUpdateNotice
          serverId={serverId}
          label={label}
          several={several}
          provider={provider}
          update={harnessUpdate}
        />
      ) : null}
      {models.length ? (
        <ReleaseNotice
          serverId={serverId}
          label={label}
          several={several}
          provider={provider}
          models={models}
          configured={configured}
        />
      ) : null}
    </>
  );
}

function HarnessUpdateNotice({
  serverId,
  label,
  several,
  provider,
  update,
}: {
  serverId: string;
  label: string;
  several: boolean;
  provider: string;
  update: ProviderCliUpdate;
}) {
  const key = "harness-updates.v1/" + serverId + "/" + provider;
  const targetVersion =
    update.latestVersion ?? update.affectedModels[0]?.minimumVersion ?? update.installedVersion;
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const prepareTask = useMaintenanceTask();

  useEffect(() => {
    let active = true;
    void storage
      .getItem(key)
      .then((value) => {
        if (!active) return;
        setDismissedVersion(value);
        setLoaded(true);
        return;
      })
      .catch(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [key]);

  const upgrade = useCallback(() => {
    prepareTask(buildCliUpgradePrompt(update, label), { inActiveProject: true });
  }, [prepareTask, update, label]);

  const dismiss = useCallback(() => {
    setDismissedVersion(targetVersion);
    void storage.setItem(key, targetVersion).catch(() => setDismissedVersion(dismissedVersion));
  }, [dismissedVersion, key, targetVersion]);

  const shown = loaded && dismissedVersion !== targetVersion;
  const latest = update.latestVersion;
  const row = useMemo<PromptRow | null>(
    () =>
      shown
        ? {
            key: "prompt:agent-tool/" + serverId + "/" + provider,
            stamp: targetVersion,
            tag: i18n.t("sidebar.questions.prompts.agentToolTag"),
            line: i18n.t(
              `sidebar.questions.prompts.${latest ? "agentToolVersion" : "agentTool"}${several ? "On" : ""}`,
              { tool: update.cli, to: latest, computer: label },
            ),
            detail: i18n.t("sidebar.questions.prompts.agentToolDetail", {
              from: update.installedVersion,
              computer: label,
            }),
            openLabel: i18n.t("sidebar.questions.prompts.upgrade"),
            onOpen: upgrade,
            dismissLabel: i18n.t("sidebar.questions.prompts.dismiss"),
            onDismiss: dismiss,
          }
        : null,
    [dismiss, label, latest, provider, serverId, several, shown, targetVersion, update, upgrade],
  );
  usePublishPromptRow(row);
  return null;
}

function ReleaseNotice({
  serverId,
  label,
  several,
  provider,
  models,
  configured,
}: {
  serverId: string;
  label: string;
  several: boolean;
  provider: string;
  models: AgentModelDefinition[];
  configured: (string | undefined)[];
}) {
  const key = "model-releases.v1/" + serverId + "/" + provider;
  const [known, setKnown] = useState<string[] | null>(null);
  const [review, setReview] = useState(false);
  const catalog = JSON.stringify(models.map((model) => model.id).sort());
  const saved = JSON.stringify(configured);
  useEffect(() => {
    let active = true;
    void storage
      .getItem(key)
      .then(async (value) => {
        if (!active) return;
        if (value) {
          const ids: unknown = JSON.parse(value);
          if (Array.isArray(ids)) setKnown(ids);
          return;
        }
        const ids: string[] = JSON.parse(catalog);
        const candidates = newModelIds(undefined, ids, JSON.parse(saved));
        const baseline = ids.filter((id) => !candidates.includes(id));
        await storage.setItem(key, JSON.stringify(baseline));
        if (active) setKnown(baseline);
        return;
      })
      .catch(() => {
        /* Storage may be disabled. Settings still offers a manual review. */
      });
    return () => {
      active = false;
    };
  }, [key, catalog, saved]);
  const additions = useMemo(
    () => models.filter((model) => known && !known.includes(model.id)),
    [known, models],
  );
  const openReview = useCallback(() => setReview(true), []);
  const closeReview = useCallback(() => setReview(false), []);
  const dismiss = useCallback(() => {
    const ids = [...new Set([...(known ?? []), ...additions.map((model) => model.id)])];
    setKnown(ids);
    void storage.setItem(key, JSON.stringify(ids)).catch(() => setKnown(known));
  }, [known, key, additions]);
  const acknowledgeModel = useCallback(
    (modelId: string) => {
      const acknowledged = acknowledgedReleaseModelIds(modelId, additions);
      const ids = [...new Set([...(known ?? []), ...acknowledged])];
      setKnown(ids);
      void storage.setItem(key, JSON.stringify(ids)).catch(() => setKnown(known));
    },
    [known, key, additions],
  );
  const additionIds = useMemo(() => additions.map((model) => model.id), [additions]);
  const noticeTitle = useMemo(() => formatReleaseNoticeTitle(additions), [additions]);
  const hasAdditions = additions.length > 0;
  const row = useMemo<PromptRow | null>(
    () =>
      hasAdditions
        ? {
            key: "prompt:new-models/" + serverId + "/" + provider,
            stamp: [...additionIds].sort().join("|"),
            tag: i18n.t("sidebar.questions.prompts.modelsTag"),
            line: i18n.t(`sidebar.questions.prompts.${several ? "modelsOn" : "models"}`, {
              models: noticeTitle,
              computer: label,
            }),
            detail: i18n.t("sidebar.questions.prompts.modelsDetail", { computer: label }),
            openLabel: i18n.t("sidebar.questions.prompts.review"),
            onOpen: openReview,
            dismissLabel: i18n.t("sidebar.questions.prompts.dismiss"),
            onDismiss: dismiss,
          }
        : null,
    [
      additionIds,
      dismiss,
      hasAdditions,
      label,
      noticeTitle,
      openReview,
      provider,
      serverId,
      several,
    ],
  );
  usePublishPromptRow(row);
  if (!review) return null;
  return (
    <ModelUpgradeReview
      serverId={serverId}
      provider={provider}
      initialModel={additions[0]?.id}
      newModelIds={additionIds}
      onApplied={acknowledgeModel}
      onDismissModel={acknowledgeModel}
      remainingNoticeCount={additions.length}
      onClose={closeReview}
    />
  );
}
