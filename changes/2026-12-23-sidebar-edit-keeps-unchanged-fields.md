### Fixes

- Folding a folder, or any other single edit in the sidebar, updates only the parts that read what changed. Before, each edit and each change from the Host woke every part of the sidebar.

## Maintenance review

`packages/app/src/sidebar-state/local.ts` only. Every edit and every state from the Host is parsed, which makes a new object for each field, and all of them were written to four stores. Now each field is compared with what its store holds and written only when its content differs. What is shown, saved and sent is the same. The inventory and the README are unaffected: no behavior changes.
