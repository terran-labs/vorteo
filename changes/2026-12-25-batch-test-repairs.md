### Maintenance

- Two app test files now provide the icon of the new Stalled mark, and a sidebar test no longer counts a folder's hover preview as part of its list.

## Maintenance review

Tests only, found by the final run of the batch after 26.12.2500. The two files mock the icon library and failed to load without the new icon. The sidebar test failed once in a full run because the pointer rested on the folder and its preview draws the same rows; it passed three times alone. No behavior changes.
