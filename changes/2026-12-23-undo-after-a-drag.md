### Improvements

- Dragging a thread or a folder into another folder offers Undo for a few seconds, as the Move to folder dialog does. Undo puts it back where it stood; the threads drawn under it follow, and keep the folder each is filed in. The message names what moved and the folder it went to.

## Maintenance review

The folder sidebar only. `list/drop-undo.ts` plans the way back from a drop and uses the same toast, the same words and the same rule as the move picker: when something newer moved the row, Undo does nothing and says so. A drag that only reorders offers no Undo. One case table with the real sidebar actions covers a thread that sorts, a thread with a spot of its own and a folder. The drag and drop entry of the inventory describes it. README unaffected: it does not describe dragging.
