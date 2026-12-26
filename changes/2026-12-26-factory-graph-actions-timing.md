### Maintenance

- Factory's own steps in the one-issue flow keep to their time also when answers come late or in another order. Nothing uses them yet, and Factory works as before.

## Maintenance review

The second review of `factory/lean/graph-live/` confirmed the four earlier corrections and found three small gaps in time, all in `doer.ts`. An older answer about a step's time limit could replace a newer one just before a merge; answers are now numbered, and the merge goes by its own. An answer that came after the hour of silence was taken when the timer had not run yet, as after a sleep; the clock is now read after every answer and right before a merge. When the run could not say when a step's time ends, an old limit made the step try again without a pause; a limit that is asked for anew now counts as unknown, so the next try is a minute later. The new tests fail on the reviewed version and pass here. Factory's merge gate, its passes and practice mode are unchanged. Not tried on an installed daemon or against GitHub. The graph engine guide and the "Graph engine, first step" inventory entry describe the behavior. No stored format, wire message or setting changes. README is unchanged because the feature stays off.
