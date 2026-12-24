### Fixes

- On a Lab installation, the quick-check lines that agents get now say they apply only to changes to Vorteo itself, and name the browser start check. Agents working in other projects keep those projects' checks.
- The commit check for secrets runs before formatting and lint, which can print the lines they reject.

## Maintenance review

Follow-up to the Lab guidance, commit check and promotion browser check. `labRuntimeGuidance` keeps its first line and gains a scope line, because the daemon adds it to every non-internal launch whatever project the thread works in. `lefthook.yml` moves `staged-safety` ahead of `format` and `lint`. The browser check's test no longer asserts a ten-second wall-clock limit, which failed on a loaded machine while the check itself passed; the bundle request count already covers the late entry bundle. `docs/publication-hygiene.md` says how a test holds a private-key header and that merged lines are checked. No protocol, stored data or release script change. The inventory entries are updated; the README overview is unaffected.
