### Changed

- When idle threads hold over 100,000 timeline rows, the Host reports how many rows are recent, excluded from early release or eligible. It counts rows by the first check that prevented release and reports how many eligible rows were released or affected by errors.

## Maintenance review

The idle check reads row counts and session identity without copying every agent record. Each summary describes the start of one pass. It contains no thread identifiers or message content. Releasing a session can move rows into the closed cache, so these counts do not measure memory freed. The five-minute grace period and safety checks are unchanged.
