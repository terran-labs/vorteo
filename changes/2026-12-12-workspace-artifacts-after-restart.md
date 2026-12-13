### Fixes

- Restore a workspace's artifact list as soon as the daemon restarts, including for threads whose sessions have yet to load.

## Maintenance review

The artifact service resolves workspace membership from the saved thread record when the runtime thread is absent. Listing, publishing and management use the same lookup. A focused case reopens the stores and verifies publication, removal and clearing across two workspaces. The gallery guide and inventory describe the startup behavior.
