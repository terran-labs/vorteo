### Fixes

- A thread with a long name in the sidebar shows its change counts or last activity again. The name shortens to make room, as it did before mid-December.

## Maintenance review

Scope: how a web sidebar row shares its width between the name, labels, counts and controls. Making the row menu always visible let the counts shrink to nothing before the name gave up any space. Labels still give way first, then the name down to its shortest form, and only then the counts. A width limit on everything beside the name keeps the menu inside the row in deeply nested folders, where the counts can still be cut short. Web and desktop only; the phone app lays rows out differently and is unchanged. No wire or stored data change. The feature inventory and README overview are unaffected.
