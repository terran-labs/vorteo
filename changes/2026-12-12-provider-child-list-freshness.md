### Fixes

- On a host that can report restored child lists, revisiting a provider child list after its 30-second reuse window refreshes the list in the background, so history changes that arrived without an update can correct the rows and counts.

- Listing an unloaded thread returns provider child rows already restored from saved history without resuming the thread.

## Maintenance review

The client retains cached rows while an expired list refreshes. Concurrent readers share one request, and a failed refresh leaves the list eligible for retry. The daemon keeps its existing access checks and reads only in-memory descriptors. The client requires the new optional host capability before re-reading a list on expiry. The inventory describes the reuse window, background refresh, and saved-history reads.
