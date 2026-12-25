### Maintenance

- Browser tests for rewinding, copying a selection and closing menus follow the current confirmation and menu focus.

## Maintenance review

Scope: browser test helpers and specs. Rewind asks for confirmation, a menu answers Escape once it has focus, and the gate holds every message that ends a rewind so the pending state can be observed. No app code changed. README overview and onboarding are unchanged.
