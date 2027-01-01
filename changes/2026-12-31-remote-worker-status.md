### Changed

- A parent thread now hears that its helper's status is unknown even if you remove or disable the remote Host just after the helper starts.

## Maintenance review

The remote watcher releases a pending timeline subscription if the route disconnects before the first reply. The parent gets the usual notice immediately for a removed Host or after three failed attempts for a disabled Host. The retry policy and saved subscriptions are unchanged.
