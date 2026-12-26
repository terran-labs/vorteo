### Maintenance

- Browser tests for provider upgrades, sidebar row menus, sidebar title width and rewinding follow the current interface.

## Maintenance review

Scope: browser test helpers and specs. The upgraded provider program runs under its own command, because the model list is reused for a minute per command. The row menu rests at half strength, so its test compares strengths at rest, on hover and after closing. The title is measured at the box that fades it, and its last step still fails because diff stats give way to a long name. The rewind gate also holds fetch replies that carry the thread's state. No app code changed. README overview and onboarding are unchanged.
