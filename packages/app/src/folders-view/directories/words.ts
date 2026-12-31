export const DIRECTORY_KIND_LABELS = {
  repository: "Repository",
  worktree: "Worktree",
  directory: "Directory",
};

export const DIRECTORY_WORDS = {
  title: "Directories",
  addDirectory: "Add directory",
  merge: "Merge",
  mergeTitle: "Merge directory records?",
  moveThreads: "Move",
  intoOldestRecord: "into the oldest record.",
  thread: "thread",
  threads: "threads",
  records: "records",
  moved: "Moved",
  empty: "empty",
  archive: "Archive empty record",
  archiveTitle: "Archive this empty record?",
  archiveMessage: "Archive this Space record and keep its directory.",
  archiveSuccess: "Empty record archived.",
  disconnected: "This Host is not connected",
  changed: "This directory changed. Check the list and try again.",
  loadingDirectory: "Wait for the directory to finish loading, then try again.",
  updatingDirectory: "Updating directory…",
  archiveTerminalsClose: "Any open terminals in it close.",
  starterNotMoved: "Not moved, because the thread that started it was not moved.",
  stoppedDisconnected: "Not moved: the Host disconnected.",
  updateHostToMerge: "Update this Host to merge directory records.",
  nothingMoved: "No thread was moved.",
  noDirectories: "No directories yet.",
  loading: "Loading directories…",
};

export function threadCount(count: number): string {
  const unit = count === 1 ? DIRECTORY_WORDS.thread : DIRECTORY_WORDS.threads;
  return `${count} ${unit}`;
}

export const VIEW_MODE_WORDS = {
  showFolders: "Show folders",
  showByDirectory: "Show by directory",
  showRecent: "Show recent threads",
};
