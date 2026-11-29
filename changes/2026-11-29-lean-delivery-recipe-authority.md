### Fixes

- Lean Factory holds Host delivery when a settings-only change edits the release recipe or its list of recipe files. Moving the repository baseline cannot bypass the history check.

## Maintenance review

Host delivery tests cover a moved baseline and preserve ordinary delivery and historical recipes backed by the exact verified checkout. First delivery stays parked when there is no trusted local checkpoint.
