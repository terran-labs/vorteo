### Fixes

- Folding or opening a folder no longer draws every other folder row again.

## Maintenance review

A change to the sidebar's saved state hands over all folders as new objects, so every folder row counted as changed although only one was. The list's row keeper now compares a folder by its fields. The existing test for unchanged rows builds its folders anew on every update, as the sidebar does. No visible, wire or stored change. README and onboarding are unaffected.
