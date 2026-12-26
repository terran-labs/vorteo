### Maintenance

- Seven browser tests that failed in the beta's GitHub run follow the current menus, and no longer depend on how fast the page loads.

## Maintenance review

Scope: browser test helpers and specs. A menu takes focus itself when it opens, so the shared helper accepts focus anywhere in it. A finished provider refresh reads the command list once more, so that test allows two reads and none after. The send shortcut test no longer waits for its running thread to finish. The theme, Settings and release note tests wait for, or avoid, controls that are still moving. No app code changed. README overview and onboarding are unchanged.
