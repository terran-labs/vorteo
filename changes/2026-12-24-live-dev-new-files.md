### Fixes

- When the live development server misses a newly added file, the live page stops loading. `live-dev commit` and `live-dev served --refresh` now find such files, including ones an edited file imports, and make the server notice them. They also name an import whose file does not exist.

## Maintenance review

Live dev mode, scripts only: `scripts/lib/live-dev-served.mjs`, `scripts/live-dev.mjs`, one case in `scripts/live-dev-console-errors.test.mjs`, and `docs/live-dev-mode.md`. The served check counted Metro's `UnableToResolveError` as unknown, and `commit` did not report unknown files, so a lost event for a new file passed silently. The check now resolves the import the error names, relative or `@/`, against the checkout. A file on disk is `unseen` and is touched under `--refresh` for up to about ten seconds, then checked itself for further new files; an import with no file is `unresolved`. Files another thread has claimed are reported, not touched. `status` adds `unseenFiles` and `unresolvedImports`, and `commit` also names files the server gave no answer for. No file content changes and nothing restarts. No wire change. README is unchanged.
