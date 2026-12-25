### Fixes

- A Node starts again when its signed history holds a job command that was shortened in the middle of a character, such as an accented letter or an emoji. Before, the Node refused its own valid history at the next restart and stayed offline.

## Maintenance review

Shortening text by bytes left half a character, which the Node signed as an escape and read back as a different byte sequence. The Node now checks each stored record on the exact bytes it signed, sends a Host those same bytes, and rewrites such text before signing a new record. Any other difference in a stored record is still refused. The two places in the scheduler that shorten commands drop the half character. Existing logs are read as they are and never rewritten. README overview and onboarding are unchanged.
