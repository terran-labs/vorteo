### Fixes

- A busy Host no longer scans its skill folders once for every waiting request. Requests that overlap share one scan, so they stop piling up behind each other.

## Maintenance review

Scope: `orchestration-skills/index.ts`, `internal/library.ts` and one test. The Host runs skill work one piece at a time, so reads join a scan before they enter that queue; sharing inside the scan itself would never have taken effect. Reads share only with the same working directory and cache setting, nothing is kept after a scan, and a failure reaches every waiter and is not reused. Skill changes still make their own fresh scan, and package reads stay uncached. A single round of package reads still costs one full scan per personal skill. No protocol change. The inventory entry is updated; the README overview is unaffected.
