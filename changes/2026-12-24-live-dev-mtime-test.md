### Fixes

- The test for newly added files the live development server missed now passes on Linux, where a file's time can read back a fraction of a millisecond off.

## Maintenance review

Test only: `scripts/live-dev-console-errors.test.mjs` compares a file's time with the value first read back from the filesystem instead of the value it set. The served check and `live-dev.mjs` compare file times only against windows of seconds or minutes, so they are unaffected. README is unchanged.
