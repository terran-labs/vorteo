import { readFileSync } from "node:fs";
import { z } from "zod";
import { InstallationProfilesAdmissionSchema } from "@getpaseo/protocol/execution-installation";
import type { MutableDaemonConfig, SharedProviderPreferences } from "@getpaseo/protocol/messages";
import type { ProfileLibrary } from "@getpaseo/protocol/agent-profile";
import { installationClientOriginAllowed } from "../client-origin.js";

const ClientConfigSchema = z.object({
  origin: z.url(),
  token: z.string().min(1),
  kind: z.enum(["host-agent", "container-agent"]),
});
type InstallationBinding = NonNullable<SharedProviderPreferences["installation"]>;

export interface InstallationProfileReader {
  read(binding: InstallationBinding): Promise<AdmittedProfiles>;
}

/** Admission as read; `profileLibrary` is absent from coordinators that predate it. */
export type AdmittedProfiles = SharedProviderPreferences & { profileLibrary?: ProfileLibrary };

/**
 * Daemon settings for one launch. COMPAT(profileLibrary): `profileLibrary` is held in memory
 * only. Never write it to the daemon config file: an older daemon refuses unknown keys there.
 */
// KNOWN-LIMITATION(daemon-library-in-memory): the daemon fetches the list with admission on each
// launch and keeps it only for that launch, and daemons outside an installation have no list;
// accepted because an older daemon refuses unknown keys in config.json, so a rollback must never
// find one there; to close: once rollback past this release is unsupported, cache it in a separate
// file the daemon owns.
export type AdmittedProfileConfig = MutableDaemonConfig & { profileLibrary?: ProfileLibrary };

export class InstallationProfileAdmissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstallationProfileAdmissionError";
  }
}

export function createInstallationProfileReader(
  configFile: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): InstallationProfileReader {
  // This path is supplied by the daemon launcher, never by an RPC or profile definition.
  const config = configFile
    ? ClientConfigSchema.parse(JSON.parse(readFileSync(configFile, "utf8")))
    : null;
  if (config && !installationClientOriginAllowed(config.origin, config.kind, env))
    throw new InstallationProfileAdmissionError(
      "Installation admission requires a fixed HTTPS, loopback or gate route origin.",
    );
  return {
    async read(binding) {
      if (!config)
        throw new InstallationProfileAdmissionError(
          "The daemon launcher must configure VORTEO_INSTALLATION_CLIENT_CONFIG before launching installation profiles.",
        );
      const environment = config.kind === "host-agent" ? "host" : "container";
      if (binding.environment !== environment)
        throw new InstallationProfileAdmissionError(
          "Installation profile environment does not match the daemon launcher.",
        );
      const url = new URL("/api/installation/profiles/admission", config.origin);
      url.searchParams.set("profileLibrary", "1");
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${config.token}` },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok)
        throw new InstallationProfileAdmissionError(
          `Installation profile admission is unavailable (${response.status}).`,
        );
      const admission = InstallationProfilesAdmissionSchema.parse(await response.json());
      if (
        admission.installationId !== binding.installationId ||
        admission.serverId !== binding.serverId ||
        admission.environment !== binding.environment
      )
        throw new InstallationProfileAdmissionError(
          "Installation profile admission returned a different installation or environment.",
        );
      if (admission.preferences.revision < binding.revision)
        throw new InstallationProfileAdmissionError(
          "Installation profile admission returned a stale revision.",
        );
      return {
        ...admission.preferences,
        installation: { ...binding, revision: admission.preferences.revision },
        ...(admission.profileLibrary ? { profileLibrary: admission.profileLibrary } : {}),
      };
    },
  };
}

let defaultReader: InstallationProfileReader | undefined;
let lastAdmittedLibrary: ProfileLibrary | undefined;

/**
 * The list the last admission carried, for callers that only hold the stored settings, which
 * never contain it. In memory only, and unset until this daemon's first admission.
 */
export function lastAdmittedProfileLibrary(): ProfileLibrary | undefined {
  return lastAdmittedLibrary;
}

export async function readInstallationProfileConfig(
  settings: MutableDaemonConfig,
  reader?: InstallationProfileReader,
): Promise<AdmittedProfileConfig> {
  const binding = settings.sharedProviderPreferences?.installation;
  if (!binding) {
    if (process.env.VORTEO_INSTALLATION_CLIENT_CONFIG)
      throw new InstallationProfileAdmissionError("Installation profile migration is incomplete.");
    return settings;
  }
  if (!reader) {
    defaultReader ??= createInstallationProfileReader(
      process.env.VORTEO_INSTALLATION_CLIENT_CONFIG,
    );
    reader = defaultReader;
  }
  const { profileLibrary, ...preferences } = await reader.read(binding);
  lastAdmittedLibrary = profileLibrary;
  return {
    ...settings,
    sharedProviderPreferences: preferences,
    ...(profileLibrary ? { profileLibrary } : {}),
  };
}
