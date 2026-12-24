### Fixes

- When a workspace is archived but its worktree directory is kept on disk, the `archive_workspace` agent tool, `workspace archive` and `worktree archive` now say so, with the directory and the reason.

## Maintenance review

Scope: wire, Host, agent tool and CLI. The archive service computed `directoryLeftBehind` and no caller read it. `archive_workspace_response` and `paseo_worktree_archive_response` gain an optional `directoryLeftBehind` with `path` and `reason`, tagged `COMPAT(archiveLossCheck)`: an older daemon never sends it and an older client ignores it. No capability gates it: the client sends nothing new. The session and worktree handlers fill it from the service, `archive_workspace` returns it, and both CLI archive commands show it in a KEPT DIRECTORY column. The app is unchanged: the archived workspace's page already names kept files. The worktree archive case in `worktree-session.test.ts` now also runs with a stray file and checks the response. The archive inventory entry is updated; the README overview is unaffected.
