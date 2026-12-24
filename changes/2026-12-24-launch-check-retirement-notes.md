### Documentation

- The notes on refused worker launches now say which refusals are not written to the Host's log.

## Maintenance review

The `launchCheck` retirement notes name both betas that advertised it, 26.12.2401 and 26.12.2402. The "Refused launches in the daemon log" inventory entry now lists the refusals that leave no line instead of saying every one is logged. Removing `agent.launch.check.request` and its response is a deliberate exception to the rule that a new daemon still parses an old app's messages, accepted by Builds: apps offer the request only while the Host advertises the flag, it existed for one day in two betas, and a stray request gets a handled error. Comments and documentation only. README is unchanged.
