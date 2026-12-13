### Fixes

- The Quotas card marks when capacity returns even if several windows reset seconds apart or the reset falls at the end of the displayed week.
- The chart marks exhaustion at the reported run-out time, shows positive quota in amber when nearly empty, and rounds approximate times in the display time zone.
- Account headings, summaries and Best now use active readings. The footer button also announces projected exhaustion.

## Maintenance review

Updated both descriptions of quota lanes in the customizations inventory. The regression tests cover closely spaced resets, the end of the week, exhaustion, stale allowances and fractional time zone offsets. The usage payload, README overview and onboarding are unchanged.
