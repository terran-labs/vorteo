### Fixes

- Keep owner messages visible between usage-limit stops when a caller supplies a queue ID that starts with `usage-limit-`.

## Maintenance review

History groups only continuation IDs with the shape produced by the daemon, including queue retries. The presentation regression checks that an owner message with a similar queue ID stays visible and separates two stops. The customizations inventory records that behavior.
