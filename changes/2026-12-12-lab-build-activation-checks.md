### Fixes

- Check the installed Host and coordinator builds when copying a Lab checkout and before selecting the built release.
- Preserve a Host-only rollback when a Lab update stops before the coordinator swap, and verify both releases before reporting success.
- Record Lab source details under the checkout lock and explain how to restore self-updates when an installed release has no source commit.

## Maintenance review

The live development guide and inventory describe the activation checks, copy-time source records, and recovery for older release markers and partial updates. This change does not affect README overview or onboarding.
