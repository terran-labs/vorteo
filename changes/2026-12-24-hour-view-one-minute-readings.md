### Improvements

- The Quotas Hour view draws your last three hours from the Host's one-minute readings, so recent use shows minute by minute. It needs a Host with this update; with an older one it keeps the widely spaced readings.

## Maintenance review

The Hour view has its own query, active only while it is selected and the daemon advertises `features.providerUsageRecentHistory`. It replaces each window's history for the hour lanes alone, so the Week view, the footer charts and account ranking read the same data as before. Provider lookups are unchanged. The inventory's usage entry names the Hour view. README overview and onboarding are unchanged. Not installed.
