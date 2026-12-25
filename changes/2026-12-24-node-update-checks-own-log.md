### Fixes

- A Node no longer switches to a version that cannot open the Node's own signed history. It stays on the version it is running and says why. Before, such an update left the Node offline, because the earlier version could refuse the same history.

## Maintenance review

`StageFromManifest` runs the downloaded program's `audit verify` against the Node's certificate, log and checkpoint before anything is switched. Both a Host's update and `vorteo-node update apply` use that step. It skips the check only when neither a record nor a checkpoint exists. The command, its flags and its exit status are now documented as fixed, with a test, because Nodes in use will run them on every later version. It tries three times, because the running Node can add a record between the reads. The guard is in the version that is already running, so it protects updates made from this release onwards. README overview and onboarding are unchanged.
