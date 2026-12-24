import { isWeb } from "@/constants/platform";
import Constants from "expo-constants";

function readBuildMeta(name: string): string | null {
  if (!isWeb || typeof document === "undefined") return null;
  return document.head?.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? null;
}

export function readWebBuildVersion(): string | null {
  const version = readBuildMeta("vorteo-build-version");
  return version && /^[0-9A-Za-z.+-]{1,80}$/.test(version) ? version : null;
}

/** Whether a development server serves this page through the installation's Live dev mode. */
export function isLiveDevPage(): boolean {
  return readBuildMeta("vorteo-live-revision") !== null;
}

/** The commit a published interface was built from; null in Live dev and native apps. */
export function readWebBuildCommit(): string | null {
  const pageCommit = readBuildMeta("vorteo-build-commit");
  return pageCommit && /^[a-f0-9]{40}$/.test(pageCommit) ? pageCommit : null;
}

/**
 * Commits a published interface carries after its version's release commit, stamped by its
 * builder. Null when the builder could not count them or predates the stamp.
 */
export function readWebBuildAhead(): number | null {
  const ahead = readBuildMeta("vorteo-build-ahead");
  return ahead && /^\d{1,7}$/.test(ahead) ? Number(ahead) : null;
}

export function resolveBuildCommit(): string | null {
  // The coordinator stamps a live dev page with the live checkout's commit instead.
  const pageCommit = readBuildMeta("vorteo-build-commit") ?? readBuildMeta("vorteo-live-revision");
  if (pageCommit && /^[a-f0-9]{40}$/.test(pageCommit)) return pageCommit;
  const manifestCommit: unknown = Constants.expoConfig?.extra?.vortonBuildCommit;
  return typeof manifestCommit === "string" && /^[a-f0-9]{40}$/.test(manifestCommit)
    ? manifestCommit
    : null;
}
