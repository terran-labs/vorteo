### Fixes

- Previews start and stay up while the Mac is busy. The preview broker ran as a macOS background job, so each call it made to the daemon ran at the lowest priority and could outlast its 20-second limit: starts failed with a timeout and healthy previews were withdrawn. The next Host upgrade reloads the broker at normal priority; published links stay up during the reload.

## Maintenance review

Preview broker installer and upgrade refresher only; no protocol, daemon, app or storage change. `install-native-https-broker.py` no longer sets `ProcessType` or `LowPriorityIO`, and `refresh_broker_consumers.py` removes both from an installed broker's own login job and reloads it under the broker lock. It retries a refused load, restores the previous job if the new one never loads, and leaves another folder's job alone. Measured on one Mac at a load of 24: a workspace listing took 0.5 seconds at normal priority and 1.7 to 1.9 seconds in the background; at a load near 50 the report was 5.3 and 23.9 seconds. The limits, the lock and the check interval are unchanged. The Dev container's broker keeps its background job and is retired with the container. The refresher test covers a normal load, a retried load, a load that never succeeds and another installation's job. Inventory: "Preview broker refresh on upgrade". README overview and onboarding are unchanged.
