import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";

import { runGitCommand } from "../../utils/run-git-command.js";
import { lockVorteoWorktree, pathExists, worktreeAdminDir } from "../../utils/worktree.js";
import { writeFileAtomic, writeJsonFileAtomic } from "../atomic-file.js";

// Deletes a worktree so that a refusal or a crash at any moment loses nothing. The folder first
// moves aside, where nobody finds it by its usual path, for a last check; a refusal moves it back.
// Vorteo's lock stays on until the folder is gone, so no prune forgets the worktree meanwhile. Only
// Git deletes, and only right after that check. Each removal has a note in the Host's home: after a
// crash the worktree comes back, and whether it may go is decided anew. The branch always stays.

export const ASIDE_SUFFIX = ".vorteo-removing";
/** Deleting an install of 100,000 files takes minutes on a busy disk. */
const DELETE_TIMEOUT_MS = 15 * 60_000;
const REFILL_TIMEOUT_MS = 2 * 60_000;

const RemovalSchema = z
  .object({
    /** A checkout of the repository that stays. */
    repository: z.string(),
    path: z.string(),
    aside: z.string(),
    /** The file in which Git keeps the worktree's place, and what it said at first. */
    linkFile: z.string(),
    link: z.string(),
    /** What the worktree's own `.git` file says. */
    gitFile: z.string(),
    /** The last check passed. Part of the folder may be gone already. */
    decided: z.boolean(),
  })
  .refine(({ path, aside }) => aside === path + ASIDE_SUFFIX);

export type Removal = z.infer<typeof RemovalSchema>;

export interface Removals {
  /** Moves a worktree aside for its last check. End with `putBack` or `finish`. */
  setAside(repository: string, path: string): Promise<Removal>;
  putBack(removal: Removal): Promise<void>;
  /** Has Git delete the folder and its entry for it. Fails, and brings it back, if Git refuses. */
  finish(removal: Removal): Promise<void>;
  /** Brings back what a crash cut off, a half-deleted one only if asked to. Deletes no worktree. */
  recover(options: { halfDeleted: boolean }): Promise<void>;
}

