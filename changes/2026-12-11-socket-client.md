### Fixes

- When a browser rejects the close code for a replaced connection, the client retries without it. Returning to a busy tab keeps the same connection if it receives traffic while the foreground check waits for a reply. A silent connection still times out.

## Maintenance review

Updated the connection behavior in the interface inventory. The three-second probe deadline and wire format stay the same. The overview and onboarding are unchanged.
