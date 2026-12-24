### Improvements

- A thread name too long for its desktop tab fades out at the edge, as names in the sidebar do, instead of ending in dots. A name that fits is unchanged.

## Maintenance review

`workspace-desktop-tabs-row.tsx` draws the label with the existing `FadingSingleLineText`. Tab widths are still measured from the plain label, and the tooltip still gives the whole name. Native tablets clip the name, as that component does everywhere. No inventory entry describes how a tab shortens its name, so none changes. The README overview is unaffected.
