### Maintenance

- Factory's own steps in the one-issue flow, such as its checks and its merge, are written and tested. Nothing uses them yet, and Factory works as before.

## Maintenance review

First part of moving Factory's issue path onto graphs. `factory/lean/graph-live/` does the six action steps of `factory-one-issue` through interfaces that Factory's runtime will supply, and no run has it: ordinary runs still refuse the graph, which a test holds on to. The merge step hands Factory's unchanged merge gate only what that gate gave out for the same commit, and reports a merge only when the gate confirmed it. A few small rules that were private to `runtime.ts`, `issue-state.ts` or practice mode moved into shared functions without a change (`plan-rules.ts`, `pull-checks.ts`, `isOnHold`, `pullOf`), so that passes, practice mode and the steps cannot drift apart. Tests use the real merge gate, the real stage rules and the real engine with a made-up issue, and cover every outcome, a newer commit at each step, over twenty ways the gate refuses, stop, restart, a time limit and GitHub not answering. Not tried on an installed daemon or against GitHub. The graph engine guide lists what the live path still needs, and the "Graph engine, first step" inventory entry names the module. No stored format, wire message or setting changes. README is unchanged because the feature stays off.
