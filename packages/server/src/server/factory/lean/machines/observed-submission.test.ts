import { execFileSync, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import which from "which";
import {
  createObservedSubmission,
  type ObservedApprovalPlan,
  type ObservedPullEvidence,
} from "./observed-submission.js";

type RunGit = (
  binary: string,
  args: readonly string[],
  options: ExecFileOptionsWithStringEncoding,
) => Promise<{ stdout: string; stderr: string }>;

const positiveCase = "positive-moved-base";
let activeProbe: { gitDirectory: string; head: string; sameHistoryBase: string } | undefined;

vi.mock(import("node:child_process"), async (importOriginal) => {
  const original = await importOriginal();
  const { promisify } = await import("node:util");
  const run: RunGit = promisify(original.execFile);
  return {
    ...original,
    execFile: Object.assign(original.execFile.bind(undefined), {
      [promisify.custom]: async (
        binary: string,
        args: readonly string[],
        options: ExecFileOptionsWithStringEncoding,
      ) => {
        const probe = activeProbe;
        if (
          !probe ||
          options.cwd !== probe.gitDirectory ||
          args.at(-3) !== "--all" ||
          args.at(-4) !== "merge-base" ||
          args.at(-1) !== probe.head
        )
          return run(binary, args, options);
        try {
          const result = await run(binary, args, options);
          reportDifferential("original", {
            status: 0,
            ...gitOutputShape("merge-base", result.stdout),
          });
          return result;
        } catch (error) {
          reportDifferential("original", differentialFailure(error));
          throw error;
        } finally {
          await probeGit(run, binary, args, options, probe.sameHistoryBase, probe.head).catch(() =>
            reportDifferential("probe-setup", { unavailable: true }),
          );
        }
      },
    }),
  };
});

function reportDifferential(probe: string, result: object) {
  process.stdout.write(
    `OBSERVED_SUBMISSION_DIFFERENTIAL ${JSON.stringify({ case: positiveCase, probe, ...result })}\n`,
  );
}

function differentialFailure(error: unknown) {
  const stderr =
    error instanceof Error && "stderr" in error && typeof error.stderr === "string"
      ? error.stderr.slice(0, 4096)
      : "";
  const templates = [
    ["cannot-handle-global-config-path", /^fatal: .*cannot handle .*git_config_global/imu],
    [
      "could-not-read-config",
      /^(?:fatal|error): (?:could not|cannot|unable to) (?:open|read|access) .*config/imu,
    ],
    [
      "unable-to-access-null-device",
      /^(?:fatal|error|warning): (?:unable|cannot|could not) .*?(?:\\\.\\nul|\/dev\/null|\bnul\b)/imu,
    ],
    ["bad-config-line", /^(?:fatal|error): bad config line /imu],
    [
      "runtime-directory",
      /^(?:fatal|error): (?:unable to read current working directory|cannot chdir to|could not determine executable path)/imu,
    ],
    [
      "runtime-user",
      /^(?:fatal|error): .*?(?:getpwuid|no such user|unable to look up current user|home not set)/imu,
    ],
    [
      "runtime-system-root",
      /^(?:fatal|error): .*?(?:systemroot|windir|failed to initialize|unable to initialize)/imu,
    ],
    ["not-a-git-repository", /^fatal: not a git repository/imu],
    [
      "invalid-gitfile",
      /^fatal: (?:invalid gitfile format|no path in gitfile|not a git repository:)/imu,
    ],
    ["dubious-ownership", /^fatal: detected dubious ownership/imu],
    ["bad-object", /^fatal: (?:bad object|not a valid object name|ambiguous argument)/imu],
  ] as const;
  const vocabulary = new Set(
    "fatal error warning cannot unable could not failed to open read access initialize determine config configuration global file nul systemroot windir home user profile getpwuid cwd directory working executable path repository git found missing bad invalid object name safe dubious ownership permission denied".split(
      " ",
    ),
  );
  const skeleton = stderr
    .toLowerCase()
    .match(/[a-z]+|\r?\n/gu)
    ?.map((token) => {
      if (vocabulary.has(token)) return token;
      return token.endsWith("\n") ? "\n" : "?";
    })
    .join(" ");
  return {
    ...gitFailureShape(error),
    fatalTemplates: templates.filter(([, pattern]) => pattern.test(stderr)).map(([label]) => label),
    stderrFingerprint: skeleton ? createHash("sha256").update(skeleton).digest("hex") : null,
  };
}

async function probeGit(
  run: RunGit,
  binary: string,
  args: readonly string[],
  baseline: ExecFileOptionsWithStringEncoding,
  sameHistoryBase: string,
  head: string,
) {
  if (typeof baseline.cwd !== "string") throw new Error("Expected a fixture Git directory.");
  const scratch = mkdtempSync(join(tmpdir(), "observed-submission-control-"));
  directories.push(scratch);
  const emptyConfig = join(scratch, "empty.gitconfig");
  const emptyHooks = join(scratch, "hooks");
  writeFileSync(emptyConfig, "");
  mkdirSync(emptyHooks);
  const env = baseline.env;
  // The exact verifier already ran. Apply the same two-second bound to the reference and variants.
  const bounded = { ...baseline, timeout: 2_000 };
  async function measure(
    name: string,
    argv = args,
    options: ExecFileOptionsWithStringEncoding = bounded,
  ) {
    let shape;
    try {
      const result = await run(binary, argv, options);
      shape = { status: 0, ...gitOutputShape("merge-base", result.stdout) };
    } catch (error) {
      shape = differentialFailure(error);
    }
    reportDifferential(name, shape);
    return shape;
  }
  const withEnv = (key: string, value: string) => ({ ...bounded, env: { ...env, [key]: value } });
  const reference = await measure("bounded-reference");
  await measure("same-history", [...args.slice(0, -2), sameHistoryBase, head]);
  for (const key of ["SystemRoot", "WINDIR"] as const) {
    const value = process.env[key];
    if (process.platform === "win32" && value)
      await measure(key.toLowerCase(), args, withEnv(key, value));
  }
  await measure("synthetic-home", args, withEnv("HOME", scratch));
  await measure("synthetic-userprofile", args, withEnv("USERPROFILE", scratch));
  await measure("empty-global-config", args, withEnv("GIT_CONFIG_GLOBAL", emptyConfig));
  await measure(
    "empty-hooks-directory",
    args.map((arg) => (arg === `core.hooksPath=${devNull}` ? `core.hooksPath=${emptyHooks}` : arg)),
  );
  await measure("explicit-git-dir", [`--git-dir=${baseline.cwd}`, ...args]);
  await measure("worktree-cwd", args, { ...bounded, cwd: dirname(baseline.cwd) });
  const reverted = await measure("reverted-reference");
  reportDifferential("revert-check", {
    sameShape: JSON.stringify(reference) === JSON.stringify(reverted),
  });
}

// Disposable CI diagnostic. Observe the real Git adapter without changing its executable or env.
vi.mock(import("../gate-bootstrap.js"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    createEvidenceGit(binary?: string) {
      const git = original.createEvidenceGit(binary);
      return async (cwd: string, args: readonly string[], limits?: { maxBuffer?: number }) => {
        const operation = args[0];
        try {
          const stdout = await git(cwd, args, limits);
          if (operation === "merge-base" || operation === "diff-tree")
            reportGit(operation, { status: 0, ...gitOutputShape(operation, stdout) });
          return stdout;
        } catch (error) {
          if (operation === "merge-base" || operation === "diff-tree")
            reportGit(operation, gitFailureShape(error));
          throw error;
        }
      };
    },
  };
});

