### Maintenance

- The rules that turn what Factory did on an issue into the steps of a graph are written and tested. Nothing calls them yet.

## Maintenance review

Second step of practice mode. `factory/lean/practice/` copies what Lean Factory had in front of it (`sighting.ts`), tells from plans, commits, verdicts and merges which steps it did (`evidence.ts`) and names the steps that fit Factory's stage (`position.ts`). `runs/practice/follow.ts` takes those steps through the engine's own `decide` and says where the graph wanted another one. All of it is pure and none of it is connected to Factory. One table follows 16 made-up issues, using Factory's own stage rules; an issue accepted without a review is caught, and one repaired 30 times differs on purpose. The graph engine guide is updated and no inventory entry changes. No wire message, setting or stored format changes. README is unchanged.
