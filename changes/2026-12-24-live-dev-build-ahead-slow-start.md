### Fixes

- In Live dev mode, the terminal, file views and search are now also built ahead when the page itself takes longer than 30 seconds to build, as it can right after an update. Before, building ahead stopped there, and the first terminal waited for its code again.

## Maintenance review

`warmMetro` now uses undici's `fetch` with undici's `Agent`. `scripts/live-dev-server.mjs` runs it inside Expo's process, where `@expo/cli` replaces the global `fetch` with `fetch-nodeshim`; that one ignores `dispatcher` and ends a request after 30 seconds without an answer, so the ten-minute limit never applied. The browser and desktop tests share the helper and keep their limits. One test runs it with a global `fetch` that always times out. The Live dev mode guide and its inventory entry stay accurate.
