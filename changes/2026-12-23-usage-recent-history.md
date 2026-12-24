### Features

- The Host can send each usage window's last three hours of readings at the one-minute resolution it already records, when a client asks for them. This is what an hour-scale quota chart needs; the week charts and their data are unchanged.

## Maintenance review

Usage lists gain an optional per-window `recentHistory` (up to 180 points, oldest first), sent only when the request sets the new optional `recentHistory` flag and advertised as `features.providerUsageRecentHistory`. The existing `history` field, the stored file, the sampling interval and provider lookups are unchanged; `ProviderUsageHistory.withRecent` reads the stored series after the list's last switched-off check. `DaemonClient.listProviderUsage` accepts the flag and leaves it out of the request unless asked. One usage service case covers it: 200 one-minute samples list 96 thinned points and no recent series, and 181 one-minute points when asked. No app code asks for the field yet; the Quotas Hour view will. The inventory's usage entry is updated. README overview and onboarding are unchanged. Not installed.
