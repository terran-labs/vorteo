### Fixes

- An account keeps showing its last usage reading when a usage check fails, and after a restart, for up to 30 minutes. Before, one failed check wiped the account's plan and usage until a check succeeded, so "Move threads in this order" passed over every account with "its reading shows no plan" and threads waited. The kept reading shows the time it was really taken and a line saying the last check failed.

## Maintenance review

`LastGoodReadings` in `services/quota-fetcher/last-good-readings.ts` remembers each account's last good reading, saves it beside the usage history and hands it out, marked `usage-check-failed` and with its own `fetchedAt`, in place of a check that ended in an error. The limit is 30 minutes, the age the account order already accepts for a reading Claude throttles; a usage reset, a sign-in change, a dead sign-in or switching the account off forgets it. Observers, back-off and history still receive the failed check. The account order treats the kept reading as it treats a throttled one, and the signed-out check does not read it as proof of a working sign-in. One case joins `service.test.ts`. The inventory's Account order selection entry names the kept reading. README unaffected.
