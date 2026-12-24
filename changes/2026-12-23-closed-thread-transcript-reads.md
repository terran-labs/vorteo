### Improvements

- Opening a closed Claude thread reads its saved conversation from disk fewer times.

## Maintenance review

The transcript reader made one file read per record on every pass; it now serves the records from 256 KB reads and still reports a transcript that was truncated during replay. Workflow links took two passes over the whole parent transcript, also for threads that never ran a workflow: that is now one pass, and none without a saved run. Together with the tool checks, ten real transcripts of 1.6 to 198 MB replay to the same events; the middle time of five runs fell from 1783 to 454 ms at 6.5 MB and from 8261 to 1661 ms at 111.5 MB. Reading a whole conversation is still needed, because message numbers, the timeline epoch and subagent ownership are derived from all of it. README overview and onboarding are unchanged.
