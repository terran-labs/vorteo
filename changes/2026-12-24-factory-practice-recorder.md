### Maintenance

- Practice mode can write down how a graph would have followed an issue, and count the issues in a row that matched. Nothing calls it yet.

## Maintenance review

Third step of practice mode. `runs/practice/recorder.ts` takes sightings one after another, follows each issue in a run of its own and writes what it finds under `$PASEO_HOME/graph-practice/<projectId>/`. The log there is written first and the run's record is filled up from it, so a restart writes nothing twice. `report.ts` counts matches in a row and starts again after a difference, another graph version or another version of the rules. `factory/lean/practice/rules.ts` holds what the recorder has to know about Factory, so the recorder itself knows none of its names. Three tests cover going on after a restart, the count, and a directory that cannot be written. Nothing calls the recorder yet, so no file is written on any Host. The graph engine guide is updated and no inventory entry changes. No wire message or setting changes. README is unchanged.
