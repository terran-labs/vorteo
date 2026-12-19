import { isWeb } from "@/constants/platform";
import Constants from "expo-constants";

function readBuildMeta(name: string): string | null {
  if (!isWeb || typeof document === "undefined") return null;
  return document.head.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? null;
}

export function readWebBuildVersion(): string | null {
  const version = readBuildMeta("vorteo-build-version");
  return version && /^[0-9A-Za-z.+-]{1,80}$/.test(version) ? version : null;
}

export function resolveBuildCommit(): string | null {
  const pageCommit = readBuildMeta("vorteo-build-commit");
  if (pageCommit && /^[a-f0-9]{40}$/.test(pageCommit)) return pageCommit;
  const manifestCommit: unknown = Constants.expoConfig?.extra?.vortonBuildCommit;
  return typeof manifestCommit === "string" && /^[a-f0-9]{40}$/.test(manifestCommit)
    ? manifestCommit
    : null;
}
