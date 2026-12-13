### Fixes

- A failed System services maintenance attempt that a later reviewed recovery resolved no longer asks for attention on System Health. Before, it kept counting whenever the recovery itself found the service ready on its previous runtime.

## Maintenance review

Updated the System status and restart controls entry and the protocol compatibility guide. Adds an optional `resolvedBy: { requestId }` to the owner's service queue view, sent only for `recoveryLink=1`, which interfaces send only when their protocol exports `SERVICE_RECOVERY_LINK_REPLY`. Needs both the updated coordinator and interface. README overview and onboarding are unchanged.
