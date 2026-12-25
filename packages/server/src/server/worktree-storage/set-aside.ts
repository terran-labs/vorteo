import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";

import { runGitCommand } from "../../utils/run-git-command.js";
import { lockVorteoWorktree, samePaths, worktreeAdminDir } from "../../utils/worktree.js";
import { writeFileAtomic, writeJsonFileAtomic } from "../atomic-file.js";

// Deletes a worktree so that a refusal or a crash at any moment loses nothing. The folder first
// moves aside, where nobody finds it by its usual path, for a last check; a refusal moves it back.
// Vorteo's lock stays on until the folder is gone, so no prune forgets the worktree meanwhile. Only
// Git deletes, and only right after that check. Each removal has a note in the Host's home: after a
// crash the worktree comes back, and whether it may go is decided anew. While anything does not fit
// the note, both folders, Git's entry and the note stay as they are. The branch always stays.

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
    /** What the worktree's own `.git` file says, and its folder's file number. They prove which it is. */
    gitFile: z.string(),
    folderId: z.string(),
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
    const folderId = await readFolderId(path);
    if (folderId === null) throw new Error(`${path} is gone`);
    if ((await readFolderId(aside)) !== null) throw new Error(`${aside} is in the way`);
    await lockVorteoWorktree(repository, path);
    const linkFile = join(adminDir, "gitdir");
    const removal: Removal = {
      repository,
      path,
      aside,
      linkFile,
      link: await readFile(linkFile, "utf8"),
      gitFile: await readFile(join(path, ".git"), "utf8"),
      folderId,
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
    const place = await readPlace(removal);
    const isAside = (await readFolderId(aside)) !== null;
    const isUsual = (await readFolderId(path)) !== null;
    if (place === "gone") throw new Error(`Git no longer knows the worktree of ${path}`);
    if (isAside === isUsual) {
      throw new Error(`${isAside ? "Both" : "Neither"} of ${path} and ${aside} exist`);
    }
    if ((await readGitFile(isAside ? aside : path, removal)) === null) {
      throw new Error(`${isAside ? aside : path} has no .git file`);
    }
    if (isAside) await rename(aside, path);
    // Also when nothing moved now: a crash may have come between the move back and this.
    if (place === "aside") await writeFileAtomic(linkFile, link);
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
    await putBack(removal.decided ? await refill(removal) : removal);
  }

  /** Restores the tracked files that are missing, from what Git has staged. Overwrites nothing. */
  async function refill(removal: Removal): Promise<Removal> {
    const { path, aside, gitFile } = removal;
    if ((await readFolderId(path)) !== null) {
      throw new Error(`Something is in ${path}, so nothing was restored`);
    }
    if ((await readPlace(removal)) !== "aside") {
      throw new Error(`Git no longer has a worktree in ${aside}`);
    }
    let folderId = removal.folderId;
    if ((await readFolderId(aside)) === null) {
      await mkdir(aside);
      folderId = (await readFolderId(aside)) ?? folderId;
      await save({ ...removal, folderId });
    }
    if ((await readGitFile(aside, { gitFile, folderId })) === null) {
      await writeFile(join(aside, ".git"), gitFile, { flag: "wx" });
    }
    const options = { cwd: aside, timeout: REFILL_TIMEOUT_MS };
    // It ends with 1 for every file that is there already.
    await runGitCommand(["checkout-index", "--all", "--quiet"], {
      ...options,
      acceptExitCodes: [0, 1],
    });
    const missing = await runGitCommand(["ls-files", "--deleted"], options);
    if (missing.stdout !== "") throw new Error(`Git could not restore every file in ${aside}`);
    // It is whole again. After a crash from here on it only has to move.
    const whole = { ...removal, folderId, decided: false };
    await save(whole);
    return whole;
  }

  /** Nothing is left of it, or it was deleted and a new worktree is in its usual place. */
  async function isOver(removal: Removal): Promise<boolean> {
    const { path, aside, folderId, decided } = removal;
    const place = await readPlace(removal);
    const usualId = await readFolderId(path);
    if ((await readFolderId(aside)) !== null) return false;
    if (usualId === null) return place === "gone";
    return decided && place !== "aside" && usualId !== folderId && (await isWorktree(path));
  }

  async function recoverOne(note: string, halfDeleted: boolean): Promise<void> {
    const removal = RemovalSchema.parse(JSON.parse(await readFile(note, "utf8")));
    if (await isOver(removal)) {
      await rm(note, { force: true });
      return;
    }
    if (removal.decided && !halfDeleted) {
      throw new Error(`Files of ${removal.path} may be missing, and removing is turned off`);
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

/** The number a folder keeps when it moves, or null when nothing is there. Fails on a link. */
async function readFolderId(path: string): Promise<string | null> {
  const found = await lstat(path, { bigint: true }).catch(ifMissing(null));
  if (found && !found.isDirectory()) throw new Error(`${path} is a link or a file, not a folder`);
  return found && String(found.ino);
}

/** Whether this folder and an entry of Git's name each other. */
async function isWorktree(folder: string): Promise<boolean> {
  const adminDir = await worktreeAdminDir(folder);
  if (!adminDir) return false;
  const link = await readFile(join(adminDir, "gitdir"), "utf8").catch(ifMissing(null));
  return link !== null && samePaths(resolve(adminDir, link.trim()), join(folder, ".git"));
}

/** The folder's `.git` file, or null while it has none. Fails when this is another folder. */
async function readGitFile(
  folder: string,
  { gitFile, folderId }: Pick<Removal, "gitFile" | "folderId">,
): Promise<string | null> {
  const isSame = (await readFolderId(folder)) === folderId;
  const found = await readFile(join(folder, ".git"), "utf8").catch(ifMissing(null));
  if (!isSame || (found !== null && found !== gitFile)) {
    throw new Error(`Something else is in ${folder} now`);
  }
  return found;
}

function ifMissing<T>(value: T) {
  return (error: NodeJS.ErrnoException): T => {
    if (error.code === "ENOENT") return value;
    throw error;
  };
}
