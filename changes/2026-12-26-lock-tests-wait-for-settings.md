### Maintenance

- Four installation tests wait until shared settings have reached every environment before they lock settings, so a slow computer no longer makes them fail.

## Maintenance review

Tests only; no check changed. While a settings change is still being delivered, the app rereads settings every five seconds and shows its locked form before the test can press the control it expects to be refused. The app is right to do so and is unchanged. README overview and onboarding are unchanged.
