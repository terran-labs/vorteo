### Fixes

- Wait for interrupted commands to record their cancellation before shutdown. Keep the command option and account name on eligible connections when capabilities refresh.
- Ask before running commands when the editor cannot verify keyboard input. Show tabs and other hidden characters, and keep Stop available after a send error.
- Keep read-only connections restricted across reconnects. Reject commands in internal or archived threads and report when a command has already finished before Stop.
- Keep leading spaces in the submitted draft when deciding whether Send or Queue should run a command.
- Stop the command’s process group even if its shell exits first. Report when cleanup cannot be confirmed.
- Quote unverified command records inside prompt objects.

## Maintenance review

Merged main's delivery shutdown changes and kept both inventory entries. Updated the owner command entry to cover confirmation, Stop, archive, shutdown and connection-specific updates. The overview and setup instructions stay the same.
