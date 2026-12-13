### Fixes

- A native helper failure verified as recovered no longer asks for attention on System Health.
- A failed session host install stops asking for attention once a later observation confirms that the matching launchd job is answering. The existing review rules still apply to restart and removal failures.

## Maintenance review

Updated the System status and restart controls entry for helper failures verified as recovered and session host failures the live status shows resolved. Interface only; no protocol change. README overview and onboarding are unchanged.
