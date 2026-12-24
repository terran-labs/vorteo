### Fixes

- Cancelling a restart or an install reaches the Host at once, even while the coordinator still waits for it to save its threads. Two of the three cancel paths used to wait for that save, which can now take up to a minute.

## Maintenance review

Scope: `execution-installation/restarts.ts` and `release-upgrades.ts`, following the quicker restart save. A cancelled restart request releases its hold immediately when a pass is running, and a later pass retries an unconfirmed release as before. An installer hold still being taken is released at once and stays recorded until it is confirmed after that attempt settles. Cancel install on a queued Host job already did this. No protocol change. The installation reference is updated; the inventory entry covers this behavior and the README overview is unaffected.
