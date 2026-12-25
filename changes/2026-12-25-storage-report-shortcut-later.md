### Maintenance

- The storage report starts with its full command in this release. Its `npm run` shortcut follows separately, because the live page treats any change to a package file as a dependency change.

## Maintenance review

Scope: the two `storage:report` entries leave the root and server package files, and the guide, the inventory and the script's usage line name the direct command. The report itself is unchanged. The shortcut returns through main together with a live page guard that ignores ordinary npm scripts. README overview is unaffected.