function reportGit(operation: string, result: object) {
  process.stdout.write(`OBSERVED_SUBMISSION_GIT ${JSON.stringify({ operation, ...result })}\n`);
}

function gitFailureShape(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : null;
  const stderr =
    error instanceof Error && "stderr" in error && typeof error.stderr === "string"
      ? error.stderr.slice(0, 4096)
      : "";
  const stderrLabels = [
    ["dubious ownership", /dubious ownership|safe\.directory/iu],
    ["not a git repository", /not a git repository/iu],
    ["configuration file", /config file|gitconfig|unable to read config/iu],
    ["permission denied", /permission denied|access is denied/iu],
    ["file not found", /no such file|file not found|cannot find the (file|path)/iu],
    ["bad object", /bad object|not a valid object|invalid object|unknown revision/iu],
    ["unrecognized option", /unknown option|unrecognized option/iu],
  ] as const;
  const systemCodes = [
    "EACCES",
    "ENOENT",
    "ENOTDIR",
    "EPERM",
    "EINVAL",
    "UNKNOWN",
    "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
  ];
  let spawnCode: string | null = null;
  if (typeof code === "string") spawnCode = systemCodes.includes(code) ? code : "other";
  return {
    status: typeof code === "number" ? code : null,
    spawnCode,
    stderr: stderrLabels.filter(([, pattern]) => pattern.test(stderr)).map(([label]) => label),
    stderrPresent: stderr.length > 0,
  };
}

