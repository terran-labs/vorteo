### Improvements

- A helper's line under its thread in the sidebar shows Waiting, Usage limit and Unfinished again, the same mark as on the helper's own tab. So does a pinned thread whose parent was archived.

## Maintenance review

`thread-outline-model.ts` takes each helper's state from `threadStatusState`, the rule its tab uses, instead of the five-state bucket. `use-sidebar-thread-pins.ts` does the same for a pinned thread whose parent is archived or missing, which has no line of its own to read. The outline is still built once per change of the host's threads. Updated the "One status language: words and marks" inventory entry. The README overview is unaffected.
