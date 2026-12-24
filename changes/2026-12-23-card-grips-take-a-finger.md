### Fixes

- The grip under Pinned now follows a finger in Chrome on a touch screen. Before, the row beside it took the press and scrolled the list.

## Maintenance review

Chrome moves a finger's press to the nearest element that answers a click, and the shared card grip had no click handler. The press went to the neighbouring row, whose scrolling then cancelled the drag. The grip now has an empty click handler on the web, so it is a candidate and wins the press at its own place. Mouse and native drags are unchanged. A browser test drags the grip with a real touch. No protocol, daemon or stored-data change. The change sits in the grip all cards share, but is proven only for Pinned. The Folder sidebar header entry of the inventory describes it. README unaffected.
