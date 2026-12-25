### Improvements

- `npm run storage:report` is the short command for the storage report.

### Maintenance

- Adding or changing an ordinary npm script no longer counts as a dependency change. The live page accepts such a change without a reinstall, and the shared install cache is reused.

## Maintenance review

Scope: `dependencyKey` in `scripts/lib/dependency-cache.mjs` leaves out the scripts `npm ci` never runs. If an install script runs other npm scripts, all of them count as before. The existing version bump test covers the new cases. The key changes once, so each checkout reinstalls once at its next sync. The two `storage:report` entries held back from 26.12.2502 return, with the guide and the inventory. README overview is unaffected.
