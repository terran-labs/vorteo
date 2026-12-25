### Maintenance

- Practice mode can now follow Lean Factory's real issues through a saved graph and write down where the two differ. It is off unless a project is bound to a graph in a file on the Host, and nothing shows its report yet.

## Maintenance review

Sixth step of practice mode, and the first that touches Lean Factory. The reconciler calls an optional observer after it has decided what to do, and the runtime calls it after a settled merge is written down. Neither call is waited for and both are guarded, and the observer copies what it is shown. It exists only when the graph engine is on and the project is bound to a graph when its Factory starts. Two tests run the same work alone, with an observer that throws and with one that never finishes, and expect the same actions, merges and record, revision included. A third follows a made-up issue from claim to merge with everything it is shown frozen. Known limits: a daemon that stops right after a merge leaves that issue under way in the practice log, and a binding written later takes effect at the next start of that Factory. No real issue has been followed. The "Graph engine, first step" inventory entry and the graph engine guide are updated. No wire message or setting changes. README is unchanged because the feature is off and unproven.
