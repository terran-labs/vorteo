### Fixes

- The published configuration schema lists the account floor, so editors no longer mark it as unknown.

### Maintenance

- Five server tests that failed in the 26.12.2502 release run pass again. Three of them had been hidden until server integration tests got their own CI step.

## Maintenance review

Scope: `moveOnAtPct` joins the generated configuration schema. The `create_agent` description names `settings.modeId` in full again, as its test expects. The worktree release test gives every Git command an identity, because a build machine has none. The plugin lifecycle test asks for its unsaved file to be discarded, since an archive has kept such folders since December 23. No behavior, wire or stored-data change. README overview is unaffected.
