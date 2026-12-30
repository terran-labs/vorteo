import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

/**
 * The daemon's sharing switch (docs/sharing.md, "Running it"): one optional private
 * file in the daemon home, read once at start. It sits beside the sharing store, so it
 * is outside Git and outside every guest-writable mount, like the rest of the home.
 *
 * It is a file of its own, not a section of `config.json`, because an invalid
 * `config.json` stops the daemon and an invalid sharing file must not: the answer to
 * anything wrong here is sharing off and one warning.
 *
 * It never holds the gateway credential. The daemon keeps only its SHA-256; the
 * credential lives with the gateway.
 */

export const SHARING_CONFIG_FILE = path.join("sharing", "config.json");
const DEFAULT_SOCKET_FILE = path.join("sharing", "gateway-link.sock");
const CONFIG_BYTES_LIMIT = 16 * 1024;
// The kernel's limit on a Unix socket path is 104 bytes on macOS and 108 on Linux,
// counting the terminator.
const SOCKET_PATH_BYTES_LIMIT = 103;

export const SharingConfigSchema = z
  .object({
    enabled: z.boolean(),
    /** The Google OAuth client ID. Public; the gateway holds the matching secret. */
    googleClientId: z.string().min(1).max(256).optional(),
    /** Lower case hex SHA-256 of the gateway credential, never the credential. */
    gatewayCredentialHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    /**
     * The share gateway's public origin, the same value as its
     * `VORTEO_SHARE_PUBLIC_ORIGIN`. The daemon only reports it to the owner's
     * interface, which writes invitation links with it.
     */
    publicOrigin: z.string().min(1).max(256).optional(),
    link: z
      .object({
        /** Absolute path of the Unix socket the gateway dials. Default: inside the home. */
        socketPath: z.string().min(1).max(1024).optional(),
        /**
         * Lets the socket's group connect (mode 0660 where the default is 0600), for a
         * gateway under its own account. The directory holding the socket decides which
         * group that is. The credential in `link.hello` is still required.
         */
        groupAccess: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Sharing switched on, with everything the daemon side needs. */
export interface SharingConfig {
  googleClientId: string;
  gatewayCredentialHash: string;
  linkSocketPath: string;
  linkSocketMode: number;
  /** Null when the file does not name it; invitation links then cannot be written. */
  publicOrigin: string | null;
}

interface WarnLogger {
  warn(fields: object, message: string): void;
}

/**
 * The sharing configuration, or null when sharing is off: no file, `enabled` false, or
 * a file that cannot be trusted or understood. Never throws.
 */
export async function loadSharingConfig(
  paseoHome: string,
  logger: WarnLogger,
): Promise<SharingConfig | null> {
  const filePath = path.join(paseoHome, SHARING_CONFIG_FILE);
  try {
    const text = await readPrivateConfig(filePath);
    if (text === null) return null;
    const parsed = SharingConfigSchema.parse(JSON.parse(text));
    if (!parsed.enabled) return null;
    return enabledConfig(parsed, paseoHome);
  } catch (error) {
    // Only the kind of failure is logged. The file's contents are deployment details.
    const reason = error instanceof SharingConfigError ? error.message : nameOf(error);
    logger.warn({ file: filePath, reason }, "Sharing is off: its configuration is not usable");
    return null;
  }
}

class SharingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SharingConfigError";
  }
}

/** Null when there is no file. Throws for a file another account could have written. */
async function readPrivateConfig(filePath: string): Promise<string | null> {
  let stats;
  try {
    stats = await lstat(filePath);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  if (!stats.isFile()) throw new SharingConfigError("not a regular file");
  if (stats.size > CONFIG_BYTES_LIMIT) throw new SharingConfigError("too large");
  if (process.platform !== "win32") {
    const ownUid = process.getuid?.();
    if (ownUid !== undefined && stats.uid !== ownUid)
      throw new SharingConfigError("owned by another account");
    // Whoever can write this file chooses who Google sign-ins are accepted for.
    if ((stats.mode & 0o022) !== 0) throw new SharingConfigError("writable by group or others");
  }
  return readFile(filePath, "utf8");
}

function enabledConfig(
  parsed: z.infer<typeof SharingConfigSchema>,
  paseoHome: string,
): SharingConfig {
  const { googleClientId, gatewayCredentialHash, link } = parsed;
  if (googleClientId === undefined) throw new SharingConfigError("googleClientId is missing");
  // Without it any local process could present itself as the gateway.
  if (gatewayCredentialHash === undefined)
    throw new SharingConfigError("gatewayCredentialHash is missing");
  const linkSocketPath = link?.socketPath ?? path.join(paseoHome, DEFAULT_SOCKET_FILE);
  // The gateway's WebSocket library reads a colon as the end of the socket path.
  if (!path.isAbsolute(linkSocketPath) || linkSocketPath.includes(":"))
    throw new SharingConfigError("link.socketPath is not an absolute path without colons");
  if (Buffer.byteLength(linkSocketPath, "utf8") > SOCKET_PATH_BYTES_LIMIT)
    throw new SharingConfigError("the link socket path is too long for a Unix socket");
  return {
    googleClientId,
    gatewayCredentialHash,
    linkSocketPath,
    linkSocketMode: link?.groupAccess === true ? 0o660 : 0o600,
    publicOrigin: parsed.publicOrigin === undefined ? null : httpsOrigin(parsed.publicOrigin),
  };
}

/**
 * An HTTPS origin and nothing more. A link written from anything else would send the
 * invitation token somewhere other than the gateway's own invitation page.
 */
function httpsOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SharingConfigError("publicOrigin is not a URL");
  }
  if (url.protocol !== "https:" || url.origin !== value)
    throw new SharingConfigError("publicOrigin is not an https origin without a path");
  return value;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}
