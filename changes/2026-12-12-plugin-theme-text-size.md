### Fixes

- Chat text uses the saved content size when a plugin theme is first selected on web.

## Maintenance review

The appearance provider writes the selected plugin theme with the user's typography, content width and syntax colors before activating the slot. The appearance test checks what the runtime sees at activation. The theme guide and customizations inventory document the order. README overview and onboarding are unaffected.
