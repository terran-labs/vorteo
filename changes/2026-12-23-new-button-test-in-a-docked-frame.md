### Fixes

- No visible change: the test for New > Folder above the folder list can now draw the docked frame it needs.

## Maintenance review

Test only. The browser tests' stand-in for the style library had no `updateTheme`, so the New menu test stopped before it drew anything. The stand-in now takes a theme update, and the test puts the floating frame back after every case, also when one fails. It opens the menu afresh once the folder dialog can answer. The test page gives the list a layer of its own, as the app does; without it Pinned covered the open menu. No inventory entry changes. README unaffected.
