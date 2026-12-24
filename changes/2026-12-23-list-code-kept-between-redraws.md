### Improvements

- The pinned list, the checklist, the message queue and the sidebar grouped by status redraw less while something else on the page changes.

## Maintenance review

The React Compiler silently skips a function that writes a ref while it renders, holds a `finally`, or hands an object with a ref setter to a scroll view. Five functions of the sidebar and the draggable list were skipped for these reasons and kept nothing between redraws. They are compiled again; what they do is the same. README unaffected: nothing it describes changes.
