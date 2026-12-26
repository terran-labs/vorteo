### Features

- Folder rows show the last activity or the lines changed, whichever is chosen under Show in the sidebar's display menu. The folder list had shown no changed lines, and the last activity only on closed folders in some themes.

### Fixes

- A saved project filter now also hides the folders outside it, which used to stay in the list and look empty.

## Maintenance review

Scope: app only; no wire or stored data change. A Space's own folder shows its Space's facts folded or open, and any other folder shows totals only while folded, so nothing is said twice. The filter makes the drawn tree smaller and leaves the stored one alone; edits, their Undo, dialogs and folds work with the whole tree, as they do without a filter, and a row dropped last lands before the hidden folders after it. Three new cases cover that drop, the totals and which folders a filter keeps. The Host's slow count for a Space that is not open and the missing count for edits on a main branch without a remote are older and recorded as limitations. The inventory has two new entries. README overview is unchanged.
