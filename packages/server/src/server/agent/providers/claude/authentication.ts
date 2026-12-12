import { claudeConfigDir } from "./project-dir.js";
import { readClaudeSetupToken } from "./setup-token-runtime.js";
import { claudeSignInMode } from "./sign-in-mode.js";
import { readClaudeOAuthGrant } from "../../../execution-installation/accounts/claude-oauth-storage.js";
import type { recoverClaudeOAuthGrant } from "../../../execution-installation/accounts/claude-oauth-recovery.js";
import { z } from "zod";
import { execCommand } from "../../../../utils/spawn.js";
import {
  createProviderEnvSpec,
  createProviderEnv,
  type ProviderRuntimeSettings,
} from "../../provider-launch-config.js";

const AuthStatusSchema = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string().optional(),
  apiProvider: z.string().optional(),
});
const SignedOutCommandSchema = z.object({ code: z.literal(1), stdout: z.string() });

const authenticationMessages = {
  SIGN_IN_REQUIRED:
    "Claude is not connected. Connect your subscription in Providers settings, then refresh the provider.",
  CHECK_FAILED:
    "Could not verify Claude authentication. Check the connection in Providers settings, then refresh the provider.",
  HOST_CREDENTIAL_UNAVAILABLE:
    "This Claude account is signed in, but the Host cannot load its current credential. " +
    (process.platform === "darwin"
      ? "Check the Host LaunchAgent’s HOME and Keychain search list, then refresh the provider."
      : "Check the Host’s access to the Claude account directory, then refresh the provider."),
};

export class ClaudeAuthenticationError extends Error {
  constructor(
    readonly code: keyof typeof authenticationMessages,
    readonly hostGrantExpiresAt?: number,
  ) {
    super(authenticationMessages[code]);
  }
}

/** `claude auth status` takes about 0.1s idle; the limit only matters on a loaded machine. */
const AUTH_STATUS_TIMEOUT_MS = 15_000;

/** execFile kills a child that exceeds its timeout and reports it without an exit code. */
function isTimedOut(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { killed?: unknown }).killed === true &&
    (error as { code?: unknown }).code == null
  );
}

interface AuthenticationCheck {
  executable: string;
  args: string[];
  runtimeSettings?: ProviderRuntimeSettings;
  signal?: AbortSignal;
  run?: typeof execCommand;
  readGrant?: typeof readClaudeOAuthGrant;
  recoverGrant?: typeof recoverClaudeOAuthGrant;
  now?: () => number;
}

const recoveries = new Map<string, ReturnType<typeof recoverClaudeOAuthGrant>>();

function recoverGrant(
  configDir: string,
  recover: typeof recoverClaudeOAuthGrant,
): ReturnType<typeof recoverClaudeOAuthGrant> {
  let pending = recoveries.get(configDir);
  if (!pending) {
    pending = recover(configDir).finally(() => recoveries.delete(configDir));
    recoveries.set(configDir, pending);
  }
  return pending;
}

async function requireFullSignIn(input: AuthenticationCheck, configDir: string): Promise<void> {
  const readGrant = input.readGrant ?? readClaudeOAuthGrant;
  const now = input.now ?? Date.now;
  let grant;
  try {
    grant = await readGrant(configDir);
  } catch {
    throw new ClaudeAuthenticationError("CHECK_FAILED");
  }
  // A grant that still holds its refresh token is renewable by the CLI itself as it starts.
  // Refusing it left the CLI, the only refresher outside coordinator custody, never started, so
  // an idle account's sign-in could never renew (2026-11-12). Access-only copies, in custody on
  // the Host and on Dev, carry no refresh token and still need a live access token.
  if (grant?.hasRefreshToken && grant.expiresAt !== null) return;
  if (!grant || grant.expiresAt === null || grant.expiresAt <= now()) {
    let hostGrantExpiresAt;
    try {
      // History discovery imports this module but does not need installation recovery dependencies.
      hostGrantExpiresAt = await recoverGrant(
        configDir,
        input.recoverGrant ??
          (async (directory) =>
            (
              await import("../../../execution-installation/accounts/claude-oauth-recovery.js")
            ).recoverClaudeOAuthGrant(directory)),
      );
    } catch {
      // Recovery errors can contain transport details. Only the reread decides availability.
    }
    try {
      grant = await readGrant(configDir);
    } catch {
      throw new ClaudeAuthenticationError("CHECK_FAILED");
    }
    const checkedAt = now();
    if (!grant || grant.expiresAt === null || grant.expiresAt <= checkedAt) {
      if (typeof hostGrantExpiresAt === "number" && hostGrantExpiresAt > checkedAt)
        throw new ClaudeAuthenticationError("HOST_CREDENTIAL_UNAVAILABLE", hostGrantExpiresAt);
      throw new ClaudeAuthenticationError("SIGN_IN_REQUIRED");
    }
  }
}

/** Use the CLI's effective auth configuration, including API keys and cloud providers. */
export async function requireClaudeAuthentication(input: AuthenticationCheck): Promise<void> {
  const run = input.run ?? execCommand;
  const env = createProviderEnv({ runtimeSettings: input.runtimeSettings });
  if (claudeSignInMode(env) === "full") {
    await requireFullSignIn(input, claudeConfigDir(env));
    return;
  }
  const credential = await readClaudeSetupToken(env);
  if (credential) return;
  const args = [...input.args];
  args.push("auth", "status");
  let stdout: string;
  let commandSucceeded = true;
  const options = {
    ...createProviderEnvSpec({ runtimeSettings: input.runtimeSettings }),
    timeout: AUTH_STATUS_TIMEOUT_MS,
    // This read-only probe has no session to preserve; cancellation must end its writer.
    killSignal: "SIGKILL" as const,
    maxBuffer: 64 * 1024,
    signal: input.signal,
  };
  try {
    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = await run(input.executable, args, options);
    } catch (error) {
      // A slow CLI start under heavy load is not an authentication failure: retry a timed
      // out check once. A cancelled check or any other failure is not retried.
      if (!isTimedOut(error) || input.signal?.aborted) throw error;
      result = await run(input.executable, args, options);
    }
    stdout = result.stdout;
  } catch (error) {
    // The CLI returns JSON with exit status 1 when signed out.
    const signedOut = SignedOutCommandSchema.safeParse(error);
    if (!signedOut.success) throw new ClaudeAuthenticationError("CHECK_FAILED");
    stdout = signedOut.data.stdout;
    commandSucceeded = false;
  }

  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new ClaudeAuthenticationError("CHECK_FAILED");
  }
  const status = AuthStatusSchema.safeParse(value);
  if (!status.success) throw new ClaudeAuthenticationError("CHECK_FAILED");
  if (!status.data.loggedIn) throw new ClaudeAuthenticationError("SIGN_IN_REQUIRED");
  if (!commandSucceeded) throw new ClaudeAuthenticationError("CHECK_FAILED");
}
