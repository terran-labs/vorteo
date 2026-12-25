### Fixes

- Pressing `/` in Settings goes to the Settings search again. Everywhere else it still opens Search.

## Maintenance review

App only. The `/` shortcut for Search, added on 23 December, took the key before the Settings search could see it. A shortcut can now say that it is off while Settings is open, and this one does. Cmd+K, Ctrl+K and Option+Space still open Search in Settings. If you give this shortcut another key, that key is off in Settings too. One row in the existing shortcut table test covers it. The Settings search entry in the inventory says how the two share the key. README overview and onboarding are unchanged.
