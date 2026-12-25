### Features

- A folder can now keep a separate directory for each machine in the synced sidebar state. This is the Host and protocol half; the interface that sets and shows these directories follows separately.

## Maintenance review

Added the optional sidebar record `folderPlacesByServer` beside `folderPlaces`, the lookup `resolveFolderPlacePath` with the single-place fallback, and the capability `server_info.features.folderPlacesPerMachine`, on only with `threadFolders` (`COMPAT(folderPlacesPerMachine)`, added 2026-12-23, review after 2027-06-23). The record merges by folder and machine, is dropped with its folder, may ride on a restore, holds at most 64 machines a folder, and joins the keys only the owner's app may write. `folderPlaces` and every existing message are unchanged, so older apps and Hosts behave as before. Extended the "Folders that hold threads (Host and wire)" inventory entry and added a protocol compatibility section. No app change. README overview and onboarding are unchanged.
