### Fixes

- With Claude, a sub-thread's result that arrives while its starter is writing the last reply of a turn no longer counts as told, and then handled, one turn too early. It counts when Claude takes the message, which is normally in the next turn. A result Claude never takes, because the turn was stopped or the session closed first, is never shown as told.

### Known limitations

- A provider that cannot say when its model takes a message still counts the result as told when it accepts the message. This includes durable sessions, which are off by default.
- If a turn is stopped just as Claude takes a result, the starter counts as not told, although it may have begun reading.
- A result saved in the starter's queue because every account was at its limit is never counted as told, even after it goes out.

## Maintenance review

Scope: a finish report asks the agent manager to call back once the starter's model takes it (`onSteerTaken`), passed through message delivery and the shared send function. For a session with `reportsSteerSettlement` the manager calls it on the `steer_settled` event with `started`, and for any other as soon as the steer is accepted. The event keeps its place among the session's other events for this, so the end of one turn is never settled after the next turn's first report; its existing listeners still hear it at once. The times recorded for one starter now always increase, so two events in the same millisecond keep their order. No field, feature flag or stored data changes. The existing seen and handled test gains a report sent through the real delivery code into a turn that is stopped, and into one that ends before the model takes it; three finish subscription tests follow the new callback. Not tested with a real Claude thread before release. The "Sub-thread list facts" entries in the inventory and the compatibility guide describe the new rule. README overview and onboarding are unchanged. Rollback: revert this change.