function gitOutputShape(operation: "merge-base" | "diff-tree", stdout: string) {
  if (operation === "merge-base")
    return { bytes: Buffer.byteLength(stdout), fullSha: /^[a-f0-9]{40}$/u.test(stdout.trim()) };
  const fields = stdout.split("\0");
  const endsWithNul = stdout.endsWith("\0");
  if (endsWithNul) fields.pop();
  const entries = fields
    .filter((_, index) => index % 2 === 0)
    .map((header) => {
      const match = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]+) ([a-f0-9]+) ([A-Z][0-9]{0,3})$/u.exec(
        header,
      );
      if (!match) return null;
      const [, before, after, oldOid, newOid, status] = match;
      return { before, after, oldOidLength: oldOid.length, newOidLength: newOid.length, status };
    });
  const fixturePaths = new Set(["README.md", "new.md", "alias.md", "module"]);
  return {
    bytes: Buffer.byteLength(stdout),
    endsWithNul,
    fieldCount: fields.length,
    entries: entries.slice(0, 8),
    paths: fields
      .filter((_, index) => index % 2 === 1)
      .slice(0, 8)
      .map((path) => (fixturePaths.has(path) ? path : "other")),
  };
}

const repository = "owner/repo";
const issue = 8;
const branch = "factory/issue-8";
const directories: string[] = [];
let gitBinary: string;

