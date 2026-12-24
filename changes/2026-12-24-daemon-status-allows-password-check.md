### Fixes

- `paseo daemon status` allows 5 seconds to connect when it sends a password or the local credential, was 1.5. The daemon checks the credential before it answers, and its password check is slow on purpose; on a busy machine that is the likely cause of a running, password-protected daemon being reported unreachable, as one nightly CLI test run showed. This is not proven: the failure appeared in one of four full runs checked and could not be reproduced locally. Connections that send no credential keep 1.5 seconds, and so does fetching status details.

## Maintenance review

Scope: the connection deadline of the CLI status probe. No wire or stored-data change. A daemon that refuses connections is still reported at once. A daemon that accepts a connection and never answers, or a `--host` machine that silently drops traffic, now takes up to 5 seconds to be reported unreachable when a credential is sent, was 1.5. The nightly CLI test for status with a password is unchanged. README overview and onboarding are unchanged.
