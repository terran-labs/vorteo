### Maintenance

- The storage report's command passes the type check when it is run on that file.

## Maintenance review

Scope: `scripts/storage-report.ts` in the server package, which no project type check covers. It no longer hands the providers' settings to the function that finds the worktrees folder, because their saved form is not the form that function expects. The report is the same. The inventory and the README are unaffected.
