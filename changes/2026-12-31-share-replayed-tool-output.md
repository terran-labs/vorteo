### Changed

- The Host uses less memory when a thread's saved history contains repeated tool output from before an account or provider switch.

## Maintenance review

The Host shares identical shell output and text from tool responses during a single bounded replay. The lookup table lasts only for that read. Saved history, replay limits and the timeline sent to clients stay the same.
