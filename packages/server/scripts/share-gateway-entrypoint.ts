import {
  readGatewayProcessConfig,
  startGatewayProcess,
} from "../src/server/sharing/gateway/gateway-process.js";

/**
 * Process entry for the share gateway (docs/sharing.md, "Running it"). Run it under its
 * own account, never the daemon's: it faces the public hostname and must not be able to
 * read the daemon home. Configuration comes from VORTEO_SHARE_* environment variables;
 * with a secret missing it exits before listening.
 */
function log(message: string, fields: Readonly<Record<string, string | number>> = {}): void {
  process.stderr.write(`${JSON.stringify({ time: Date.now(), msg: message, ...fields })}\n`);
}

async function main(): Promise<void> {
  const gateway = await startGatewayProcess(await readGatewayProcessConfig(process.env), log);
  const stop = () => {
    void gateway.close().finally(() => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

main().catch((error: unknown) => {
  // The message of a configuration error names settings, never their values. Any other
  // error is reduced to its name.
  const isConfigError = error instanceof Error && error.name.endsWith("ConfigError");
  log(isConfigError ? (error as Error).message : "Share gateway failed to start", {
    error: error instanceof Error ? error.name : "unknown",
  });
  process.exit(1);
});
