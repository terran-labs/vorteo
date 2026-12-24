### Fixes

- Rows in lists you can reorder, such as the thread list grouped by status, saved profiles and queued messages, can keep their last drawing when nothing in them changed. Before, every row was drawn again each time.

## Maintenance review

`SortableItemInner` in the web draggable list wrote a ref while rendering that nothing read. That one write made the React Compiler skip the component, so no row could reuse its last result. The ref is gone and dragging is unchanged: dnd-kit's own listeners start it. No inventory entry describes this. README unaffected.
