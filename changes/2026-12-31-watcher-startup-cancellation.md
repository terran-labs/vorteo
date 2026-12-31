### Changed

- The Host stops scanning a folder when its file watcher takes too long to start and Git switches to polling.

## Maintenance review

Workspace Git cancels the initial scan at its existing deadline or during shutdown. Both watcher backends close their handles and stop at the next activity check. Polling intervals and retry behavior stay the same.
