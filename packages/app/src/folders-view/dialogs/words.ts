export const NEW_LABEL = "New";
export const NEW_FOLDER_LABEL = "Folder";
export const NEW_THREAD_LABEL = "Thread";
export const FOCUS_LABEL = "Focus";
export const EXPAND_LABEL = "Expand";
export const COLLAPSE_LABEL = "Collapse";
export const PIN_LABEL = "Pin";
export const UNPIN_LABEL = "Unpin";
export const SET_PREFERRED_PLACE_LABEL = "Set preferred place";
export const CLEAR_PREFERRED_PLACE_LABEL = "Clear preferred place";
export const FOLDER_SAVE_FAILED = "That could not be saved. The folder may have changed.";
export const PLACE_BROWSE_LABEL = "Choose another directory";
export const PLACE_CLEAR_LABEL = "Clear";
export const PLACE_PER_MACHINE_HINT =
  "New threads in this folder start in the directory of the machine they run on.";
export const PLACE_DIRECTORY_MISSING = "That directory was not found on this Host.";
export const MOVE_TARGET_GONE = "That folder is no longer available.";
export const MOVE_INTO_ITSELF = "A folder cannot move into itself or one of its subfolders.";
export const MOVE_FAILED = "That move could not be made.";
export const MOVE_HELPER_STAYS =
  "This thread stays under the thread that started it. Choose Detach in its menu to move it on its own.";
export const DROP_HOST_OFFLINE =
  "The Host that keeps the sidebar is offline. Try the move again once it reconnects.";
export const DROP_HOST_KEEPS_NO_SPOTS =
  "Update the Host that keeps the sidebar to keep a thread where you put it.";
export const MOVE_DONE = "Moved";
/** What moved and into which folder, or null for the top level. */
export function moveDoneMessage(name: string | undefined, folder: string | null | undefined) {
  if (!name || folder === undefined) return MOVE_DONE;
  return `Moved “${name}” to ${folder ?? "the top level"}`;
}
export const MOVE_UNDO = "Undo";
export const MOVE_UNDO_FAILED = "That could not be undone.";
export const TIDY_TITLE = "Tidy folders";
export const TIDY_NAME_SOURCE = "Name to keep";
export const TIDY_ITS_FOLDER = "Its folder";
export const TIDY_ITS_THREAD = "Its thread";
export const TIDY_NOW = "Tidy now";
export const TIDY_NOT_NOW = "Not now";
export const TIDY_NAME_BLANK = "Type a name, or untick this folder.";
export const TIDY_NOTICE_ONE = "1 folder holds one thread.";
export const TIDY_NOTICE_MANY = "{count} folders hold one thread each.";
export const TIDY_SKIPPED = "Skipped {names}.";
export const TIDY_INCOMPLETE = "Still loading. Tidy is available when every list has loaded.";
export const TIDY_BLOCKED_FILTERS = "Tidy is off while the list is filtered.";
export const TIDY_BLOCKED_SET_UP = "Tidy waits for the folder set-up to finish.";
export const TIDY_BLOCKED_RUNNING = "Tidy waits for the last tidy to settle.";
export const TIDY_SENT_SETTLING = "Tidy is available again once the tidy you just sent settles.";
export const TIDY_BLOCKED_HOST = "Tidy waits for the sidebar's Host to come online.";
export const TIDY_BLOCKED_OFFLINE = "Tidy waits for {names} to come online.";
export const NEW_THREAD_TITLE = "New thread";
export const START_FROM_PICKED = "Starts in {path}, as you chose.";
export const START_FROM_FOLDER = "Starts in {path}, this folder's preferred place.";
export const START_FROM_FOLDER_ABOVE = "Starts in {path}, the preferred place of {folder}.";
export const START_FROM_STARTING_PLACE = "Starts in {path}, this daemon's starting place.";
export const START_FROM_NONE = "No preferred place is set, so it starts in the chosen project.";
export const START_FROM_HOME = "No place is set, so it starts in your home directory.";
export const START_UNAVAILABLE = "{path} is not available, so it was passed over.";
export const START_SKIPPED = "{folder} has its place on another daemon, so it was passed over.";
export const STARTING_PLACE_TITLE = "Starting place";
export const STARTING_PLACE_HINT =
  "Where a new thread on this daemon starts when no folder names a place.";
export const STARTING_PLACE_NONE = "None";
export const START_WORKTREE = "A new worktree is made from the project chosen above.";
export const START_WORKTREE_FROM = "A new worktree is made from the repository in {path}.";
export const START_FOLDER_TITLE = "Folder";
export const START_FOLDER_NONE = "No folder";
export const START_FOLDER_TOOLTIP = "Choose the folder";
export const START_FOLDER_SEARCH = "Search folders";
export const START_FOLDER_EMPTY = "No folders yet.";
export const START_DIRECTORY_TITLE = "Starts in";
export const START_DIRECTORY_TOOLTIP = "Choose where it starts";
export const START_DIRECTORY_SEARCH = "Search directories";
export const START_DIRECTORY_EMPTY = "No directories yet.";
export const START_DIRECTORY_DEFAULT = "Default place";
export const START_DIRECTORY_DEFAULT_HINT = "The folder's place, or this daemon's starting place.";
export const START_DIRECTORY_HOME = "Home directory";
export const START_DIRECTORY_BROWSE = "Choose another directory";
export const START_FOLDER_REMOVED =
  "This folder was removed, so the thread is filed where it went.";
export const START_FOLDER_MODE_LOST =
  "Folders are not available right now, so this thread cannot be filed. Wait, or open New thread again.";
export const START_NEEDS_DIRECTORY =
  "Choose a project, or set a place for this folder, to start the thread.";
export const STARTING_PLACE_WAITING = "Not saved yet: the sidebar's Host has not answered.";
export const STARTING_PLACE_NOT_SAVED = "That could not be saved.";
export const START_FOLDERS_SAVING = "Your folders are still being saved. Send again in a moment.";
export const FOLDERS_SETTINGS_TITLE = "Folders";
export const TIDY_FOLDERS_HINT = "Fold folders that hold one thread into that thread.";
export const UNDO_LAST_TIDY = "Undo last tidy";
export const TIDY_FOLDERS_NEEDS_SIDEBAR = "Close Settings to tidy from the sidebar.";
export const UNDO_LAST_TIDY_HINT = "Put back the folders the last tidy folded.";
export const UNDO_LAST_TIDY_NONE = "Nothing to undo.";
export const UNDO_LAST_TIDY_DONE = "Last tidy undone";
export const PLACE_WAITING_FOR_HOST =
  "Waiting for the machine that keeps your sidebar. You can save when it is connected.";
