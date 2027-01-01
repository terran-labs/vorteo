### Fixes

- Cancelling an in-flight session file download now sends a binary cancel frame (`FileCancel`) to the Host so the server stops reading and sending the remaining file bytes immediately instead of continuing to consume bandwidth until the end of the file.
- Added structured diagnostic logging in the download store when a direct HTTP download falls back to the session socket (either because the active connection has no direct HTTP target or because `fetch` fails with a `TypeError`), omitting tokens and credentials so fallback causes are visible without leaking secrets.

## Maintenance review

Added `FileTransferOpcode.FileCancel` (`0x13`) in `packages/protocol` with the `server_info.features.fileTransferCancel` capability flag so older Hosts never receive unknown cancel frames, wired `DaemonClient.streamFile` to emit `FileCancel` on abort, added per-source abort tracking and `dispose()` cleanup in `WorkspaceFilesSession` plus `AbortSignal` support in `streamExplorerFile`, allowed read-only clients to send `FileCancel` in `Session.handleBinaryFrame`, and logged secret-free fallback diagnostics in `packages/app/src/stores/download-store.ts`.
