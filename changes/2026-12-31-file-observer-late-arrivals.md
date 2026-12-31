### Changed

- A folder scan no longer reports a new file as deleted when the file arrives while the watcher compares listings.

## Maintenance review

The native watcher records each directory's file count before comparing a subtree. It skips later additions without copying the file list. A regression test pauses the comparison and checks that the watcher reports only the creation.
