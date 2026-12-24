### Fixes

- Undo after dragging a thread or folder no longer moves another thread that was placed somewhere else while the first move was being saved.
- While you drag with the keyboard, a notice that appears above the list no longer changes where the row lands.
- Holding a finger on a pinned folder or workspace opens its menu again, in browsers that report a long press.
- The question before archiving a workspace now counts threads as elsewhere in the sidebar when the thread that started them is.

## Maintenance review

Fixes from the independent reading of the folder sidebar's dragging, pinned rows and archive question. Undo (`drop-undo.ts`) compared the spots from before the Host was asked with those after it answered; a move now reports the spots right before and after its own save (`onSaved` in `model/actions.ts`), for the drop and for the Undo. The web tree list looks up a target during a keyboard drag only for an arrow key; it did so again when the layout changed and when the row was let go, from a place on the screen the rows had left. The folder row takes a held finger as a right click only where the pinned line says it is not dragged. The archive count files a nested thread where the top thread of its chain is.

Tests: one new case for Undo with other threads dragged while the Host is asked, one for the keyboard drag, and the pinned folder and archive cases are extended. The drag case checks which row is under the pointer instead of distances, and the archive cases check the counts instead of the English words. The drag and drop, folder menu order and archive entries of the inventory describe the changes and two known limitations of Undo. README overview and onboarding are unchanged.
