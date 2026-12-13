### Fixes

- The Dashboard no longer says sources need attention for a newsletter or Mira reader that was never set up. Once `dashboard/sources.json` names one of them, it is reported as before, including when its credentials are missing or its read fails.

## Maintenance review

Interface unchanged; the daemon stops listing "Newsletter read credentials are not configured." and "Mira read credentials are not configured." when `sources.json` is absent or does not name `newsletter`, `newsletterCampaign` or `syn3h`. A file that exists but cannot be read still reports both, because it names nothing that can be checked. Observations already recorded keep their old notes until the next hourly observation replaces the latest one. A case table in the dashboard history suite covers an absent file, a file naming neither source, a half-configured newsletter and a configured Mira reader that fails. Updated the Installation dashboard inventory entry. No wire change. README overview and onboarding are unchanged.
