### Maintenance

- Pull requests run fourteen build, release and maintenance script tests that no job named before.

## Maintenance review

CI names script tests one by one, and these files were never listed. The typecheck job, which already installs dependencies, now runs them. All pass without a build. No inventory entry changes. README unaffected.
