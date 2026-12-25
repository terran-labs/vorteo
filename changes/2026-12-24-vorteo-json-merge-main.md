### Maintenance

- The script tools for agents now describe scripts as coming from `vorteo.json`.

## Maintenance review

Scope: merge of main into the `vorteo.json` settings file branch. Result: one conflict, in the descriptions of the start and stop workspace script tools; main's shorter wording is kept with the new file name. A comment in the worktree loss check no longer names `paseo.json`, because the copy it describes can carry either name. Main adds no other reader or writer of the file. The `vorteo.json` settings file entry in the customizations inventory is unchanged.
