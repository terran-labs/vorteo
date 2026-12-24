### Fixes

- "Move threads in this order" now moves a thread stopped at a usage limit onto your next Claude Pro or Max account with room. It had refused every account, because Claude's usage reading usually does not say whether extra usage is on and the mover required it to say "off". An account whose reading says extra usage is on is still never chosen. New threads started from a profile follow the same rule.
- While Claude throttles usage checks, an account's last good reading still counts as room for up to 30 minutes, so throttling alone no longer parks threads.
- A thread that finds no account to move to now says why for each account in its Waiting line, for example "Claude 1: no fresh usage reading; Claude 3: out".

## Maintenance review

Found on a Host with four Claude Max accounts: about 25 Fable threads stopped on one account and all waited "every account in your order is out" while two accounts had Fable room. Every reading on that Host, and fresh readings on a second Host, carried no `extra_usage` detail, so `billingRoute` (owner-send.ts) returned `unknown` and `eligibleDestination` dropped every row. No thread on that Host had ever moved automatically.

`billingRoute` now returns `subscription` with `routeAssumed` for a Pro or Max reading that is silent on extra usage. An assumed route takes a thread but is not written to the billing memory and does not replace a remembered would-bill reading, so an account once seen with extra usage on stays refused until a reading says it is off. `claudeMeasuredSubscription` (profile-facts.ts), the launch route's copy of the rule, changes the same way. The owner chose this default; a setting that restores the strict rule follows in a separate change.

`RowFacts.usage.throttled` marks a last good reading standing in during a provider rate limit (a `*-rate-limited` detail); `measuredWindows` then allows `THROTTLED_READING_MAX_AGE_MS` (30 minutes). A stale reading that has since run out costs one refused turn, which records a stop and moves the thread on.

`noteEndOfOrder` passes `passedOver` (account and reason per other row) to the wait line and logs "Account order has no destination" with the same list. The status read's `unmeasured` reason no longer covers a silent Max or Pro reading; no wire shape changed. One case was added to destinations.test.ts; three existing cases that pinned the strict rule or the wait line were updated. README is unchanged.
