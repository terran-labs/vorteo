### Features

- Settings › Threads › Projects without a folder moves your remaining projects into folders when you ask. It shows which folders it will make, copies the sidebar first, and leaves projects, threads and settings as they are. A project whose folder you removed is listed with "Make a folder".
- The project screens and the "Show project screens" switch are gone: folders do what they did. `vorteo project` still works and says so.

## Maintenance review

Scope: the settings section that runs `planProjectMigration`, and removal of the Projects settings list, New thread's project picker, its remembered choice and the device switch. Updates "Folders stand in for projects (interface)" and adds "Projects without a folder" in the customizations inventory. The move runs only when the owner confirms it; nothing stored is changed by installing this. Needs `features.projectMigration` on every connected Host.
