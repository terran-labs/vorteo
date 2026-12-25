import { randomUUID } from "node:crypto";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { Page } from "@playwright/test";
import { connectDaemonClient } from "./daemon-client-loader";
import { buildCreateAgentPreferences, buildSeededHost } from "./daemon-registry";
import { type IsolatedHostDaemonOptions, startIsolatedHostDaemon } from "./isolated-host-daemon";

export interface OwnerHost {
  serverId: string;
  client: DaemonClient;
  close(): Promise<void>;
}

/**
 * A host with a password, and a page that opens as its owner's app. Hosts run account sign-ins
 * only for that app, so the shared test host, which has no password, refuses them.
 * Use it with `metroTest`, whose pages start without the shared host.
 */
export async function openOwnerHost(
  page: Page,
  config: NonNullable<IsolatedHostDaemonOptions["config"]>,
): Promise<OwnerHost> {
  const password = randomUUID();
  const serverId = `srv_owner_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const daemon = await startIsolatedHostDaemon(serverId, {
    config,
    environment: { NODE_ENV: "development", PASEO_PASSWORD: password },
  });
  try {
    const client = await connectDaemonClient<DaemonClient>({
      clientIdPrefix: "owner-host",
      port: daemon.port,
      password,
    });
    const host = buildSeededHost({
      serverId,
      endpoint: `127.0.0.1:${daemon.port}`,
      nowIso: new Date().toISOString(),
    });
    await page.route(/:6767\b/, (route) => route.abort());
    await page.routeWebSocket(/:6767\b/, async (webSocket) => {
      await webSocket.close({ code: 1008, reason: "Blocked developer daemon during e2e." });
    });
    await page.addInitScript(
      ({ seededHost, preferences }) => {
        localStorage.setItem("@paseo:e2e", "1");
        localStorage.setItem("@paseo:daemon-registry", JSON.stringify([seededHost]));
        localStorage.setItem("@paseo:create-agent-preferences", JSON.stringify(preferences));
        localStorage.setItem(
          "@paseo:onboarding",
          JSON.stringify({ completedAt: new Date(0).toISOString() }),
        );
      },
      { seededHost: { ...host, password }, preferences: buildCreateAgentPreferences() },
    );
    return {
      serverId,
      client,
      close: async () => {
        await client.close().catch(() => undefined);
        await daemon.close();
      },
    };
  } catch (error) {
    await daemon.close();
    throw error;
  }
}
