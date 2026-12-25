import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { UNFINISHED_GIT_FILES } from "../../../../utils/worktree-listing.js";
import { createEvidenceGit } from "../gate-bootstrap.js";

export class PausedBuilderRefusal extends Error {}

const evidenceGit = createEvidenceGit();

export async function inspectPausedWorktree(
  cwd: string,
  repositoryRoot: string,
  branch: string,
  repository?: string,
  options?: { requireUntouched: true },
): Promise<string> {
  if ((await realpath(cwd)) !== cwd)
    throw new PausedBuilderRefusal("The Builder's worktree path changed.");
  const git = (args: string[]) => evidenceGit(cwd, ["--no-optional-locks", ...args]);
  const [common, top, current, configs] = await Promise.all([
    git(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    git(["rev-parse", "--show-toplevel"]),
    git(["symbolic-ref", "--quiet", "HEAD"]),
    git(["config", "--local", "--no-includes", "--name-only", "--list"]),
  ]);
  if (
    (await realpath(common.trim())) !== (await realpath(repositoryRoot)) ||
    top.trim() !== cwd ||
    current.trim() !== `refs/heads/${branch}`
  ) {
    throw new PausedBuilderRefusal(
      "The Builder's worktree is on a different repository or claim branch.",
    );
  }
  if (/^(filter\.|include\.|includeif\.|extensions\.worktreeconfig)/imu.test(configs)) {
    throw new PausedBuilderRefusal(
      "The Builder's Git settings prevent a safe worktree inspection.",
    );
  }
  if (repository) {
    const origin = await git(["remote", "get-url", "--all", "origin"]);
    if (origin.trim() !== `https://github.com/${repository}.git`)
      throw new PausedBuilderRefusal("The Builder's worktree origin no longer matches Factory.");
  }
  if (options?.requireUntouched) {
    const gitDir = (await git(["rev-parse", "--absolute-git-dir"])).trim();
    if ((await readdir(gitDir)).some((name) => UNFINISHED_GIT_FILES.has(name)))
      throw new PausedBuilderRefusal("The Builder checkout has an unfinished Git operation.");
  }
  const [dirty, tracked, head] = await Promise.all([
    git([
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.filemode=true",
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      ...(options?.requireUntouched ? ["--ignored=matching"] : []),
      "--ignore-submodules=none",
    ]),
    git(["ls-files", "-v", "-z"]),
    git(["rev-parse", "HEAD^{commit}"]),
  ]);
  if (dirty.length || tracked.split("\0").some((entry) => /^[a-zS] /u.test(entry))) {
    throw new PausedBuilderRefusal(
      "The Builder still has changes that could not be verified as saved. Its worktree and claim were kept.",
    );
  }
  const commit = head.trim();
  if (!/^[a-f0-9]{40}$/u.test(commit))
    throw new PausedBuilderRefusal("The Builder's worktree commit could not be verified.");
  return commit;
}

interface HostBuilderWorktreeCustody {
  /** Native installation identity and complete bind inventory from trusted Host facilities. */
  host: {
    paseoHome: string;
    topology: "host-only" | "paired";
    guestRoots: readonly string[] | null;
  };
  projectId: string;
  installation: string;
  issue: number;
  runner: {
    agentId: string;
    installation: string;
    issue: number | null;
    role: string;
    serverId: string | null;
    account: string | null;
  };
  session: { agentId: string; workspaceId: string | null; provider: string };
  workspace: {
    workspaceId: string;
    projectId: string;
    kind: string;
    branch: string | null;
    cwd: string;
    worktreeRoot?: string | null;
    mainRepoRoot?: string | null;
    archivedAt: string | null;
  };
}

function contains(parent: string, path: string): boolean {
  const child = relative(parent, path);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function ownedDirectory(path: string, uid: number, deniedMode = 0o022): Promise<boolean> {
  const info = await lstat(path);
  return info.isDirectory() && info.uid === uid && !(info.mode & deniedMode);
}

async function ownedLinkFile(path: string, uid: number): Promise<string | null> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    const limit = 4096;
    if (
      !info.isFile() ||
      info.uid !== uid ||
      info.nlink !== 1 ||
      info.mode & 0o022 ||
      info.size > limit
    )
      return null;
    const data = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    return bytesRead === info.size ? data.toString("utf8", 0, bytesRead) : null;
  } finally {
    await file.close();
  }
}

