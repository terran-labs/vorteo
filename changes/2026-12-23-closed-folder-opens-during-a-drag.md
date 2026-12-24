### Improvements

- Hold a dragged thread or folder over a closed folder for about half a second and the folder opens, so you can put it at a place inside. It closes again when you let go. A thread you folded in it stays folded.

## Maintenance review

The folder sidebar on the web and in the desktop app. The tree list tells its owner where the dragged row would land (`onOver`, optional); `list/drag-open.ts` holds the timer and draws the closed folder open for the drag alone, so no fold is saved. Outside a drag the rows are passed on as they are. The rows inside go through the same thread folding as the rest of the list. One browser case in the folder layout suite and one unit case for the folded thread. The drag and drop entry of the inventory describes it. README unaffected: it does not describe dragging.
