### Improvements

- A Node can hold new jobs back for a limited time, let every accepted job finish and its result be read, and then update itself. Hosts start asking for this in the next beta.

## Maintenance review

The Node half of automatic updates, ahead of the Host half so that its release can be named by the Host. The Node owns the wait and ends it by itself after at most 30 minutes, when its owner pauses the queue or when automatic updates are switched off, and leaves at least 90 minutes between waits across all linked Hosts. It never stops a job. An automatic update also waits until finished results were read, for at most ten minutes each, because job records live only in memory. A Host that does not send the new optional field sees no other change. An independent reader cleared it. Not tested: a real automatic update. README overview and onboarding are unchanged.
