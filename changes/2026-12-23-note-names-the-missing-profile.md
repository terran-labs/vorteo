### Improvements

- When a new thread cannot start on the profile you used last, the note beside the chooser names that profile and says what the thread uses instead, or says that the profile was removed. Before, it only said that the last-used profile was unavailable.

## Maintenance review

`missingProfileNote` in `agent-profiles/library/new-thread-start.ts` writes the note from the saved profiles and the profile the draft is on now. It stays silent until the saved profiles are known, so a profile is never called removed while they load. When the note appears and when it goes is unchanged. The text is English only, like the pay-per-use note in the same place. The earlier version had this note.

Tests: `new-thread-start.test.ts` gains the named profile, an earlier ID of it, a removed one and the wait. The entry "Reusable launch profiles" of the inventory describes it. README unaffected.
