### Fixes

- Refresh and provider diagnostics recheck executable availability and versions before reporting them.

## Maintenance review

Explicit discovery drops remembered executable results for the checks it reaches. Matching probes already in flight are shared. Failed refresh probes leave no remembered answer, and callers receive their own copy of mutable results. Linux fixture coverage changes the version selected by an unchanged shim and then removes its interpreter.
