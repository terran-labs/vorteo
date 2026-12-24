### Fixes

- A project's folder shows the project's own logo in the folder sidebar, its collapsed rail and a thread's Move to project entry, instead of the first letter of its name. A project without a logo keeps its letter.

## Maintenance review

App only. `folders-view/list/place-icons.tsx` reads the logos once around the folder sidebar with the existing `useProjectIcons` cache, and `FolderPlaceIcon` takes its own from there, so no row asks for a logo and an update of a thread redraws none. Nothing is read while today's list is drawn. The Demo keeps letters. The Project colours entry of the inventory says so. README unaffected.
