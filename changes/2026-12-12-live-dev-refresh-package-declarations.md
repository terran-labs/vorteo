### Fixes

- Refresh built package declarations before checking live-dev promotion and sync merges. SDK and provider changes can now be merged together without the hook reading stale SDK declarations. Rejected merges rebuild outputs from the restored checkout before another commit can use them.

## Maintenance review

The live-dev inventory now records when merge checks refresh declarations. This tooling change leaves the README overview and onboarding accurate.
