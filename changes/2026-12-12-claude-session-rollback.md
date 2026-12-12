### Fixes

- A failed Claude session copy now restores the previous transcript, tool results and checkpoints. A destination that cannot accept a result makes the switch fall back to recorded context.
- Codex finishes writing each batch of records before publishing a transferred thread.
- A stale recovery offer cannot replace a later session. The recovery marker keeps its meaning when the app reloads from cache.

## Maintenance review

Updated account switching in the customizations inventory. The regression checks the files at each rename and after a failed checkpoint installation. Recovery requests include the optional switch ID and the daemon checks it against the failed switch. The Claude history and Codex import integration suites require explicit CI opt-in and use temporary homes. The README overview and onboarding are unchanged.
