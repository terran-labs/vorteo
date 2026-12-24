### Fixes

- The published configuration schema lists the `delegation` field of a saved profile again, so editors stop flagging it in a Host's configuration file.

## Maintenance review

Scope: `packages/website/public/schemas/paseo.config.v1.json`, regenerated from the daemon's schema with `npm run generate:config-schema`. The only difference is the optional `delegation` string on profiles, in three places; it was added to the profile schema without regenerating the file, and the test that compares the two has failed since. `daemon.graphRuns` was already listed. No daemon, protocol or interface change. README is unchanged.
