### Fixes

- Commits are checked for access tokens and private keys before they enter history. Optional local settings also refuse private text and a wrong commit author.

## Maintenance review

Added the staged commit safety entry to the inventory and the hook's settings to the publication hygiene guide. The Gitleaks scans before a push and in CI are unchanged. The hook's test runs with the other commit checks in CI. README overview and onboarding are unchanged.
