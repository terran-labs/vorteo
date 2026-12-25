### Fixes

- **Recreate thread** on the "Profile permissions changed" warning works again. It opens the choice between switching this thread and starting a new one with the profile's updated permissions.

## Maintenance review

App only. Since 11 December, choosing the profile a thread already runs refreshes only its saved model and reasoning. The warning's button chooses that same profile, so it did the same and the permissions stayed as they were. The rule now lives in `agentProfileApplyAction`: the profile already in use gives `model`, and a caller that passes `recreate` gets the switch or the new thread instead. Only the permission warning passes it; choosing the same profile in the composer behaves as before. One case in the existing rule test covers both. The inventory entry already describes the working button. README overview and onboarding are unchanged.
