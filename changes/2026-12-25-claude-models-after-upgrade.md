### Fixed

- After you upgrade Claude Code, refreshing its account shows the new models at once. The old list could stay for up to a minute.

## Maintenance review

Scope: `model-discovery.ts` and `agent.ts` in the Claude provider. Remembered model lists and failed attempts were kept per configuration folder, sign-in type, endpoint and command, none of which change when the CLI is upgraded in place, so even a forced refresh reused the old answer for a minute. They are now also kept per CLI version, which the refresh already reads just before, so no extra process starts. The version is used rather than the file's identity because a launcher script or version manager can change the CLI while the file stays the same. Forced refreshes still ask an unchanged CLI at most about once a minute. The list saved on disk and the idle sign-in renewal stay per account, so an upgrade neither empties the list while a sign-in is renewing nor renews it twice. When the version cannot be read, the account's latest answer is reused as before, so an upgrade can then still take a minute to show after a forced refresh. No wire, storage or interface change. README overview and onboarding are unchanged.
