### Features

- A folder can have its own directory on each of your machines. Set preferred place shows a field for every machine, and a thread started in the folder uses the directory on the machine it runs on.

## Maintenance review

The interface half of per-machine folder directories. The first machine stays in `folderPlaces`, so an older app or Host keeps reading it; further machines go in `folderPlacesByServer`, written only when the Host advertises `folderPlacesPerMachine`. Folder settings offers a choice of machine when a folder has more than one, and tidy undo restores every machine's directory. Extended the "Folders that hold threads (Host and wire)" inventory entry and two existing tests. README overview and onboarding are unchanged.
