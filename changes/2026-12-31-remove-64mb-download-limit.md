### Fixes

- Removed the 64 MB file download limit on session-socket downloads (used over relay, routed hosts, SSH, or when direct cross-origin fetch falls back) and inline clip playback so large videos and files can be downloaded without failing at 64 MB.
- Added chunked streaming (`DaemonClient.streamFile`) for session downloads with live download progress and immediate cancellation, eliminating 2x to 3x in-memory file copies on web and streaming chunks directly to disk on native devices.

## Maintenance review

Added `DaemonClient.streamFile` in `packages/client/src/daemon-client.ts` (reusing the existing server binary file transfer frames with no server or protocol changes) and updated `download-store.ts`, `use-file-explorer-actions.ts`, `use-file-download.ts`, `shared-attachments.tsx`, and `workspace-clip.web.tsx` to stream without `MAX_SESSION_DOWNLOAD_BYTES`.