beforeAll(async () => {
  const command = process.platform === "win32" ? "git.exe" : "git";
  const executable = (await which(command, { all: true })).find(isAbsolute);
  if (!executable) throw new Error("The fixture needs an absolute Git executable on PATH.");
  gitBinary = realpathSync(executable);
});

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fixture(
  change: "normal" | "rename" | "symlink" | "gitlink" | "rewrite" | "moved-base" = "normal",
) {
  const cwd = mkdtempSync(join(tmpdir(), "vorteo-observed-submission-"));
  directories.push(cwd);
  const git = (...args: string[]) =>
    execFileSync(
      gitBinary,
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@invalid.invalid",
        "-c",
        "commit.gpgSign=false",
        "-c",
        `core.hooksPath=${devNull}`,
        "-C",
        cwd,
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();
  git("init", "--quiet", "--initial-branch=main", "--template=");
  writeFileSync(join(cwd, "README.md"), "before\n");
  git("add", "README.md");
  git("commit", "--quiet", "-m", "Base");
  const assignedHead = git("rev-parse", "HEAD");
  let baseSha = assignedHead;
  let files: ObservedPullEvidence["files"] = [{ path: "README.md" }];
  if (change === "rename") {
    renameSync(join(cwd, "README.md"), join(cwd, "new.md"));
    files = [{ path: "new.md", previousPath: "README.md" }];
  } else if (change === "symlink") {
    // The verifier reads Git objects, so stage the symlink mode without creating a filesystem link.
    writeFileSync(join(cwd, "alias.md"), "README.md");
    const blob = git("hash-object", "-w", "--no-filters", "--", "alias.md");
    git("update-index", "--add", "--cacheinfo", `120000,${blob},alias.md`);
    files = [{ path: "alias.md" }];
  } else if (change === "gitlink") {
    git("update-index", "--add", "--cacheinfo", `160000,${assignedHead},module`);
    files = [{ path: "module" }];
  } else {
    writeFileSync(join(cwd, "README.md"), "after\n");
  }
  if (change !== "symlink" && change !== "gitlink") git("add", "-A");
  const contentTree = git("write-tree");
  git("commit", "--quiet", "-m", "Builder change");
  let headSha = git("rev-parse", "HEAD");
  if (change === "symlink")
    expect(git("ls-tree", headSha, "--", "alias.md")).toMatch(/^120000 blob /u);
  if (change === "rewrite") headSha = git("commit-tree", contentTree, "-m", "Unrelated");
  if (change === "moved-base") {
    git("checkout", "--detach", "--quiet", assignedHead);
    writeFileSync(join(cwd, "unrelated.txt"), "upstream\n");
    git("add", "unrelated.txt");
    git("commit", "--quiet", "-m", "Upstream moved");
    baseSha = git("rev-parse", "HEAD");
  }

  const approval: ObservedApprovalPlan = {
    planRevision: "approved",
    approvedPaths: files.flatMap(({ path, previousPath }) =>
      previousPath === undefined ? [path] : [previousPath, path],
    ),
  };
  const evidence: ObservedPullEvidence = {
    issue,
    pullNumber: 3,
    state: "open",
    draft: false,
    headRepository: repository,
    baseRepository: repository,
    headBranch: branch,
    baseBranch: "main",
    defaultBranch: "main",
    headSha,
    branchHeadSha: headSha,
    baseSha,
    defaultHeadSha: baseSha,
    trusted: true,
    blocked: false,
    filesComplete: true,
    files,
    protectedPaths: [],
  };
  const readApprovedPlan = vi.fn<() => Promise<ObservedApprovalPlan | null>>(async () => approval);
  const readEvidence = vi.fn(async () => evidence);
  const gitDirectory = join(cwd, ".git");
  const sourceForHead = vi.fn(async () => ({
    repository,
    head: headSha,
    baseSha,
    gitDirectory,
  }));
  const observe = createObservedSubmission({
    environment: "host",
    repository,
    gitBinary,
    readApprovedPlan,
    readEvidence,
    sourceForHead,
  });
  return {
    observe: (expected = { issue, pullNumber: 3, head: headSha }) => observe(expected),
    readApprovedPlan,
    sourceForHead,
    approval,
    evidence,
    gitDirectory,
    assignedHead,
  };
}

it("verifies the exact primary-approved pull against independently fetched Git objects", async () => {
  const f = fixture("moved-base");
  const { headSha, baseSha } = f.evidence;
  activeProbe = { gitDirectory: f.gitDirectory, head: headSha, sameHistoryBase: f.assignedHead };
  const result = await f.observe().finally(() => {
    activeProbe = undefined;
  });
  expect(result).toEqual({
    kind: "verified",
    issue,
    repository,
    head: headSha,
    baseSha,
    configCommit: baseSha,
    pullNumber: 3,
    planRevision: "approved",
  });
  expect(f.sourceForHead).toHaveBeenCalledExactlyOnceWith({ issue, headSha, baseSha });
});

it("requires a primary-approved plan and the caller's exact pull number and head", async () => {
  const f = fixture();
  f.readApprovedPlan.mockResolvedValueOnce(null);
  expect(await f.observe()).toEqual({ kind: "refused", reason: "unapproved-plan" });
  expect(await f.observe({ issue, pullNumber: 7, head: f.evidence.headSha })).toEqual({
    kind: "refused",
    reason: "untrusted-pull",
  });
  expect(await f.observe({ issue, pullNumber: 3, head: "d".repeat(40) })).toEqual({
    kind: "refused",
    reason: "untrusted-pull",
  });
  expect(f.sourceForHead).not.toHaveBeenCalled();
});

it("includes the original path of a rename in both plan and protected-path checks", async () => {
  const f = fixture("rename");
  f.approval.approvedPaths = ["new.md"];
  expect(await f.observe()).toEqual({ kind: "refused", reason: "unapproved-path" });
  f.approval.approvedPaths = ["new.md", "README.md"];
  f.evidence.protectedPaths = ["README.md"];
  expect(await f.observe()).toEqual({ kind: "refused", reason: "unapproved-path" });
  f.evidence.protectedPaths = [];
  expect(await f.observe()).toMatchObject({ kind: "verified" });
});

it.each(["symlink", "gitlink", "rewrite"] as const)(
  "refuses %s from independent Git objects",
  async (change) => {
    const f = fixture(change);
    expect(await f.observe()).toEqual({ kind: "refused", reason: "unverified-diff" });
  },
);

it("refuses incomplete or inconsistent file evidence and untrusted pull requests", async () => {
  const f = fixture();
  f.evidence.filesComplete = false;
  expect(await f.observe()).toMatchObject({ kind: "refused", reason: "untrusted-pull" });
  f.evidence.filesComplete = true;
  f.evidence.files = [{ path: "elsewhere.md" }];
  expect(await f.observe()).toMatchObject({ kind: "refused", reason: "unverified-diff" });
  f.evidence.headRepository = "fork/repo";
  expect(await f.observe()).toMatchObject({ kind: "refused", reason: "untrusted-pull" });
});

it("refuses changed plan or pull evidence during independent inspection", async () => {
  const f = fixture();
  const currentSource = await f.sourceForHead();
  f.sourceForHead.mockImplementationOnce(async () => {
    f.approval.planRevision = "changed-plan";
    return currentSource;
  });
  expect(await f.observe()).toMatchObject({ kind: "refused", reason: "evidence-changed" });
  f.sourceForHead.mockImplementationOnce(async () => {
    f.evidence.branchHeadSha = "a".repeat(40);
    return currentSource;
  });
  expect(await f.observe()).toMatchObject({ kind: "refused", reason: "evidence-changed" });
});
