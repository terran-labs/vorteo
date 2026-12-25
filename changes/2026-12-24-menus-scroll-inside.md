### Fixes

- A menu or picker that is taller than the space on screen scrolls inside instead of running off the edge, also while a phone's keyboard is open.

## Maintenance review

App only. Menus, submenus, pickers, hover cards and tooltips take their height and width limits from the visible part of the page, which on the web follows the on-screen keyboard and the safe areas. The `scrollable` option of the in-app menu is gone, because every menu now scrolls when it must; the plugin API is unchanged. An independent reader found it ready. Two known gaps: the phone and tablet apps give no sign that a menu holds more rows, and a picker opened above its button can sit slightly off while Safari pans the page. README overview and onboarding are unchanged.
