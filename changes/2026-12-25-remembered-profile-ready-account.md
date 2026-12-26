### Fixes

- A new thread opens on the profile you used last again, even when the first account for that profile's provider is signed out or not installed. The draft used to fall back to manual settings with no notice. If no account is ready yet, the profile is applied as soon as one is.
- Choosing a profile for a new thread no longer does nothing when the first matching account isn't ready and another one is.

## Maintenance review

Scope: App only. Since 26.12.1301, New thread restores the last profile without naming the restored account. The picker then took the first account of the profile's provider type, ready or not. The draft form ignores an account that is not ready, so it dropped the profile, and the start step had already recorded it as applied. A draft now takes the preferred account when it is ready, otherwise the first ready one, and the start step waits until an account is ready. If the owner changes the account, model, mode or thinking level while it waits, including from the command center, the profile is not applied. Changing only a provider feature during the wait does not count. Existing threads and accounts the owner presses are chosen as before, and the Host still routes the launch. The provider recovery browser test now sets the last-used profile directly, because only a launched profile is remembered. It also turns the built-in Claude account off, since the SDK's bundled CLI keeps that account ready. No protocol, daemon or stored-data change. README overview and onboarding are unaffected.
