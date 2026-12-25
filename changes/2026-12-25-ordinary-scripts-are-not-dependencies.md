### Improvements

- `npm run storage:report` is the short command for the storage report.

### Maintenance

- Adding or changing an ordinary npm script no longer counts as a dependency change. The live page accepts such a change without a reinstall, and the shared install cache is reused.

## Maintenance review

Scope: `dependencyKey` in `scripts/lib/dependency-cache.mjs` leaves out the scripts `npm ci` never runs. If an install script of any package runs another script, all scripts count as before. A prepared web build still counts every script, because a changed build script makes its outputs stale. One new test and one added case in the prepared build test cover this. A live page sync no longer rebuilds when only a build script in the root package file changed; such a change needs `live-dev prepare`, then a restart of the live page. The key changes once, so each checkout reinstalls once at its next sync. The two `storage:report` entries held back from 26.12.2502 return, with the guide and the inventory. README overview is unaffected.
