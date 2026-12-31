### Changed

- The daemon releases older idle sessions sooner when their recoverable histories exceed 100,000 rows. Threads reopen on demand.

## Maintenance review

Only histories that support passive reads count toward early release after five idle minutes. Existing session and queue checks still decide whether release is safe. Runtime metrics now separate idle rows from the open total. The closed history cache keeps its existing limits.
