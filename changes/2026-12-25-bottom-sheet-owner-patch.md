### Fixes

- A sheet on a phone no longer opens after the screen that asked for it has gone, with nothing left to close it.

## Maintenance review

Scope: `patches/@gorhom+bottom-sheet+5.2.14.patch` and its comment in `scripts/postinstall-patches.mjs`, taken unchanged from the reviewed sheet fix; its tests and documentation follow in the next beta. It lands ahead of the rest because the live checkout installs a changed dependency patch only from `main`. A checkout that already has the patched package needs `npm install` twice, because the first run removes the old copy.
