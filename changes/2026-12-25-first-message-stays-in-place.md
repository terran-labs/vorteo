### Fixes

- The first message of a new thread stays where it is when the thread starts. Before, it moved 8 pixels to the left, and an attached picture turned grey for a moment.
- Messages no longer move sideways just after a thread opens in a wide window.

## Maintenance review

Scope: the message column and picture previews. A draft drew its first message across the whole pane, while a thread uses its text column. A draft in the focused pane now uses that column from the start. The column was also measured after the first paint on web, so every thread moved its messages once on opening. It is now measured before that paint. Picture previews are shared through `attachments/shared-preview-url.ts`: a second view of the same picture draws it at once, and its memory is released five seconds after the last view closes. Before, each view loaded the picture again. Column widths, saved sizes, phones and the native column layout are unchanged. The space kept for pictures that are still loading is also unchanged. App only; no wire or stored data change. The feature inventory and README overview are unaffected.
