### Fixes

- The workspace hover card and the sidebar service label now use the existing translations for running and unhealthy services.

## Maintenance review

The service label helper omitted the `sidebar` prefix. The resource test now checks both keys against English translations, and the hover-card fixture uses the same keys as the app. Service selection and health checks are unchanged. The customizations inventory, README overview and onboarding need no changes.