export function openRemovals(paseoHome: string, logger: Pick<Logger, "info" | "warn">): Removals {
  const notes = join(paseoHome, "worktree-removals");
  const noteOf = ({ aside }: Removal) =>
    join(notes, `${createHash("sha256").update(aside).digest("hex")}.json`);
  const save = (removal: Removal) => writeJsonFileAtomic(noteOf(removal), removal);

  async function setAside(repository: string, path: string): Promise<Removal> {
    const adminDir = await worktreeAdminDir(path);
    if (!adminDir) throw new Error("Git's folder for this worktree was not found");
    const aside = path + ASIDE_SUFFIX;
    if (await pathExists(aside)) throw new Error(`${aside} is in the way`);
    await lockVorteoWorktree(repository, path);
    const linkFile = join(adminDir, "gitdir");
    const removal: Removal = {
      repository,
      path,
      aside,
      linkFile,
      link: await readFile(linkFile, "utf8"),
      gitFile: await readFile(join(path, ".git"), "utf8"),
      decided: false,
    };
    await save(removal);
    try {
      await rename(path, aside);
      await writeFileAtomic(linkFile, linkAside(removal));
    } catch (error) {
      await putBack(removal);
      throw error;
    }
    return removal;
  }

  async function putBack(removal: Removal): Promise<void> {
    const { path, aside, linkFile, link } = removal;
    const listed = (await readPlace(removal)) !== "gone";
    const moved = await pathExists(aside);
    const taken = moved && (await pathExists(path));
    if (moved && !taken) await rename(aside, path);
    // Also when nothing moved now: a crash may have come between the move back and this.
    if (listed) await writeFileAtomic(linkFile, taken ? linkAside(removal) : link);
    if (taken) throw new Error(`${path} is taken, so its worktree stays in ${aside}`);
    await rm(noteOf(removal), { force: true });
  }

  async function finish(removal: Removal): Promise<void> {
    const decided = { ...removal, decided: true };
    await save(decided);
    try {
      // Twice, because it is locked.
      await runGitCommand(["worktree", "remove", "--force", "--force", removal.aside], {
        cwd: removal.repository,
        timeout: DELETE_TIMEOUT_MS,
      });
    } catch (error) {
      await bringBack(decided).catch((failure: unknown) => reportLeft(removal.aside, failure));
      throw error;
    }
    await rm(noteOf(removal), { force: true });
  }

  async function bringBack(removal: Removal): Promise<void> {
    if (removal.decided) {
      await refill(removal);
      // It is whole again. After a crash from here on it only has to move.
      await save({ ...removal, decided: false });
    }
    await putBack(removal);
  }

  async function recoverOne(note: string, halfDeleted: boolean): Promise<void> {
    const removal = RemovalSchema.parse(JSON.parse(await readFile(note, "utf8")));
    if ((await readPlace(removal)) === "gone" && !(await pathExists(removal.aside))) {
      await rm(note, { force: true });
      return;
    }
    if (removal.decided && !halfDeleted) {
      throw new Error(`Files may be missing in ${removal.aside}, and removing is turned off`);
    }
    await bringBack(removal);
    logger.info({ path: removal.path }, "Brought back a worktree whose removal was cut off");
  }

  async function recover({ halfDeleted }: { halfDeleted: boolean }): Promise<void> {
    for (const name of await readNotes(notes)) {
      const note = join(notes, name);
      await recoverOne(note, halfDeleted).catch((error: unknown) => reportLeft(note, error));
    }
  }

  function reportLeft(what: string, error: unknown): void {
    logger.warn(
      { err: error, what },
      "Left a worktree alone whose removal was cut off. Somebody has to look at it",
    );
  }

  return { setAside, putBack, finish, recover };
}

async function readNotes(notes: string): Promise<string[]> {
  const names = await readdir(notes).catch(ifMissing([]));
  return names.filter((name) => name.endsWith(".json"));
}

/** Git's note of the place, with only the folder's own name replaced. */
function linkAside({ link, aside }: Removal): string {
  return `${join(dirname(dirname(link.trim())), basename(aside), ".git")}\n`;
}

/** Where Git has the worktree. Fails when somebody moved it, because then it is not ours to touch. */
async function readPlace(removal: Removal): Promise<"usual" | "aside" | "gone"> {
  const link = await readFile(removal.linkFile, "utf8").catch(ifMissing(null));
  if (link === null) return "gone";
  if (link === removal.link) return "usual";
  if (link === linkAside(removal)) return "aside";
  throw new Error(`Git has this worktree in another place now: ${link.trim()}`);
}

/** Restores the tracked files that are missing, from what Git has staged. Overwrites nothing. */
async function refill(removal: Removal): Promise<void> {
  const { aside, gitFile } = removal;
  if ((await readPlace(removal)) !== "aside") {
    throw new Error(`Git no longer has a worktree in ${aside}`);
  }
  await mkdir(aside, { recursive: true });
  await writeFile(join(aside, ".git"), gitFile, { flag: "wx" }).catch(ifThere);
  const options = { cwd: aside, timeout: REFILL_TIMEOUT_MS };
  // It ends with 1 for every file that is there already.
  await runGitCommand(["checkout-index", "--all", "--quiet"], {
    ...options,
    acceptExitCodes: [0, 1],
  });
  const missing = await runGitCommand(["ls-files", "--deleted"], options);
  if (missing.stdout !== "") throw new Error(`Git could not restore every file in ${aside}`);
}

function ifMissing<T>(value: T) {
  return (error: NodeJS.ErrnoException): T => {
    if (error.code === "ENOENT") return value;
    throw error;
  };
}

function ifThere(error: NodeJS.ErrnoException): void {
  if (error.code !== "EEXIST") throw error;
}
