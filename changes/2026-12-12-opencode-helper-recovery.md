### Fixes

- Server tests block late OpenCode helper starts during teardown and report failed OpenCode helper stops. A rejected stop or timeout keeps the helper's recovery record until cleanup succeeds.

## Maintenance review

Updated the execution inventory for owned OpenCode v2 helpers. The tracker waits for every stop and reports failures together. Tests cover pending starts, both failure paths and successful retry. The README overview and onboarding are unchanged.
