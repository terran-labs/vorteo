### Changed

- Nova Bridge stops requesting an unreadable original transcript until the thread changes. It keeps the history gap visible across restarts and still retries temporary failures.

## Maintenance review

The bridge recognizes the specific refusal returned by the Host. It saves the thread update time and a fingerprint of its tasks, journal and pending permission IDs in a nullable column on the existing error record. Older errors remain eligible for retry. Restoring access alone does not trigger an automatic read. Manual reads, saved cursors and access checks stay unchanged.
