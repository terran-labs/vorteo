import type { PullFileChange } from "../types.js";

const TEST_FOLDERS: ReadonlySet<string> = new Set([
  "__tests__",
  "__snapshots__",
  "test",
  "tests",
  "e2e",
]);
const TEST_NAME = /\.(?:test|spec)\.[^/]+$|^(?:vitest|playwright|jest)\.config\.[^/]+$/u;

/** Changes that leave every file there was before as it was. */
const LEAVES_THE_OLD: ReadonlySet<string> = new Set(["added", "copied", "unchanged"]);

function isTestFile(file: string): boolean {
  const folders = file.split("/");
  const name = folders.pop() ?? "";
  return TEST_NAME.test(name) || folders.some((folder) => TEST_FOLDERS.has(folder));
}

/**
 * The existing test files that the changes edit, remove or rename. A new test is not among them. A
 * change GitHub does not name, or names in a way unknown here, counts as an edit.
 */
export function existingTestsTouched(changes: readonly PullFileChange[]): string[] {
  return changes.flatMap(({ path, previousPath, status }) => {
    if (status !== null && LEAVES_THE_OLD.has(status)) return [];
    const before = previousPath ?? path;
    return isTestFile(before) || isTestFile(path) ? [before] : [];
  });
}
