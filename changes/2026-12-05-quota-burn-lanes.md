### Features

- The Quotas card draws each account as a burn lane: now is the left edge, height is what is left, and the line falls at the account's pace. Resets and projected run-outs are marked and named beneath the lane.
- The sidebar footer's quota chart shows the same lanes in miniature over one shared week, so accounts compare at a glance.

### Fixes

- Running low is visible in warm themes, and an account under 10% reads red instead of matching a healthy one.
- Resets that do not change what an account can use no longer draw unexplained ticks.

## Maintenance review

Interface only, from the usage data the daemon already sends: no daemon or protocol change. The Open questions entry describes the lanes, marks, labels and the miniature footer cells. The lane's pace uses the daemon's run-out projection when present and otherwise the window's average under the daemon's own guard, replacing the sidebar chart's separate 24-hour rule; a daemon-side forecast is planned separately. The lane key stays on the quotas footer. Unit tests cover the lane model, labels and label placement; the component test covers the row. README overview and onboarding are unchanged. Not installed.
