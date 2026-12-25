import { useRef } from "react";
import {
  installationDefaultServerId,
  readExecutionInstallation,
} from "@/execution-installation/policy";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHosts } from "@/runtime/host-runtime";
import { useVortonUpdate } from "@/vorton-updates/use-update";
import { useInstallationSettings } from "@/execution-installation/settings";
import {
  primaryConnectionAvailability,
  useAutomaticPrimary,
  usePrimaryConnection,
  type AutomaticPrimaryState,
} from "@/execution-installation/primary-connection";
import { useDaemonPrimaryConnection } from "@/hooks/use-daemon-primary-connection";
import { currentHostCredentialError } from "@/provider-usage/connection-action";
import { useProviderUsage } from "@/provider-usage/use-provider-usage";
import { useFactoryServerIds } from "@/screens/factory/overview-sources";
import { providersNeedingAttention } from "../shared-providers-model";
import { useProviderDetection } from "../use-provider-detection";
import { useSlowShells } from "./use-slow-shells";
import type { HealthCard, HealthCardHost } from "@/execution-installation/health-cards";
import type { SystemHealthItem } from "./health-model";

/**
 * The System Health rows. Installation items come in from the caller, which already holds the
 * installation state; this module adds the provider, primary connection, slow shell and update
 * rows. The Health list publishes those extra rows to `health-extras` for the sidebar button.
 */

/** One row of the health list: the problem, where it stands now, and where its fix lives. */
export interface AttentionItem {
  id: string;
  label: string;
  /** The current status, shown under the problem. */
  hint: string;
  pane: string;
  /** Catalog entry whose row Fix lands on, when one row owns the fix. */
  settingId?: string;
  /** The request card Fix opens, expanding the section that holds it. */
  card?: HealthCard;
  cardHost?: HealthCardHost;
  /** The card needs owner access; Fix asks to unlock first. */
  needsUnlock?: boolean;
  /** The card opens as a sheet; Fix reveals it without scrolling the page. */
  cardInSheet?: boolean;
}

const NO_ENVIRONMENTS: never[] = [];

function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * Failing providers that are on. One the owner never enabled and the Host cannot use is off.
 * While settings are locked the shared provider settings cannot load, so this answers with no
 * rows instead of waiting forever; the list says what unlocking would add.
 */
function useProviderAttentionItems(locked: boolean): AttentionItem[] | null {
  const hosts = useHosts();
  const serverId = installationDefaultServerId(readExecutionInstallation()) ?? hosts[0]?.serverId;
  const { entries, isLoading, error: providerError } = useProvidersSnapshot(serverId ?? null);
  const signedOut = useSignedOut(locked ? null : (serverId ?? null));
  const shared = useInstallationSettings();
  const detection = useProviderDetection(shared.installation?.environments ?? NO_ENVIRONMENTS);
  // Null until the first answer; afterwards a refetch keeps the last answer on screen.
  const previous = useRef<AttentionItem[] | null>(null);
  if (!serverId || locked) return [];
  const waitingForSettings = shared.installation && !shared.data && !shared.error;
  const waitingForProviders = !entries && isLoading && !providerError;
  if (waitingForSettings || waitingForProviders) return previous.current;

  const items = providersNeedingAttention({
    entries: entries ?? [],
    serverId,
    definitions: shared.data?.settings?.providerDefinitions,
    sources: detection,
  }).map((entry) => ({
    id: `account:${entry.provider}`,
    label: `${entry.label ?? entry.provider} account`,
    hint:
      entry.hostCredentialUnavailable &&
      !currentHostCredentialError(entry, signedOut.has(entry.provider))
        ? "Check this account’s sign-in in Providers."
        : (entry.error ?? "Cannot start agents."),
    pane: "accounts.providers",
  }));
  previous.current = items;
  return items;
}

const PRIMARY_MISSING: AttentionItem = {
  id: "primary-connection",
  label: "Choose a primary connection for system threads",
  hint: "Not chosen. The Optimizer and Factory wait until you choose one in Providers.",
  pane: "accounts.providers",
};
const PRIMARY_UNAVAILABLE: AttentionItem = {
  ...PRIMARY_MISSING,
  label: "Primary connection for system threads",
  hint: "Unavailable. It is off, signed out, not ready or not connected on the Host or where Factory runs, so system threads there wait.",
};
const AUTOMATIC_NONE: AttentionItem = {
  ...PRIMARY_MISSING,
  id: "automatic-primary",
  label: "No account can run system threads",
  hint: "Sign in to a provider in Providers.",
};

/** Local provider ids whose usage reading asks for a new sign-in or finds no credentials. */
function useSignedOut(serverId: string | null): Set<string> {
  const { view } = useProviderUsage(serverId, { enabled: Boolean(serverId) });
  const providers = view.kind === "ready" ? view.payload.providers : [];
  return new Set(
    providers
      .filter((usage) => usage.authRecovery || usage.credentialsMissing)
      .map((usage) => usage.providerId),
  );
}

type Availability = ReturnType<typeof primaryConnectionAvailability>;

/**
 * With no primary chosen, Automatic runs system threads where it is supported, so the only
 * problem is that no account can; an older Host or coordinator still asks for a choice. A chosen
 * primary is never replaced by Automatic, so it must be usable.
 */
