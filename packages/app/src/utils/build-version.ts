import { formatVersionWithPrefix } from "@/desktop/updates/desktop-updates";

/**
 * Which build of a version this is. `ahead` counts the commits the build carries after the
 * commit that set its version, the release commit a `release-<version>` tag names. The same
 * rule applies to Live dev, a published interface and a Host daemon: 0 is the release itself
 * and null means the builder could not count, so the commit is shown instead of a number.
 */
export interface BuildIdentity {
  version: string | null;
  ahead: number | null;
  commit: string | null;
}

const SHORT_COMMIT = 9;

function countOrNull(ahead: number | null): number | null {
  return ahead !== null && Number.isInteger(ahead) && ahead >= 0 ? ahead : null;
}

/** `v26.12.2300+39`, `v26.12.2300` on the release, or `v26.12.2300 (e553db56c)` uncounted. */
export function formatBuildVersion({ version, ahead, commit }: BuildIdentity): string {
  const text = formatVersionWithPrefix(version);
  if (!version) return text;
  const count = countOrNull(ahead);
  if (count !== null) return count > 0 ? `${text}+${count}` : text;
  return commit ? `${text} (${commit.slice(0, SHORT_COMMIT)})` : text;
}

/** One sentence for a tooltip: the version, what `+N` means here, and the commit. */
export function describeBuild({ version, ahead, commit }: BuildIdentity): string {
  const parts = [formatVersionWithPrefix(version)];
  const count = countOrNull(ahead);
  if (version && count !== null) {
    parts.push(
      count === 0
        ? "the release itself"
        : `${count} ${count === 1 ? "commit" : "commits"} after that release`,
    );
  }
  if (commit) {
    parts.push(
      version && count === null
        ? `commit ${commit.slice(0, SHORT_COMMIT)}, commits since the release not counted`
        : `commit ${commit.slice(0, SHORT_COMMIT)}`,
    );
  }
  return `${parts.join(", ")}.`;
}
