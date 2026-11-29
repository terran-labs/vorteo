### Fixes

- Lean Factory verifies the private Host directory behind a Delivery artifact link and holds an unfinished release if that directory cannot be verified after a restart.

## Maintenance review

Linked Delivery checks directory custody, managed Dev bind reachability and the prepared link before use. The check applies to the configured managed installation. Artifact digests continue to verify the release contents.
