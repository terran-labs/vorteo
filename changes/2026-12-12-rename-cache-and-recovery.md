### Fixes

- Keep regenerated suggestions when reopening Rename, and recover title generation capacity when a provider session finishes closing.

## Maintenance review

Rename prefers the current explicit set and can reuse cached or running suggestions while other workspaces are generating. Retry checks for a current set without requesting alternatives. Naming recovers a slot when its temporary session is no longer owned by the agent manager. Updated the automatic naming entry and metadata generation guide. README overview and onboarding are unchanged.
