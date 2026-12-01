### Performance

- Replaced 1-second sidebar state polling with explicit `sidebar.state.changed` push subscriptions, conditional `ifNoneMatchRevision` reads that omit unchanged snapshots, and a 60-second safety-net check on capable daemons (with a 5-second compatibility fallback for older daemons).
- Replaced 15-second schedule list polling for workspace indicators with explicit `schedule.changed` push subscriptions and a 60-second safety-net check on capable daemons (retaining the 15-second compatibility fallback for older daemons).
- Reduced steady-state background polling for shared installation settings (to 60 seconds when no environment sync is pending, keeping 5 seconds while applying), managed agent skills, shared profiles, provider secrets, and plugin directory bindings (to 30 seconds).

## Maintenance review

Protocol additions are additive and gated on `server_info.features.sidebarStateEvents`, `sidebarStateConditionalRead`, and `scheduleEvents`. Older clients never receive unsolicited `sidebar.state.changed` or `schedule.changed` frames, and older daemons never receive `ifNoneMatchRevision` or new subscription event names.
