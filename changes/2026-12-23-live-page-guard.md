### Fixes

- A Lab no longer shows a blank page when its live development server is down or cannot build the app. The owner gets the last installed interface with a warning instead, and the live interface returns by itself once it builds again.

## Maintenance review

Live dev mode, `packages/server/src/server/execution-installation/live-dev/proxy.ts`, which runs in the coordinator. `fetchPage` now reports a refused connection, and `servePage` then serves the static interface with the `down` indicator instead of reusing the last page from that port, which could not load its bundle. `pipeAsset` records whether the last `.bundle` request answered 200, answered a server error or was refused. Only after a failure does the next page navigation call `probeEntryBundle`, which requests the entry bundle named in the page with the five second page timeout and reads only the status: a server error or refused connection withholds the live page, while success, a timeout, a missing script tag and every other outcome serve it as before. Nothing is restarted or stopped, and the supervisor's state is not changed. One case in `proxy.test.ts` covers the risk that a healthy page is withheld. `docs/live-dev-mode.md` describes it under the safe interface. No wire change. Takes effect with a coordinator update. README is unchanged.
