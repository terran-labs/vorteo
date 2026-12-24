### Fixes

- The sidebar's grey loading bars now show only while the list is empty. They no longer lie behind the first rows while another Host is connecting, and they end when a Host cannot be reached.

## Maintenance review

`608c3501c6` drew a short row of bars above the list for as long as any Host was connecting, also beside the rows of loaded Hosts. A saved Host that does not answer when the page loads stays `connecting` through every retry, so those bars never ended. On the web their `Animated.loop` has no native driver and restyled every bar on every frame. The short bars are gone. The full ones show while a Host loads and no row stands. `HostRuntimeSnapshot.hasEverFailedToConnect` (new, optional) records a round in which no known connection answered; the probe states cannot, since each retry sets them back to `pending`. Such a Host no longer holds up the list once another Host has loaded; with none loaded, the bars stay. `folder-sidebar-loading.browser.test.tsx` now expects no bars beside rows and gains the empty list; one case each joins `sidebar-workspaces-view-model.test.ts` and `host-runtime.test.ts`. The inventory gains "Loading bars only in an empty list". README unaffected: it does not describe loading.
