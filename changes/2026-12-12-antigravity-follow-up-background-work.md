### Fixes

- Follow-up messages keep Antigravity background commands and timers running. Stop still cancels the work.

## Maintenance review

The ACP adapter can deliver a new prompt while the provider waits on background tools. Antigravity opts into this behavior for commands and timers after its reply settles. The provider can then end the previous prompt itself. The daemon reports a pending handoff without cancelling the turn and keeps owner answers in the durable queue until the provider can accept them. The Antigravity inventory documents follow-up delivery and explicit Stop. This is a provider runtime fix with no onboarding change.
