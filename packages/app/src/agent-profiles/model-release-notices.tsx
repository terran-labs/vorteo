import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import type { AgentModelDefinition, ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { useHosts, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import storage from "@/storage/app-storage";
import { settingsStyles } from "@/styles/settings";
import { Button } from "@/components/ui/button";
import { newModelIds, releaseModels } from "./model-upgrades";
import { ModelUpgradeReview } from "./model-upgrade-review";

const HOUR = 3600000;
const lastCheck = new Map<string, number>();

export function ModelReleaseNotices() {
  const hosts = useHosts();
  return (
    <>
      {hosts.map((host) => (
        <HostCatalog key={host.serverId} serverId={host.serverId} label={host.label} />
      ))}
    </>
  );
}

function HostCatalog({ serverId, label }: { serverId: string; label: string }) {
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
        if (!models.length) return null;
        return (
          <ReleaseNotice
            key={provider}
            serverId={serverId}
            label={label}
            provider={provider}
            models={models}
            configured={(group?.workflows ?? []).map(
              (profile) => profile.model ?? group?.defaults.model,
            )}
          />
        );
      })}
    </>
  );
}

function ReleaseNotice({
  serverId,
  label,
  provider,
  models,
  configured,
}: {
  serverId: string;
  label: string;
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
  const additions = models.filter((model) => known && !known.includes(model.id));
  const openReview = useCallback(() => setReview(true), []);
  const closeReview = useCallback(() => setReview(false), []);
  const dismiss = useCallback(() => {
    const ids = [...new Set([...(known ?? []), ...additions.map((model) => model.id)])];
    setKnown(ids);
    void storage.setItem(key, JSON.stringify(ids)).catch(() => setKnown(known));
  }, [known, key, additions]);
  if (!additions.length && !review) return null;
  return (
    <View style={styles.notice}>
      <View>
        <Text style={settingsStyles.rowTitle} numberOfLines={2}>
          {additions[0]?.label}
          {additions.length > 1 ? " +" + (additions.length - 1) : ""}
        </Text>
        <Text style={settingsStyles.rowHint} numberOfLines={1}>
          Available on {label}
        </Text>
      </View>
      <View style={styles.actions}>
        <Button size="sm" variant="outline" onPress={openReview}>
          Review
        </Button>
        <Button size="sm" variant="ghost" onPress={dismiss}>
          Dismiss
        </Button>
      </View>
      {review ? (
        <ModelUpgradeReview
          serverId={serverId}
          provider={provider}
          initialModel={additions[0]?.id}
          onClose={closeReview}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  notice: {
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  actions: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
}));
