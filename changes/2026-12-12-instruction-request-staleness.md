### Fixes

- Keep Apply available for pending instruction changes after unrelated shared settings edits.

## Maintenance review

Updated the System status and restart controls entry. The coordinator checks the base instruction hash and guards the approved write with the settings revision it checked. It retains the original revision check when the stored hash cannot distinguish replacement characters from unpaired surrogates. The owner query reports staleness, and the app retains revision comparison for older coordinators. Submission, exact-text approval and owner authorization stay in effect.
