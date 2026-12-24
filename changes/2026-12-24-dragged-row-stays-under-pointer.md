### Fixes

- When a closed folder opens during a drag, the thread or folder you are dragging stays under the pointer. Before, it jumped away by the height of the rows that appeared above it.

## Maintenance review

The draggable tree list on the web and in the desktop app, which the folder sidebar and the project list share. Two corrections were made for one movement: the list's own `layoutShift`, and dnd-kit, which measures the held row again when rows are added or removed. The list now hands dnd-kit the place measured once the drag has started (`measuring.draggable`), so only `layoutShift` corrects; it is now also worked out when the rows change without changing the list's height, as when a thread sorts past the held one. The start of a drag, where rows fold, and the place of a drop, which goes by the pointer, are as before. Not corrected any more: something that appears above the whole list during a drag, such as a notice, which moves the held row with the list. The browser case for a folder that opens during a drag now has the folder above the dragged thread and also checks that the thread stays under the pointer. The drag and drop entry of the inventory describes it. README overview and onboarding are unchanged.
