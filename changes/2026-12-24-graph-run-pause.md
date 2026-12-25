### Features

- With graph runs switched on, a thread can pause a run it started and resume it later. Steps already at work finish and their results are kept, and nothing new starts until Resume. A paused run stays paused through a daemon restart, and Stop works on it.
- The time limit of an agent step, its wait for a free account and its reminders stand still while the run is paused.

### Maintenance

- The agent tool `stop_graph_run` is now `control_graph_run`, with an action of pause, resume or stop.
- A run's spending limit is still stored and not enforced. The graph engine guide now says why and what is missing.

## Maintenance review

Adds Pause and Resume to the graph engine, which stays off unless `daemon.graphRuns` is true. `decide` returns no action for a paused run, the driver holds back starts already written and makes them at Resume, and `ports/run-clock.ts` gives agent steps timers that stand still. The `paused` and `resumed` moves now name who made them, so a run that was ever paused cannot be read by an older daemon. The run service gained `pauseRun` and `resumeRun` for a later screen. The graph engine entry in the inventory and its guide are updated. README overview and onboarding are unchanged because no screen offers Pause yet.
