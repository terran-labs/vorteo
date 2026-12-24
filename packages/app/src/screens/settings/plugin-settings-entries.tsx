import { createContext, useContext, useMemo } from "react";
import { View } from "react-native";
import { useRouter } from "expo-router";
import { useInstalledPlugins } from "@/plugins/registry";
import { useHostFeatureMap } from "@/runtime/host-features";
import { useHosts } from "@/runtime/host-runtime";
import { SettingsDetailRow } from "@/components/settings/detail-row";
import { buildPluginSettingsRoute, pluginProviderId } from "@/plugins/settings/routes";
import type { InstalledPlugin } from "@/plugins/types";
import { getPane, getSection } from "@/settings-catalog/catalog";
import type { ResolvedSettingsEntry } from "./settings-scroll-page";

interface PluginEntry extends ResolvedSettingsEntry {
  serverId: string;
  providerId: string | null;
  open: () => void;
}

type ScreenSource = Pick<
  InstalledPlugin,
  "serverId" | "id" | "settingsScreens" | "i18n" | "locale"
>;

export function pluginSettingsEntries({
  plugins,
  hosts,
  supported,
  push,
}: {
  plugins: readonly ScreenSource[];
  hosts: readonly { serverId: string; label: string }[];
  supported: ReadonlyMap<string, boolean>;
  push: (route: ReturnType<typeof buildPluginSettingsRoute>) => void;
}): PluginEntry[] {
  const entries: PluginEntry[] = [];
  for (const plugin of plugins) {
    const { serverId, id, settingsScreens } = plugin;
    if (!settingsScreens.length || !supported.get(serverId)) continue;
    const host = hosts.find((item) => item.serverId === serverId);
    if (!host) continue;
    const providerId = pluginProviderId(id);
    const pane = getPane(providerId ? "accounts.providers" : "plugins.plugins")!;
    const owner = (providerId ?? id).replace(
      /(^|[-_])(\w)/g,
      (_, separator: string, letter: string) => (separator ? " " : "") + letter.toUpperCase(),
    );
    const context = [getSection(pane.section).label, pane.label, owner, host.label];
    for (const screen of settingsScreens) {
      const route = buildPluginSettingsRoute(serverId, id, screen.id);
      entries.push({
        id: `plugin:${encodeURIComponent(serverId)}:${id}:${screen.id}`,
        serverId,
        providerId,
        section: pane.section,
        pane: pane.id,
        scope: "environment",
        label: plugin.i18n.resolve(screen.title, plugin.locale),
        context,
        breadcrumb: [pane.label, owner, host.label].join(" › "),
        open: () => push(route),
      });
    }
  }
  return entries;
}

/** The settings screens of loaded plugins, for every connected host that can show them. */
export function usePluginSettingsEntries(): readonly PluginEntry[] {
  const router = useRouter();
  const hosts = useHosts();
  const plugins = useInstalledPlugins();
  const serverIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const supported = useHostFeatureMap(serverIds, "pluginSettings");
  return useMemo(
    () => pluginSettingsEntries({ plugins, hosts, supported, push: (route) => router.push(route) }),
    [hosts, plugins, router, supported],
  );
}

/**
 * Settings screens supplied by an enclosing screen that already lists them; without one, each card
 * reads the loaded plugins itself.
 */
export const PluginSettingsEntriesContext = createContext<readonly PluginEntry[] | null>(null);

/** A provider's plugin settings screens, as rows inside its card. */
export function ProviderSettingsRows(props: { providerId: string; serverId?: string }) {
  const supplied = useContext(PluginSettingsEntriesContext);
  if (supplied) return <ProviderSettingsRowList {...props} entries={supplied} />;
  return <LoadedProviderSettingsRows {...props} />;
}

function LoadedProviderSettingsRows(props: { providerId: string; serverId?: string }) {
  return <ProviderSettingsRowList {...props} entries={usePluginSettingsEntries()} />;
}

export function ProviderSettingsRowList({
  providerId,
  serverId,
  entries,
}: {
  providerId: string;
  serverId?: string;
  entries: readonly PluginEntry[];
}) {
  return entries.map((entry) => {
    if (
      entry.providerId !== providerId ||
      (serverId !== undefined && entry.serverId !== serverId)
    ) {
      return null;
    }
    return (
      <View key={entry.id}>
        <SettingsDetailRow label={entry.label} onPress={entry.open} testID={entry.id} />
      </View>
    );
  });
}
