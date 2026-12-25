### Maintenance

- Agent providers no longer load the stored usage readings, and with them every message schema, to recognise one marker.

## Maintenance review

The marker of a kept usage reading moved to a small file that loads nothing. Through the sign-in check, the Claude provider had started to load all message schemas, and its large-history test ran out of its fixed memory. No behaviour change. README overview and onboarding are unchanged.
