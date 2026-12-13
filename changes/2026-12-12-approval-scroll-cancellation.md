### Fixes

- Dragging through the transcript on iOS or Android cancels an unfinished approval jump and keeps later approval history from moving the reader.

## Maintenance review

Connected native transcript drag intent to the existing approval jump guard. The browser component test delivers a held response after the viewport cancellation callback.
