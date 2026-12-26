import {
  START_FOLDER_MODE_LOST,
  START_FOLDER_REMOVED,
  START_FROM_FOLDER,
  START_FROM_FOLDER_ABOVE,
  START_FROM_HOME,
  START_FROM_PICKED,
  START_FROM_STARTING_PLACE,
  START_SKIPPED,
  START_UNAVAILABLE,
  START_WORKTREE_FROM,
} from "@/folders-view/dialogs/words";
import type { FolderStart } from "./use-folder-start";

function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
}

export interface StartLine {
  key: string;
  text: string;
}

/**
 * What folder mode tells the owner: lost folder mode alone; else a removed folder, then where the
 * thread starts and each place passed over, once each. A new worktree is made
 * from the repository where the thread would start.
 */
export function folderStartLines(input: {
  folderStart: FolderStart | null;
  createsWorktree: boolean;
  folderModeLost: boolean;
}): StartLine[] {
  if (input.folderModeLost) return [{ key: "lost", text: START_FOLDER_MODE_LOST }];
  const { folderStart } = input;
  if (folderStart === null) return [];
  const lines: StartLine[] = folderStart.removed
    ? [{ key: "removed", text: START_FOLDER_REMOVED }]
    : [];
  const { start, folderName } = folderStart;
  const { place } = start;
  const path = place.place?.path ?? "";
  if (input.createsWorktree) {
    const text = fill(START_WORKTREE_FROM, { path });
    return [...lines, { key: "worktree", text }];
  }
  const source = {
    picked: fill(START_FROM_PICKED, { path }),
    folder: fill(START_FROM_FOLDER, { path }),
    "folder-above": fill(START_FROM_FOLDER_ABOVE, {
      path,
      folder: place.folderId === null ? "" : folderName(place.folderId),
    }),
    "starting-place": fill(START_FROM_STARTING_PLACE, { path }),
    none: START_FROM_HOME,
  }[place.source];
  lines.push({ key: "source", text: source });
  const unavailable = new Set(start.unavailable.map((entry) => entry.path));
  for (const missing of unavailable) {
    lines.push({ key: `unavailable:${missing}`, text: fill(START_UNAVAILABLE, { path: missing }) });
  }
  for (const entry of place.skipped) {
    lines.push({
      key: `skipped:${entry.folderId}`,
      text: fill(START_SKIPPED, { folder: folderName(entry.folderId) }),
    });
  }
  return lines;
}
