### Fixes

- `paseo daemon status` no longer reports a running, password-protected daemon as unreachable on a busy machine. Connecting includes the daemon's password check, which is slow on purpose, and status gave the whole connection 1.5 seconds; it now allows 5. A daemon that is not listening is still reported at once, and the 1.5 second limit on fetching status details is unchanged.

## Maintenance review

Scope: the connection deadline of the CLI status probe. No wire or stored-data change. A daemon that accepts connections but never answers now takes up to 5 seconds to be reported unreachable, was 1.5. Found through the nightly CLI test for status with a password, which is unchanged. README overview and onboarding are unchanged.