async function verifyLinkedWorktree(
  home: string,
  pool: string,
  worktree: string,
  repo: string,
  key: string,
  uid: number,
): Promise<boolean> {
  const links = join(repo, "worktrees");
  const gitDir = join(links, key);
  const directories = [pool, worktree, repo, links, gitDir];
  if (!(await ownedDirectory(home, uid, 0o077))) return false;
  for (const directory of [
    join(home, "factory"),
    join(home, "factory", "lean"),
    join(home, "factory", "lean", "runner-workspaces"),
    ...directories,
  ]) {
    if (!(await ownedDirectory(directory, uid)) || (await realpath(directory)) !== directory)
      return false;
  }
  return (
    (await ownedLinkFile(join(worktree, ".git"), uid)) === `gitdir: ${gitDir}\n` &&
    (await ownedLinkFile(join(gitDir, "commondir"), uid)) === "../..\n" &&
    (await ownedLinkFile(join(gitDir, "gitdir"), uid)) === `${join(worktree, ".git")}\n`
  );
}

function builderPoolIdentity(paseoHome: string, projectId: string, issue: number) {
  if (
    !isAbsolute(paseoHome) ||
    paseoHome === sep ||
    resolve(paseoHome) !== paseoHome ||
    !Number.isSafeInteger(issue) ||
    issue <= 0 ||
    !projectId
  )
    return null;
  const key = `builder-${issue}`;
  const pool = join(paseoHome, "factory", "lean", "runner-workspaces", hash(projectId));
  const cwd = join(pool, key);
  const repo = join(pool, "repository.git");
  const workspaceId = `wks_${hash(`${projectId}/${key}`).slice(0, 16)}`;
  return { pool, key, cwd, repo, workspaceId };
}

/** Registry discovery may describe the checkout itself as mainRepoRoot. Only the
 * independently derived pool repository and its reciprocal Git links prove custody. */
export async function verifiedBuilderPool(
  paseoHome: string,
  projectId: string,
  issue: number,
  workspace: HostBuilderWorktreeCustody["workspace"],
  guestRoots: readonly string[] = [],
) {
  const identity = builderPoolIdentity(paseoHome, projectId, issue);
  const uid = process.getuid?.();
  if (!identity || uid === undefined) return null;
  const { pool, key, cwd, repo, workspaceId } = identity;
  if (
    workspace.workspaceId !== workspaceId ||
    workspace.projectId !== projectId ||
    workspace.kind !== "worktree" ||
    workspace.archivedAt !== null ||
    workspace.branch !== `factory/issue-${issue}` ||
    workspace.cwd !== cwd ||
    workspace.worktreeRoot !== cwd ||
    (workspace.mainRepoRoot !== repo && workspace.mainRepoRoot !== cwd)
  )
    return null;
  try {
    for (const guest of guestRoots) {
      if (!isAbsolute(guest)) return null;
      const physical = await realpath(guest);
      const roots = [resolve(guest), physical];
      if (
        roots.some((root) =>
          [cwd, repo].some((path) => contains(root, path) || contains(path, root)),
        )
      )
        return null;
    }
    if (!(await verifyLinkedWorktree(paseoHome, pool, cwd, repo, key, uid))) return null;
    if ((await evidenceGit(repo, ["rev-parse", "--is-bare-repository"])).trim() !== "true")
      return null;
    return { cwd, repo };
  } catch {
    return null;
  }
}

/** Verifies custody only. Quiescence, dirtiness and exact saved SHA remain runtime checks. */
export async function verifiedHostBuilderPool(input: HostBuilderWorktreeCustody) {
  const { host, issue, projectId, installation, runner, session, workspace } = input;
  const { paseoHome, topology, guestRoots } = host;
  if (
    !guestRoots ||
    (guestRoots.length === 0 && topology !== "host-only") ||
    runner.installation !== installation ||
    runner.issue !== issue ||
    runner.role !== "lead" ||
    runner.serverId !== null ||
    !runner.agentId ||
    !runner.account ||
    session.agentId !== runner.agentId ||
    session.provider !== runner.account ||
    session.workspaceId !== workspace.workspaceId
  )
    return null;
  return verifiedBuilderPool(paseoHome, projectId, issue, workspace, guestRoots);
}