function primaryAttention(
  primary: { loaded: boolean; primary: object | null | undefined },
  automatic: AutomaticPrimaryState,
  availability: () => Availability,
): AttentionItem | null {
  if (!primary.loaded) return null;
  if (!primary.primary) {
    if (!automatic.supported) return PRIMARY_MISSING;
    return automatic.current === null ? AUTOMATIC_NONE : null;
  }
  return availability() === "unavailable" ? PRIMARY_UNAVAILABLE : null;
}

/**
 * The installation's primary connection, checked where system threads run: the Host for the
 * Optimizer, plus each environment with a running Factory. Each launches from its own copy.
 */
function useSharedPrimaryItem(): AttentionItem | null {
  const installation = readExecutionInstallation();
  const environments = installation?.environments ?? NO_ENVIRONMENTS;
  const shared = usePrimaryConnection();
  const settings = useInstallationSettings(shared.supported);
  const detection = useProviderDetection(environments);
  const hostId = environments.find((environment) => environment.kind === "host")?.serverId;
  const devId = environments.find((environment) => environment.kind === "container")?.serverId;
  const hostSignedOut = useSignedOut(shared.loaded ? (hostId ?? null) : null);
  const devSignedOut = useSignedOut(shared.loaded ? (devId ?? null) : null);
  const factories = useFactoryServerIds(shared.loaded);
  const required = environments
    .filter((environment) => environment.kind === "host" || factories.has(environment.serverId))
    .map((environment) => environment.serverId);
  return primaryAttention(shared, shared.automatic, () =>
    primaryConnectionAvailability({
      primary: shared.primary!,
      definitions: settings.data?.settings?.providerDefinitions ?? [],
      exclusions: settings.data?.settings?.resourceExclusions,
      required,
      sources: detection,
      signedOut: new Map([
        [hostId ?? "", hostSignedOut],
        [devId ?? "", devSignedOut],
      ]),
    }),
  );
}

/** A standalone daemon names its provider directly, so it reads as a one-environment catalog. */
function useStandalonePrimaryItem(): AttentionItem | null {
  const hosts = useHosts();
  const serverId = readExecutionInstallation() ? null : (hosts[0]?.serverId ?? null);
  const standalone = useDaemonPrimaryConnection(serverId);
  const local = useProvidersSnapshot(standalone.supported ? serverId : null);
  const signedOut = useSignedOut(standalone.loaded ? serverId : null);
  const automatic = useAutomaticPrimary(standalone.supported ? serverId : null);
  const provider = standalone.primary?.provider ?? "";
  return primaryAttention(standalone, automatic, () =>
    primaryConnectionAvailability({
      primary: { providerId: provider },
      definitions: [
        {
          id: provider,
          providerType: provider,
          bindings: { [serverId ?? ""]: provider },
          policy: {},
        },
      ],
      required: serverId ? [serverId] : [],
      sources: [{ serverId: serverId ?? "", entries: local.entries }],
      signedOut: new Map([[serverId ?? "", signedOut]]),
    }),
  );
}

/**
 * Says when no account can run system threads under Automatic, asks for a primary connection
 * where Automatic is not supported yet, and asks for another one while the chosen one cannot
 * run anywhere. A chosen primary is never switched for the owner. Silent until settings load.
 */
function usePrimaryConnectionItem(): AttentionItem | null {
  const shared = useSharedPrimaryItem();
  const standalone = useStandalonePrimaryItem();
  return shared ?? standalone;
}

/** Installation items as Health rows. */
export function installationHealthRows(items: readonly SystemHealthItem[]): AttentionItem[] {
  return items.map((item) => ({
    id: item.id,
    label: item.label,
    hint: item.status,
    pane: item.pane,
    settingId: item.settingId,
    card: item.card,
    cardHost: item.cardHost,
    needsUnlock: item.needsUnlock,
    cardInSheet: item.cardInSheet,
  }));
}

/**
 * Every Health row, or null while the first provider answer is pending. `locked` skips rows that
 * need owner access to know.
 */
export function useSystemHealthRows({
  installationItems,
  locked,
}: {
  installationItems: readonly SystemHealthItem[];
  locked: boolean;
}): AttentionItem[] | null {
  const update = useVortonUpdate();
  const providerItems = useProviderAttentionItems(locked);
  const primaryItem = usePrimaryConnectionItem();
  const slowShells = useSlowShells();
  const items: AttentionItem[] = primaryItem ? [primaryItem] : [];
  items.push(...installationHealthRows(installationItems));
  const installation = readExecutionInstallation("constraints");
  const hasLegacyDev = (installation?.environments ?? NO_ENVIRONMENTS).some(
    (environment) => environment.kind === "container",
  );
  if (hasLegacyDev) {
    items.push({
      id: "legacy-dev-migration",
      label: "Legacy Dev container",
      hint: "Move conversations to Home and remove the legacy Dev container.",
      pane: "environments.environments",
    });
  }
  items.push(
    ...slowShells.map((shell) => ({
      id: `slow-shell:${shell.id}`,
      label: `Slow shell on ${shell.label}`,
      hint: shell.warning,
      pane: "environments.environments",
    })),
  );
  const status = update.data?.status;
  if (status === "available" || status === "diverged") {
    items.push({
      id: "update",
      label: "Vorteo update",
      hint: `Available: ${pluralize(update.data?.incomingCommits ?? 0, "new commit")} in ${
        update.data?.latestRelease ?? "main"
      }.`,
      pane: "system.overview",
      settingId: "maintenance.updates.vorteo",
    });
  }
  return providerItems ? [...items, ...providerItems] : null;
}
