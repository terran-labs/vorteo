### Improvements

- The preview of a big folder draws the rows that fit first and the others as you scroll, instead of all of them each time the mouse comes onto the folder.

## Maintenance review

`folder-rail-preview.tsx` built a full row for every subfolder and thread in the folder each time the mouse came onto it. It now draws the rows that fill its greatest height, and 40 more each time the end comes near or the content turns out shorter than that. Thread lines in an open preview redraw only when they change. Covered by `folder-rail.browser.test.tsx`; the Folder previews inventory entry says it. README unaffected.
