import type { FactoryBuilderSession } from "./providers/codex/factory-boundary.js";
import type { Logger } from "pino";
import type { FactoryHomePort } from "../execution-installation/factory-home.js";
import type { DaemonConfigStore } from "../daemon-config-store.js";
import { resolveFactoryCodexAccount } from "../execution-installation/accounts/codex-signin-consumer.js";
import { findDefaultCodexBinary } from "./providers/codex-app-server-agent.js";

import {
  ProviderSnapshotManager,
  type ProviderSnapshotManagerOptions,
} from "./provider-snapshot-manager.js";
import { OpenCodeBridge } from "./providers/opencode/bridge.js";
import type { PaseoToolCatalog } from "./tools/types.js";

export interface AgentProviderRuntime {
  snapshotManager: ProviderSnapshotManager;
  setPaseoToolCatalog(catalog: Pick<PaseoToolCatalog, "tools"> | null): void;
  shutdown(): Promise<void>;
}

interface CreateAgentProviderRuntimeOptions {
  paseoHome: string;
  logger: Logger;
  snapshotManager: Omit<ProviderSnapshotManagerOptions, "logger" | "openCodeBridge" | "paseoHome">;
}

export function factoryAccountRouting(
  installation: Pick<FactoryHomePort, "environment"> | null,
  store: DaemonConfigStore,
  paseoHome: string,
  serverId: string,
  selectBuilderBinary?: (
    session: FactoryBuilderSession,
    providerId: string,
    accountKey: string,
  ) => Promise<string | null>,
) {
  const resolveAccount: NonNullable<
    ProviderSnapshotManagerOptions["resolveFactoryManagedCodexAccount"]
  > = async (providerId, builder) =>
    installation?.environment === "host"
      ? resolveFactoryCodexAccount(store, paseoHome, serverId, providerId, async (key) => {
          const selected = builder && (await selectBuilderBinary?.(builder, providerId, key));
          return selected ?? findDefaultCodexBinary();
        })
      : null;
  return {
    snapshotOptions: { resolveFactoryManagedCodexAccount: resolveAccount },
    async managedBuilderAccount(provider: string) {
      return (await resolveAccount(provider))?.accountKey ?? null;
    },
  };
}

export async function createAgentProviderRuntime(
  options: CreateAgentProviderRuntimeOptions,
): Promise<AgentProviderRuntime> {
  const configuredPort =
    options.snapshotManager.runtimeSettings?.opencode?.env?.PASEO_OPENCODE_BRIDGE_PORT;
  const port = configuredPort === undefined ? undefined : Number(configuredPort);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
    throw new Error("PASEO_OPENCODE_BRIDGE_PORT must be an integer between 1 and 65535");
  const bridge = new OpenCodeBridge({ paseoHome: options.paseoHome, logger: options.logger, port });
  try {
    await bridge.start();
    const snapshotManager = new ProviderSnapshotManager({
      ...options.snapshotManager,
      logger: options.logger.child({ module: "provider-snapshot-manager" }),
      openCodeBridge: bridge,
      paseoHome: options.paseoHome,
    });
    let shutdownPromise: Promise<void> | null = null;
    return {
      snapshotManager,
      setPaseoToolCatalog: (catalog) => bridge.setManifestCatalog(catalog),
      shutdown: () => {
        shutdownPromise ??= shutdownProviderRuntime(snapshotManager, bridge);
        return shutdownPromise;
      },
    };
  } catch (error) {
    await bridge.close().catch(() => undefined);
    throw error;
  }
}

async function shutdownProviderRuntime(
  snapshotManager: ProviderSnapshotManager,
  bridge: OpenCodeBridge,
): Promise<void> {
  try {
    await snapshotManager.shutdown();
  } finally {
    await bridge.close();
  }
}
