### Maintenance

- The compatibility guide now says what happens when a profile's last worker link is removed by deleting the linked profile: its threads choose their own workers unless delegation is off.

## Maintenance review

The deletion test in `profiles/library.test.ts` still expected an empty frozen team after the last helper was removed. It now expects no team and delegation still on, matching optional worker links. `docs/protocol-compatibility.md` no longer promises that an empty list limits the thread. No behaviour change. README is unchanged.
