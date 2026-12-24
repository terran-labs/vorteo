### Fixes

- A new question now notifies your subscribed browsers and installed web apps while Vorteo is open on another thread. Before, a device with Vorteo on screen was skipped whatever it showed. Nobody is notified while the asking thread itself is on screen on one of your devices.

## Maintenance review

Scope: the presence rule for question notifications in `websocket-server.ts`, now one check for the asking thread across all connected devices, and the per-device skip list that `push/web/index.ts` no longer needs. The daemon smoke case and the web push case that asserted the old rule are updated. Finished, permission and signed-out notices are unchanged. The desktop and native apps still get no question notifications. No protocol or stored-data change; reverting this one commit restores the old rule. The inventory entry, notifications guide and protocol compatibility guide are updated; the README overview is unaffected.
