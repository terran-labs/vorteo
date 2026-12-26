### Fixes

- Projects without an open workspace keep their place in the sidebar when an installation upgrades to folders. Before, they disappeared from it, though nothing was deleted.

## Maintenance review

Scope: the input of the one-time folder set-up (`setup-input.ts`). Computers whose folders are already set up are not changed. The Demo now uses the same rule instead of its own copy. Checked by upgrading data written by 26.12.1301.
