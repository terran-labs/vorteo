### Fixes

- In Settings, Installation type stands in the same card as the installation's name and time zone again, not in a folded Advanced part below them.

## Maintenance review

`installation-name-section.tsx` draws the row in the card it stood in before; the row itself is unchanged. The two browser tests and the one in `owner-lock.test.tsx` that opened Advanced first now find the row at once; the check that a locked page reads nothing about the type is unchanged. The inventory does not describe where this row stands, so it stays as it is. README unaffected.
