### Fixes

- While you drag a thread or folder and the list scrolls under a still mouse, a folder that has scrolled away no longer opens.
- A notice or section that appears above the list during a drag no longer moves the row you are holding.

## Maintenance review

The draggable tree list on the web and in the desktop app (`draggable-tree-list.web.tsx`), which the folder sidebar and the project list share. It worked out the place under the pointer only when the pointer moved or the rows changed; it now does so when anything scrolls during a pointer drag. A drag by keyboard goes from row to row and is left alone. The held row's shift is measured in the page's layout instead of within the list, and the elements around the list are watched for size during a drag, so what appears above the list is corrected like rows inside it. Outside a drag nothing listens.

Tests: one browser case scrolls a closed folder away from a still pointer; the case for a folder that opens during a drag also puts a notice above the list. The drag and drop entry of the inventory describes both. README overview and onboarding are unchanged.
