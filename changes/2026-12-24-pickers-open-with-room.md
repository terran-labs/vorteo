### Fixes

- A picker that normally opens upward opens downward when its button has little room above it and more below.
- A picker no longer flashes at the wrong height for a moment before it settles.

## Maintenance review

App only, in the shared picker. The side is chosen once per opening from the measured room around the button; a picker with enough room above still opens upward. One that prevents its first flash now also waits until that room is known. An independent reader found both parts ready. README overview and onboarding are unchanged.
