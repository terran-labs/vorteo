### Tests

- Two server tests no longer fail on a slow or busy machine.

## Maintenance review

Tests only. The queue test delivers 38 messages that are each synced to disk several times, and gave them one second; it now has twenty. The skills test learned from a folder watcher that a save was applying, which on macOS can arrive after the save is over; it now looks once per event loop turn and writes synchronously. Neither showed a fault in the queue or the skills controller. No inventory entry changes. README unaffected.
