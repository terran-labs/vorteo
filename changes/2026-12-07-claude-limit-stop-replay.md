### Fixes

- Show Claude usage-limit notices when rebuilding a thread from its provider transcript.

## Maintenance review

The Claude history adapter recognizes stored assistant API errors flagged as rate limits. It preserves the transcript record ID when available and formats the stop as a quota notice. Server projection and the client keep the notice separate from adjacent replies during history loads. The history tests cover a flagged stop and an ordinary reply that quotes a limit message. The manager test ties the replay formatter to the live row text. The customizations inventory now describes the Claude transcript path. The README overview and onboarding are unchanged.
