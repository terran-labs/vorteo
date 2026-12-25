### Improvements

- The Host can remove worktrees it made once every commit in them is on the remote main branch, nothing in them is unsaved, no listed thread or open workspace uses them and nobody used them for seven days. Branches and threads stay. It is off unless `daemon.removeMergedWorktrees` turns it on in the Host's configuration file.

## Maintenance review

Scope: new `worktree-storage/remove-merged.ts`, the setting in the persisted configuration with its published schema, and its start and stop in the daemon. It reuses the storage report's check. Every removal follows a second full check under the workspace lifecycle lock. No wire or stored-data change. The setting is off by default and waits for an independent review. An older daemon refuses the setting, so remove it from the configuration before a rollback; without it, reverting this commit is enough. Task delivery and the inventory are updated; the README overview is unaffected.
