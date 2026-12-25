### Fixes

- The Host keeps running when a helper program it started stops listening partway through. Before, this could stop the whole Host and every running thread with it, for example during a file transfer to or from a Node.

## Maintenance review

A child process that closes its input makes a later write fail twice: through the write itself, and as an `error` event on the stream. Where nobody listened for the event, it became an uncaught exception and ended the Host. The Node transfer helper, the Codex app server connection, the working folder check, the Git commands of a source batch, the macOS Keychain write and Factory's GitHub request now listen. Each still reports the failure through the command's own exit, error or timeout. The Codex connection logs only the error code. Two tests, one for a transfer and one for a Codex child, fail without the listener. README overview and onboarding are unchanged.
