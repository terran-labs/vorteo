### Fixes

- Open thread goes to the end of the conversation for a pending approval, even when no timeline position was saved. Questions still use their recorded position.

## Maintenance review

Issue #660. The daemon keeps a provider-supplied request time and records the timeline position for live requests. Older approvals can open without a saved position. Focused agent-manager and Open questions cases cover provider-timed requests and the separate approval and question targets.
