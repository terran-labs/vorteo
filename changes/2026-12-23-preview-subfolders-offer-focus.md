### Fixes

- A subfolder in a folder's preview offers Focus where its row in the list does.

## Maintenance review

The folder preview. Its subfolder rows now pass the four values `FolderRow` gained; whether a folder is a Project's or a Space's own comes from its id. The existing browser tests of the preview cover it. README unaffected.
