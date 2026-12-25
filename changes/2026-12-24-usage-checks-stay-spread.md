### Fixes

- Claude accounts are checked at different minutes again after the computer sleeps or every check fails at once. They used to fall into step and stay there.

## Maintenance review

Accounts were spread over the three-minute interval only on their first reading and after a refresh by the owner. On this Mac, failed first checks after a restart and later sleep lined all three up, and they stayed together for hours. `ProviderUsageService.pollDelayMs` now acts whenever more accounts are read at the same moment than the interval needs, and moves their next checks a minute apart. The shortest gap this makes is two minutes, because Claude refused about four in ten checks made one minute after another.

No refusal came of it: in the three hours after the slower checks were installed, Claude refused none of about 110, against 167 refusals in the four hours before. The existing spread test now covers a sleeping computer. The inventory entry "Account reset credits" is updated. The README overview is unaffected.
