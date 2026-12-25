### Fixes

- Changing a folder's directory from an older app no longer loses the directory another machine had, and the older app's change takes effect.

## Maintenance review

From the independent review of per-machine folder directories, before release. The Host settles `folderPlaces` and `folderPlacesByServer` on every edit (table P1 to P5 in `sidebar-tree.ts`): each machine is in one record, the single place wins on its machine, and it is filled whenever any machine has a directory, which also keeps one through a rollback. The preferred place dialog cannot save until the Host has said what it stores. Updated the inventory entry and the compatibility section. README overview and onboarding are unchanged.
