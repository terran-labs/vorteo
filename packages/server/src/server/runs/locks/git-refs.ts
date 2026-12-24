import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

import { gitProcessEnv } from "../../../utils/git-process-env.js";
import type { ClaimStore, WorkUpdate } from "./claim-lock.js";
import { claimRefOf } from "./work-item.js";

const execFileAsync = promisify(execFile);
const objectId = /^[a-f0-9]{40}$/;
const githubRemote = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/u;
const gitEnvironment = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "GH_CONFIG_DIR",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

// Git skips up-to-date refs before checking a force-with-lease. Require both
// updates in the transport's actual ref advertisement before sending either.
const verifyAtomicRefUpdates = `#!/bin/sh
claim= work=
while read -r local_ref local_tip remote_ref remote_tip; do
  case "$remote_ref" in
    "$FACTORY_CLAIM_REF")
      [ -z "$claim" ] && [ "$local_tip" = "$FACTORY_NEXT_CLAIM" ] && [ "$remote_tip" = "$FACTORY_OLD_CLAIM" ] || exit 1
      claim=1 ;;
    "$FACTORY_WORK_REF")
      [ -z "$work" ] && [ "$local_tip" = "$FACTORY_NEXT_WORK" ] && [ "$remote_tip" = "$FACTORY_OLD_WORK" ] || exit 1
      work=1 ;;
    *) exit 1 ;;
  esac
done
[ "$claim" = 1 ] && [ "$work" = 1 ]
`;

/** No character that means something in a refspec. Git itself refuses the other bad names. */
const branchRef = /^refs\/heads\/\w[\w./-]*$/;

export interface GitRefsOptions {
  /** Trusted daemon-owned repository with the project's GitHub origin. */
  cwd: string;
  repository: string;
  /** Explicit local fixture remote. Production transport allows HTTPS to GitHub only. */
  localRemote?: string;
  /** Reserve a push and return the charged viewer's token. Local fixtures may omit the token. */
  chargeMutation(): Promise<string | void>;
}

/**
 * Claims as Git refs on the project's remote. Every change is a push that names the value it
 * expects to replace. A claim's text is the message of an empty commit, and its revision is that
 * commit's id.
 */
export interface GitRefs {
  list(prefix: string): Promise<Array<{ ref: string; revision: string }>>;
  read(ref: string): Promise<{ revision: string; body: string } | null>;
  compareAndSwap(ref: string, expected: string | null, body: string | null): Promise<boolean>;
  compareAndSwapWork(
    claimRef: string,
    expectedClaim: string | null,
    nextBody: string,
    work: WorkUpdate,
  ): Promise<boolean>;
}

