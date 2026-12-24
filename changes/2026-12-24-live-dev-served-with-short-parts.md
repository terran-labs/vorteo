### Fixes

- `live-dev commit` and `live-dev status` no longer call a page file outdated that the live page server serves correctly.

## Maintenance review

The serializer that shortens lazily loaded parts in the live dev server (`packages/app/metro-lazy-parts.cjs`) left out a module the page already holds even when that module was the one asked for. `scripts/lib/live-dev-served.mjs` asks for single modules to compare them with the file on disk, so it got an empty answer and reported every file as outdated. The module a request names now always stays in. One test covers both together. Production exports never use the serializer. README overview and onboarding are unchanged.
