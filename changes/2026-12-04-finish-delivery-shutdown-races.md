### Fixes

- Daemon shutdown preserves a child’s finish report when its notification is refused and removes the saved subscription when the coordinator accepts it.

## Maintenance review

Updated the deferred agent message inventory to describe finish report recovery. The shutdown change uses the existing delivery receipt and subscription store. README onboarding and the wire protocol are unchanged.
