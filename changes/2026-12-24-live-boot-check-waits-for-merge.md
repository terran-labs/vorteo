### Fixes

- Promoting a large merge to the live interface no longer fails its first browser check because the development server had not noticed the merged files yet. A version that does not start is still refused.

## Maintenance review

Live dev mode, scripts only: `scripts/live-dev-boot-smoke.mjs`, its test, the call in `scripts/live-dev.mjs`, and `docs/live-dev-mode.md`. The check warmed the bundle but did not look at it, so it could warm and then open the bundle from before the merge. That page never shows the one-use marker, because the check closes the Fast Refresh socket, and it was refused after twelve seconds. The check now reads the entry bundle until it carries the marker, for up to a minute of previous code, and touches the marker file every five seconds in case its event was lost. A bundle error is retried for fifteen seconds before it refuses. The twelve-second mount limit and every page check are unchanged. A run without a marker behaves as before. No wire change. README is unchanged.
