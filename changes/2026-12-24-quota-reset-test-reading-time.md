### Maintenance

- The test that a usage reading fetched before a reset cannot replace the one fetched after it now accepts the reading time the usage service stamps on every available reading. It failed in every full CI run after that stamp was added.

## Maintenance review

Scope: one test in the quota fetcher suite. No product behavior, wire or stored-data change. README overview and onboarding are unchanged.
