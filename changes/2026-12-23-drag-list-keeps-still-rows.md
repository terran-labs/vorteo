### Improvements

- Opening a thread or folding a folder no longer redraws the drag handling of every row in the sidebar's folder list.

## Maintenance review

The drag list wrote a ref while it drew, so the React Compiler skipped it and it handed its rows new sensors on every draw. The ref is now written after drawing; dragging reads it as before. README unaffected: nothing it describes changes.
