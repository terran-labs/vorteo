### Improvements

- Opening a closed Claude thread is several times faster: its saved records are no longer checked against formats they cannot have.

## Maintenance review

`deriveClaudeToolDetail` tried a union of 33 tool shapes for every tool call in a transcript, and each miss built an error. It now looks the shape up by tool name; every branch already matched one exact name, so the result is the same. The task-notification schemas run only on records that carry the marker, and the legacy subagent id search serializes a tool result only when it can name one, which leaves images alone. This applies to live messages too, where the saving is small. README overview and onboarding are unchanged.
