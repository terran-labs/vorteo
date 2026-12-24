### Improvements

- Each Host can now require the strict rule for account moves: threads move only onto a Claude account whose usage reading says extra usage is off. It is off by default, so a Pro or Max account whose reading does not mention extra usage still takes a thread. An account whose reading says extra usage is on is refused either way.

## Maintenance review

The owner chose "allow when the reading is silent, with a setting to turn the strict rule back on". The setting is `usageRollover.extraUsageMustBeOff`, an optional boolean on the per-daemon "When a thread runs out of usage" choice (usage-rollover.json), not a field on the shared `accountOrderMoves`: that object is a strict schema on the coordinator, both daemons and the app, so a new key there would make older readers reject the whole setting and turn moves off. `UsageRolloverSchema` is a plain object that older readers already tolerate.

`readOrderRows` (owner-send.ts) reads an assumed subscription route as unknown when the choice is on, and `profileLaunchPayer` passes it to `claudeMeasuredSubscription` for new threads started from a profile. The daemon always reports the key (false by default); an unreadable file reads as true, with the rest of that file's cautious reading. Only the owner's app may change `usageRollover`, as before. KNOWN-LIMITATION: the choice is per Host, like the rest of `usageRollover`, and is not synchronized across an installation's environments.

Wire: documented under `COMPAT(rolloverExtraUsage)` in docs/protocol-compatibility.md. One case was added to the destinations table (a silent reading does not move when the owner requires extra usage off); two store cases were updated for the reported key. README is unchanged.

The app shows the choice as "Only when extra usage is reported off" under Advanced in Settings > Accounts > "When an account's plan runs out", one per Host, and only for a daemon that reports the key. Advanced opens by itself while the choice is on. It is indexed in settings search and translated in all nine locales; the non-English strings were machine-written and not reviewed by a speaker. No app test was added.