export function createGitRefs(options: GitRefsOptions): GitRefs {
  const inherited = Object.fromEntries(gitEnvironment.map((name) => [name, process.env[name]]));
  const flags = [
    `--git-dir=${options.cwd}`,
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "protocol.allow=never",
    "-c",
    options.localRemote ? "protocol.file.allow=always" : "protocol.https.allow=always",
    "-c",
    "http.followRedirects=false",
    "-c",
    "credential.helper=",
    "-c",
    "credential.https://github.com.helper=!gh auth git-credential",
  ];
  async function run(
    args: string[],
    env: NodeJS.ProcessEnv = {},
    maxBuffer = 64 * 1024,
  ): Promise<string> {
    const { stdout } = await execFileAsync("git", [...flags, ...args], {
      cwd: options.cwd,
      env: await gitProcessEnv({
        cwd: options.cwd,
        locationArgs: [`--git-dir=${options.cwd}`],
        env: {
          ...inherited,
          ...env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
      }),
      timeout: 30_000,
      maxBuffer,
    });
    return stdout.trim();
  }

  async function assertCanonicalOrigin(): Promise<void> {
    const [configured, fetch, push] = await Promise.all([
      run(["config", "--local", "--get-all", "remote.origin.url"]),
      run(["remote", "get-url", "--all", "origin"]),
      run(["remote", "get-url", "--push", "--all", "origin"]),
    ]);
    const expected = options.localRemote ?? `https://github.com/${options.repository}.git`;
    const valid = options.localRemote ? isAbsolute(expected) : githubRemote.test(expected);
    if (!valid || configured !== expected || fetch !== expected || push !== expected) {
      throw new Error("Factory refs require matching canonical fetch and push URLs.");
    }
  }

  async function remoteRevision(ref: string): Promise<string | null> {
    await assertCanonicalOrigin();
    let entry: string;
    try {
      entry = await run(["ls-remote", "--exit-code", "--refs", "origin", ref]);
    } catch (error) {
      if ((error as { code?: unknown }).code === 2) return null;
      throw error;
    }
    const [revision, name] = entry.split("\t");
    if (!revision || !objectId.test(revision) || name !== ref) {
      throw new Error("Git returned an unexpected Factory claim ref.");
    }
    return revision;
  }

  async function writeObject(body: string): Promise<string> {
    const tree = await run(["hash-object", "-w", "-t", "tree", "/dev/null"]);
    // The ref is public. Keep commit identity and time independent of local configuration.
    return run(["-c", "commit.gpgSign=false", "commit-tree", tree, "-m", body], {
      GIT_AUTHOR_NAME: "Factory",
      GIT_AUTHOR_EMAIL: "factory@invalid.invalid",
      GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
      GIT_COMMITTER_NAME: "Factory",
      GIT_COMMITTER_EMAIL: "factory@invalid.invalid",
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    });
  }

  async function readTips(claim: string, work: string) {
    await assertCanonicalOrigin();
    const output = await run(["ls-remote", "--refs", "origin", claim, work]);
    const tips = new Map<string, string>();
    for (const entry of output.split("\n").filter(Boolean)) {
      const [revision, ref] = entry.split("\t");
      if (!objectId.test(revision) || (ref !== claim && ref !== work) || tips.has(ref))
        throw new Error("Git returned an unexpected Factory ref.");
      tips.set(ref, revision);
    }
    return { claim: tips.get(claim) ?? null, work: tips.get(work) ?? null };
  }

  async function chargedEnvironment() {
    const token = await options.chargeMutation();
    if (!options.localRemote && !token)
      throw new Error("Factory Git push lacks a verified GitHub credential.");
    return token && !options.localRemote ? { GH_TOKEN: token, GITHUB_TOKEN: undefined } : {};
  }

  async function importWorkObject(work: WorkUpdate) {
    const source = work.sourceGitDirectory;
    if (source !== undefined && !isAbsolute(source))
      throw new Error("Factory requires an isolated Git source.");
    if (source && work.expectedHead)
      await run(["fetch", "--no-tags", "--no-write-fetch-head", "origin", work.expectedHead]);
    const fetch = [
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-auto-maintenance",
      "--no-write-fetch-head",
      "--",
      source ?? "origin",
      work.head,
    ];
    await run(source ? ["-c", "protocol.file.allow=always", ...fetch] : fetch);
    if (work.fastForwardOnly && work.expectedHead)
      await assertContains(work.head, work.expectedHead);
  }

  async function assertContains(head: string, earlier: string) {
    try {
      await run(["merge-base", "--is-ancestor", earlier, head]);
    } catch (error) {
      if ((error as { code?: unknown }).code !== 1) throw error;
      throw new Error("This push would drop commits from the branch.", { cause: error });
    }
  }

  interface AtomicPush {
    claimRef: string;
    workRef: string;
    expectedClaim: string | null;
    expectedWork: string | null;
    nextClaim: string;
    nextWork: string;
    env: NodeJS.ProcessEnv;
  }

  async function pushAtomic(input: AtomicPush) {
    const { claimRef, workRef, expectedClaim, expectedWork, nextClaim, nextWork, env } = input;
    const hooks = await mkdtemp(join(options.cwd, ".factory-atomic-"));
    try {
      await writeFile(join(hooks, "pre-push"), verifyAtomicRefUpdates, {
        mode: 0o700,
        flag: "wx",
      });
      const missing = "0".repeat(40);
      await run(
        [
          "-c",
          `core.hooksPath=${hooks}`,
          "-c",
          "push.followTags=false",
          "push",
          "--atomic",
          "--porcelain",
          `--force-with-lease=${claimRef}:${expectedClaim ?? ""}`,
          `--force-with-lease=${workRef}:${expectedWork ?? ""}`,
          "origin",
          `${nextClaim}:${claimRef}`,
          `${nextWork}:${workRef}`,
        ],
        {
          ...env,
          FACTORY_CLAIM_REF: claimRef,
          FACTORY_WORK_REF: workRef,
          FACTORY_OLD_CLAIM: expectedClaim ?? missing,
          FACTORY_OLD_WORK: expectedWork ?? missing,
          FACTORY_NEXT_CLAIM: nextClaim,
          FACTORY_NEXT_WORK: nextWork,
        },
      );
    } finally {
      await rm(hooks, { recursive: true, force: true });
    }
  }

  return {
    async list(prefix) {
      await assertCanonicalOrigin();
      const entries = await run(
        ["ls-remote", "--refs", "origin", prefix + "*"],
        {},
        4 * 1024 * 1024,
      );
      return entries.split("\n").flatMap((entry) => {
        const [revision, ref] = entry.split("\t");
        return ref?.startsWith(prefix) && objectId.test(revision) ? [{ ref, revision }] : [];
      });
    },
    async read(ref) {
      const revision = await remoteRevision(ref);
      if (!revision) return null;
      await run(["fetch", "--no-tags", "--no-write-fetch-head", "origin", revision]);
      const body = await run(["show", "-s", "--no-notes", "--format=%B", revision]);
      return { revision, body };
    },
    async compareAndSwapWork(claimRef, expectedClaim, nextBody, work) {
      const workRef = work.ref;
      if (
        !branchRef.test(workRef) ||
        (expectedClaim !== null && !objectId.test(expectedClaim)) ||
        (work.expectedHead !== null && !objectId.test(work.expectedHead)) ||
        !objectId.test(work.head) ||
        work.expectedHead === work.head
      )
        throw new Error("Invalid Factory atomic work-ref update.");
      await assertCanonicalOrigin();
      const nextClaim = await writeObject(nextBody);
      if (nextClaim === expectedClaim)
        throw new Error("A Factory work-ref update must advance the claim ref.");
      const landed = (tips: { claim: string | null; work: string | null }) =>
        tips.claim === nextClaim && (work.claimProvesPush === true || tips.work === work.head);
      await importWorkObject(work);
      const env = await chargedEnvironment();
      const before = await readTips(claimRef, workRef);
      await work.authorize();
      if (before.claim !== expectedClaim || before.work !== work.expectedHead)
        return landed(before);
      try {
        await pushAtomic({
          claimRef,
          workRef,
          expectedClaim,
          expectedWork: work.expectedHead,
          nextClaim,
          nextWork: work.head,
          env,
        });
      } catch (error) {
        const observed = await readTips(claimRef, workRef);
        if (landed(observed)) return true;
        if (observed.claim !== expectedClaim || observed.work !== work.expectedHead) return false;
        throw error;
      }
      return landed(await readTips(claimRef, workRef));
    },
    async compareAndSwap(ref, expected, body) {
      if (expected !== null && !objectId.test(expected)) {
        throw new Error("Invalid expected Factory claim revision.");
      }
      if (body === null && expected === null) {
        throw new Error("Deleting a Factory claim requires its expected revision.");
      }
      await assertCanonicalOrigin();
      const next = body === null ? null : await writeObject(body);
      const env = await chargedEnvironment();
      try {
        await run(
          [
            "-c",
            "push.followTags=false",
            "push",
            "--porcelain",
            `--force-with-lease=${ref}:${expected ?? ""}`,
            "origin",
            `${next ?? ""}:${ref}`,
          ],
          env,
        );
        return true;
      } catch (error) {
        // A lost response may follow an accepted push. Distinguish it from a competing update.
        const observed = await remoteRevision(ref);
        if (observed === next) return true;
        if (observed !== expected) return false;
        throw error;
      }
    },
  };
}

/** The same refs, keyed by work item. */
export function createWorkItemStore(options: GitRefsOptions): ClaimStore {
  const refs = createGitRefs(options);
  return {
    read: (item) => refs.read(claimRefOf(item)),
    compareAndSwap: (item, expected, body) => refs.compareAndSwap(claimRefOf(item), expected, body),
    compareAndSwapWork: (item, expected, body, work) =>
      refs.compareAndSwapWork(claimRefOf(item), expected, body, work),
  };
}
