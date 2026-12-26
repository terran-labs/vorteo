### Fixes

- When a project is empty on one computer and in use on another, its sidebar folder keeps the directory of the one in use. A project whose only workspace was moved to another project keeps its own folder.

## Maintenance review

Scope: the input of the one-time folder set-up (`setup-input.ts`), after an independent review. Known gap, recorded in the inventory: a project that holds only Factory's workspaces still gets no folder.
