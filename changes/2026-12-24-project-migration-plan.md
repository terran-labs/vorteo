### Internal

- Added the plan for moving projects without a folder into folders. Nothing runs it yet.

## Maintenance review

`planProjectMigration` accounts for every project on every machine and gives the edits that would make the missing folders, add missing directories and archive the folders of archived projects. It writes nothing and no screen calls it. One test applies the plan through the Host's own rules and plans again. The customizations inventory gains its entry with the screen that runs it; the README is unchanged.
